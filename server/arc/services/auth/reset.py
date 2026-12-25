"""Password reset and change (M22, spec FR-E2–FR-E4; architecture.md §7).

A reset link follows the invite's discipline (:mod:`arc.services.auth.invites`):
32 random bytes from :func:`~arc.core.security.generate_token`, only
``sha256(token)`` stored, single use by a claim
``UPDATE … WHERE used_at IS NULL … RETURNING``, and every failure the same
:class:`ResetNotFound`.

Two ways a row comes to exist:

* **a copied link** (an admin's, FR-E3): :func:`create_link_reset` mints the
  token at once and hands it back exactly once;
* **an emailed link** (self-service FR-E2, or an admin's "Email it"): the row
  is made with ``token_hash`` null and the email job calls :func:`mint` just
  before it sends. The raw token is therefore never stored anywhere — not in a
  row, not in the job queue — and a retry after a failed send mints a fresh
  one, which makes the undelivered link dead.

A user has **at most one live link**: making a new one, using one, and
changing the password all expire the user's other unused links.

Nothing here reads a cookie, and sessions are ended by ``user_id``
(:func:`~arc.services.auth.sessions.delete_user_sessions`), so all of it
applies unchanged to a later kind of session (M23's token sign-in).
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, cast

from sqlalchemy import CursorResult, and_, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from arc.core.security import MAX_PASSWORD_LENGTH, generate_token, hash_token, validate_password
from arc.models import PasswordReset, ResetDelivery, User
from arc.services.auth.sessions import NewSession, create_session, delete_user_sessions
from arc.services.auth.users import hash_password_async, verify_password_async

#: An admin's link: 24 hours by default, 1..72 (FR-E3, plan decision 12).
ADMIN_DEFAULT_HOURS = 24
ADMIN_MIN_HOURS = 1
ADMIN_MAX_HOURS = 72

#: The window of the self-service budgets (``RESET_RATE_LIMIT_PER_*``): an hour.
FORGOT_WINDOW_SECONDS = 3600.0


class ResetNotFound(Exception):
    """Unknown, used, expired, superseded, or its account is deactivated.

    One exception for all of them, like :class:`InviteNotFound`: a public
    route that said *which* would confirm that a token once existed.
    """


class WrongPassword(Exception):
    """The current password given to a change did not match."""


@dataclass(frozen=True, slots=True)
class CreatedReset:
    """A new copied-link reset plus its raw token — the only sight of it."""

    reset: PasswordReset
    token: str


#: FR-E2 (Reviewer's finding, 2026-12-25): a self-service request for an
#: account that was emailed a link this recently does nothing — it neither
#: sends again nor kills that link — so "Forgot password?" cannot be used to
#: flood somebody's inbox or keep invalidating the link they are about to use.
RESEND_QUIET_PERIOD = timedelta(minutes=10)


def is_live(reset: PasswordReset, *, now: datetime | None = None) -> bool:
    """Unused, not revoked and unexpired (the account is checked separately)."""
    return (
        reset.used_at is None
        and reset.revoked_at is None
        and reset.expires_at > (now or datetime.now(UTC))
    )


def can_still_send(reset: PasswordReset) -> bool:
    """Whether the email job may (re-)mint and send ``reset``.

    Unused, not revoked and not yet sent. Its expiry does not matter: the job
    restarts the lifetime when it mints, so a send retried after the first
    lifetime ran out still delivers a working link.
    """
    return reset.used_at is None and reset.revoked_at is None and reset.sent_at is None


async def expire_open_resets(
    db: AsyncSession,
    user_id: int,
    *,
    except_id: int | None = None,
    self_service_only: bool = False,
) -> int:
    """Revoke every unused link of ``user_id``; returns how many. Not committed.

    Revoked rather than deleted: the row is the record of who asked and when,
    and from this instant it is dead (``revoked_at`` set, ``expires_at``
    pulled in to now) — including an unsent emailed link waiting for its job
    to retry, which therefore never goes out. ``self_service_only`` limits it
    to links nobody but the user asked for (``created_by`` null): a
    "forgot password" request never kills a link an admin made (FR-E2).
    """
    now = datetime.now(UTC)
    statement = (
        update(PasswordReset)
        .where(
            PasswordReset.user_id == user_id,
            PasswordReset.used_at.is_(None),
            PasswordReset.revoked_at.is_(None),
        )
        .values(revoked_at=now, expires_at=func.least(PasswordReset.expires_at, now))
        .execution_options(synchronize_session=False)
    )
    if except_id is not None:
        statement = statement.where(PasswordReset.id != except_id)
    if self_service_only:
        statement = statement.where(PasswordReset.created_by.is_(None))
    result = cast("CursorResult[Any]", await db.execute(statement))
    return max(result.rowcount, 0)


async def recently_emailed(db: AsyncSession, user_id: int) -> bool:
    """Whether ``user_id`` has an emailed link sent, or on its way, in the quiet period.

    Sent: unused, unrevoked, unexpired and ``sent_at`` within the period. On
    its way: unused, unrevoked, unsent and made within the period — another
    job is minting or sending it right now (or will retry it), and asking
    again must not supersede it and send a second email beside it.
    """
    now = datetime.now(UTC)
    since = now - RESEND_QUIET_PERIOD
    found = await db.scalar(
        select(PasswordReset.id)
        .where(
            PasswordReset.user_id == user_id,
            PasswordReset.delivery == ResetDelivery.EMAIL,
            PasswordReset.used_at.is_(None),
            PasswordReset.revoked_at.is_(None),
            or_(
                and_(PasswordReset.sent_at >= since, PasswordReset.expires_at > now),
                and_(PasswordReset.sent_at.is_(None), PasswordReset.created_at >= since),
            ),
        )
        .limit(1)
    )
    return found is not None


async def create_email_reset(
    db: AsyncSession,
    user_id: int,
    *,
    lifetime: timedelta,
    created_by: int | None,
) -> PasswordReset:
    """A reset row for the email job to mint and send. No token yet. Flushed.

    Revokes the user's other unused links first — every one for an admin's
    (``created_by`` set), only earlier self-service ones for a "forgot
    password" (``created_by`` null): a stranger asking must not kill the link
    an admin handed over (FR-E2, FR-E3).
    """
    await expire_open_resets(db, user_id, self_service_only=created_by is None)
    reset = PasswordReset(
        user_id=user_id,
        token_hash=None,
        expires_at=datetime.now(UTC) + lifetime,
        created_by=created_by,
        delivery=ResetDelivery.EMAIL,
    )
    db.add(reset)
    await db.flush()
    return reset


async def create_link_reset(
    db: AsyncSession, user_id: int, *, lifetime: timedelta, created_by: int
) -> CreatedReset:
    """An admin's copied link (FR-E3), minted now. Flushed, not committed."""
    await expire_open_resets(db, user_id)
    token = generate_token()
    reset = PasswordReset(
        user_id=user_id,
        token_hash=hash_token(token),
        expires_at=datetime.now(UTC) + lifetime,
        created_by=created_by,
        delivery=ResetDelivery.LINK,
    )
    db.add(reset)
    await db.flush()
    return CreatedReset(reset=reset, token=token)


