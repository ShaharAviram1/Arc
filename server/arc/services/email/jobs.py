"""The account-email job handlers (M22, spec FR-E1–FR-E4; architecture.md §7).

Registered in the worker process only (``arc/worker.py`` imports this module).

**The job mints the token.** A reset or invite job:

1. loads its row;
2. does nothing if ``sent_at`` is already set, or the row is no longer live;
3. otherwise mints a token, writes only its hash, and **commits**;
4. sends the email;
5. stamps ``sent_at``.

A retry after a failed send goes round again from 1: a fresh token is minted,
so the earlier, undelivered link is dead — at most one link per row is ever
live. Nothing that reaches the payload, a log line or an exception carries the
token: the link exists only in the message handed to the SMTP server.

With email not configured every handler ends quietly (the routes do not queue
these then, but a configuration removed while jobs are pending must not
fail them over and over).
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from sqlalchemy import func, select

from arc.models import Invite, PasswordReset, User
from arc.services.auth.invites import mint_invite
from arc.services.auth.reset import can_still_send, create_email_reset, mint, recently_emailed
from arc.services.email import names, sender, templates
from arc.services.email.config import email_configured
from arc.services.jobs.registry import JobContext, drop_payload_keys, merge_payload, register


def _link(ctx: JobContext, path: str, token: str) -> str:
    return f"{ctx.settings.public_url.rstrip('/')}/{path}/{token}"


def _skip_unconfigured(ctx: JobContext) -> bool:
    if email_configured(ctx.settings):
        return False
    ctx.log.info(
        "email is not configured; nothing sent",
        extra={"job_id": ctx.job.id, "type": ctx.job.type},
    )
    return True


#: What a "forgot password" job keeps of the address it was asked about once
#: it has looked it up: nothing. The plain address goes at once and the dedupe
#: key (a hash of it) goes when the job ends well, so a finished job row says
#: nothing about who asked (FR-E2, Reviewer's finding S4).
_ADDRESS_KEYS = ("email",)
_DEDUPE_KEYS = ("dedupe_key",)


def _lifetime(ctx: JobContext) -> timedelta:
    """The lifetime a freshly minted link gets: the one asked for.

    An admin's emailed reset carries it on the job (``ttl_minutes``); a
    self-service one is ``PASSWORD_RESET_TTL_MINUTES``, which is also what a
    row without the field gets.
    """
    minutes = ctx.payload.get("ttl_minutes")
    if isinstance(minutes, int) and minutes > 0:
        return timedelta(minutes=minutes)
    return timedelta(minutes=ctx.settings.password_reset_ttl_minutes)


async def _self_service_row(ctx: JobContext, email: str) -> int | None:
    """Make the row for a "forgot password" request, or ``None`` to send nothing.

    Nothing is sent for an address with no active account, or for an account
    that was emailed a link in the last ten minutes (its link is left alive:
    asking again must not be a way to keep killing it). Either way the address
    leaves the job's payload in the same transaction. It is never logged:
    whether it has an account is exactly what the public route refuses to say.
    """
    # FOR UPDATE: two requests for one account (two jobs, two workers, or a
    # retry beside a new request) are serialised here, so the quiet-period
    # check, the revocation and the insert of one finish before the other
    # looks — it then sees the first one's row and either waits out the quiet
    # period or supersedes it, never both sending.
    user = await ctx.session.scalar(
        select(User)
        .where(func.lower(User.email) == email, User.is_active.is_(True))
        .with_for_update()
    )
    if user is None or await recently_emailed(ctx.session, user.id):
        await drop_payload_keys(ctx, (*_ADDRESS_KEYS, *_DEDUPE_KEYS))
        await ctx.session.commit()
        ctx.log.info(
            "no active account, or a link was emailed in the last 10 minutes; nothing sent",
            extra={"job_id": ctx.job.id},
        )
        return None
    ttl_minutes = ctx.settings.password_reset_ttl_minutes
    reset = await create_email_reset(
        ctx.session, user.id, lifetime=timedelta(minutes=ttl_minutes), created_by=None
    )
    # Remembered on the job, so a retry sends for this row (with a fresh
    # token) instead of making another, and never needs the address again.
    # An id and a lifetime, never a token.
    await merge_payload(ctx, {"reset_id": reset.id, "ttl_minutes": ttl_minutes})
    await drop_payload_keys(ctx, _ADDRESS_KEYS)
    await ctx.session.commit()
    return reset.id


@register(names.PASSWORD_RESET_EMAIL)
async def password_reset_email(ctx: JobContext) -> None:
    """Mint and send a reset link: ``{reset_id}`` or self-service ``{email}``."""
    if _skip_unconfigured(ctx):
        await drop_payload_keys(ctx, (*_ADDRESS_KEYS, *_DEDUPE_KEYS))
        await ctx.session.commit()
        return

    raw_id = ctx.payload.get("reset_id")
    if raw_id is None:
        email = ctx.payload.get("email")
        if not isinstance(email, str) or not email:
            ctx.log.warning("reset email job without an address", extra={"job_id": ctx.job.id})
            return
        reset_id = await _self_service_row(ctx, email)
        if reset_id is None:
            return
    else:
        reset_id = int(raw_id)

    reset = await ctx.session.get(PasswordReset, reset_id, with_for_update=True)
    if reset is None or not can_still_send(reset):
        ctx.log.info(
            "reset link already sent, used or revoked; nothing sent",
            extra={"job_id": ctx.job.id, "reset_id": reset_id},
        )
        return
    user = await ctx.session.get(User, reset.user_id)
    if user is None or not user.is_active:
        ctx.log.info("account is deactivated; nothing sent", extra={"job_id": ctx.job.id})
        return

    lifetime = _lifetime(ctx)
    token = await mint(ctx.session, reset, lifetime=lifetime)
    expires_at = reset.expires_at
    await ctx.session.commit()

    valid_minutes = max(1, round(lifetime.total_seconds() / 60))
    subject, body = templates.password_reset(
        _link(ctx, "reset-password", token), expires_at, valid_minutes
    )
    await sender.send(ctx.settings, user.email, subject, body)

    reset.sent_at = datetime.now(UTC)
    await drop_payload_keys(ctx, _DEDUPE_KEYS)
    await ctx.session.commit()
    ctx.log.info("password reset email sent", extra={"job_id": ctx.job.id, "reset_id": reset_id})


@register(names.INVITE_EMAIL)
async def invite_email(ctx: JobContext) -> None:
    """Mint and send an invite link: ``{invite_id}``."""
    if _skip_unconfigured(ctx):
        return

    invite_id = int(ctx.payload["invite_id"])
    invite = await ctx.session.get(Invite, invite_id, with_for_update=True)
    now = datetime.now(UTC)
    if (
        invite is None
        or invite.sent_at is not None
        or invite.used_at is not None
        or invite.expires_at <= now
        or not invite.email
    ):
        ctx.log.info(
            "invite already sent, used, revoked or not bound to an address; nothing sent",
            extra={"job_id": ctx.job.id, "invite_id": invite_id},
        )
        return

    token = await mint_invite(ctx.session, invite)
    address, expires_at = invite.email, invite.expires_at
    await ctx.session.commit()

    subject, body = templates.invite(_link(ctx, "invite", token), expires_at)
    await sender.send(ctx.settings, address, subject, body)

    invite.sent_at = datetime.now(UTC)
    await ctx.session.commit()
    ctx.log.info("invite email sent", extra={"job_id": ctx.job.id, "invite_id": invite_id})


@register(names.PASSWORD_CHANGED_EMAIL)
async def password_changed_email(ctx: JobContext) -> None:
    """Tell ``{user_id}`` their password was changed (FR-E2, FR-E4)."""
    if _skip_unconfigured(ctx):
        return
    user = await ctx.session.get(User, int(ctx.payload["user_id"]))
    if user is None:
        return
    subject, body = templates.password_changed(ctx.job.created_at)
    await sender.send(ctx.settings, user.email, subject, body)
    ctx.log.info("password changed notice sent", extra={"job_id": ctx.job.id})


@register(names.EMAIL_TEST)
async def email_test(ctx: JobContext) -> None:
    """Send the admin's test message to their own address (FR-E1)."""
    if _skip_unconfigured(ctx):
        return
    user = await ctx.session.get(User, int(ctx.payload["user_id"]))
    if user is None:
        return
    subject, body = templates.check_message(datetime.now(UTC))
    await sender.send(ctx.settings, user.email, subject, body)
    ctx.log.info("test email sent", extra={"job_id": ctx.job.id})


__all__ = ["email_test", "invite_email", "password_changed_email", "password_reset_email"]