async def mint(db: AsyncSession, reset: PasswordReset, *, lifetime: timedelta) -> str:
    """Give ``reset`` a fresh token and a full ``lifetime`` from now.

    Any earlier token of the row is dead. Only the hash is written. The
    lifetime restarts because the clock that matters is the one the reader
    sees: a send retried an hour after the row was made must still deliver a
    link that works for the time the email says. Flushed; the email job
    commits before it sends, so the link is valid the moment it arrives.
    """
    token = generate_token()
    reset.token_hash = hash_token(token)
    reset.expires_at = datetime.now(UTC) + lifetime
    await db.flush()
    return token


async def get_valid(db: AsyncSession, token: str) -> tuple[PasswordReset, User] | None:
    """The live reset for ``token`` and its (active) account, else ``None``."""
    found = await db.execute(
        select(PasswordReset, User)
        .join(User, User.id == PasswordReset.user_id)
        .where(
            PasswordReset.token_hash == hash_token(token),
            PasswordReset.used_at.is_(None),
            PasswordReset.revoked_at.is_(None),
            PasswordReset.expires_at > datetime.now(UTC),
            User.is_active.is_(True),
        )
    )
    row = found.first()
    if row is None:
        return None
    return row[0], row[1]


async def reset_password(
    db: AsyncSession,
    token: str,
    *,
    password: str,
    session_ttl: timedelta,
    user_agent: str | None = None,
) -> tuple[User, NewSession]:
    """Use a reset link: new password, every session ended, this device signed in.

    The password is checked against the policy first (a typo should not use
    up the link). Then the claim: of two submits arriving together, the
    second blocks on the row lock, re-reads after the first commits, sees
    ``used_at`` set and matches nothing. Everything is in the caller's
    transaction; nothing is committed here, so a failure after the claim
    leaves the link unused.

    Raises :class:`ResetNotFound` or
    :class:`arc.core.security.PasswordPolicyError`.
    """
    validate_password(password)

    now = datetime.now(UTC)
    active_users = select(User.id).where(User.is_active.is_(True))
    claimed = await db.execute(
        update(PasswordReset)
        .where(
            PasswordReset.token_hash == hash_token(token),
            PasswordReset.used_at.is_(None),
            PasswordReset.revoked_at.is_(None),
            PasswordReset.expires_at > now,
            PasswordReset.user_id.in_(active_users.scalar_subquery()),
        )
        .values(used_at=now)
        .returning(PasswordReset.id, PasswordReset.user_id)
        .execution_options(synchronize_session=False)
    )
    row = claimed.first()
    if row is None:
        raise ResetNotFound

    # The user row is locked before the sessions go. Login does not lock it,
    # but inserting a session takes a KEY SHARE lock on the user (the foreign
    # key), which waits on this one: a sign-in racing the reset therefore
    # commits only after it. Such a sign-in proved the *old* password before
    # the reset committed, and its session survives — the same as a sign-in a
    # moment earlier would have. Closing that would mean locking in login,
    # which is left alone (V7, reported).
    user = await db.get(User, row.user_id, with_for_update=True)
    if user is None or not user.is_active:  # pragma: no cover - the claim checked
        raise ResetNotFound

    user.password_hash = await hash_password_async(password)
    await delete_user_sessions(db, user.id)
    await expire_open_resets(db, user.id, except_id=row.id)
    new_session = await create_session(db, user.id, ttl=session_ttl, user_agent=user_agent)
    return user, new_session


async def change_password(
    db: AsyncSession,
    user: User,
    *,
    current: str,
    new: str,
    keep_session_id: str | None,
) -> None:
    """Change ``user``'s password (FR-E4). Not committed.

    The current password is verified the way
    :func:`~arc.services.auth.users.authenticate` does it (Argon2 in a
    thread); an over-long one cannot match and is refused without hashing.
    The new one must pass the invite's rule. On success every **other**
    session ends — ``keep_session_id`` is the caller's own — and the user's
    unused reset links die with the old password.

    Raises :class:`WrongPassword` or
    :class:`arc.core.security.PasswordPolicyError`.
    """
    if len(current) > MAX_PASSWORD_LENGTH or not await verify_password_async(
        user.password_hash, current
    ):
        raise WrongPassword
    validate_password(new)

    user.password_hash = await hash_password_async(new)
    await delete_user_sessions(db, user.id, except_id=keep_session_id)
    await expire_open_resets(db, user.id)
    await db.flush()


async def last_sent_by_user(db: AsyncSession) -> dict[int, datetime]:
    """Each user's most recent reset email ``sent_at`` (the Users tab, FR-E3)."""
    rows = await db.execute(
        select(PasswordReset.user_id, func.max(PasswordReset.sent_at))
        .where(PasswordReset.sent_at.is_not(None))
        .group_by(PasswordReset.user_id)
    )
    return {int(user_id): sent for user_id, sent in rows.all()}


__all__ = [
    "ADMIN_DEFAULT_HOURS",
    "ADMIN_MAX_HOURS",
    "ADMIN_MIN_HOURS",
    "FORGOT_WINDOW_SECONDS",
    "CreatedReset",
    "ResetNotFound",
    "WrongPassword",
    "change_password",
    "create_email_reset",
    "create_link_reset",
    "expire_open_resets",
    "get_valid",
    "is_live",
    "last_sent_by_user",
    "mint",
    "reset_password",
]
