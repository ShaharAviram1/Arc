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

from sqlalchemy import CursorResult, func, select, update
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


def is_live(reset: PasswordReset, *, now: datetime | None = None) -> bool:
    """Unused and unexpired (the account's state is checked separately)."""
    return reset.used_at is None and reset.expires_at > (now or datetime.now(UTC))


async def expire_open_resets(
    db: AsyncSession, user_id: int, *, except_id: int | None = None
) -> int:
    """Make every unused, unexpired link of ``user_id`` dead now. Not committed.

    Expired rather than deleted: the row is the record of who asked and when,
    and it reads as dead from this instant on.
    """
    now = datetime.now(UTC)
    statement = (
        update(PasswordReset)
        .where(
            PasswordReset.user_id == user_id,
            PasswordReset.used_at.is_(None),
            PasswordReset.expires_at > now,
        )
        .values(expires_at=now)
        .execution_options(synchronize_session=False)
    )
    if except_id is not None:
        statement = statement.where(PasswordReset.id != except_id)
    result = cast("CursorResult[Any]", await db.execute(statement))
    return max(result.rowcount, 0)


async def create_email_reset(
    db: AsyncSession,
    user_id: int,
    *,
    lifetime: timedelta,
    created_by: int | None,
) -> PasswordReset:
    """A reset row for the email job to mint and send. No token yet. Flushed.

    Expires the user's other unused links first: at most one is ever live.
    """
    await expire_open_resets(db, user_id)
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


async def mint(db: AsyncSession, reset: PasswordReset) -> str:
    """Give ``reset`` a fresh token and return it; any earlier one is dead.

    Only the hash is written. Flushed; the email job commits before it sends,
    so the link in the message is valid the moment it arrives.
    """
    token = generate_token()
    reset.token_hash = hash_token(token)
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
            PasswordReset.expires_at > now,
            PasswordReset.user_id.in_(active_users.scalar_subquery()),
        )
        .values(used_at=now)
        .returning(PasswordReset.id, PasswordReset.user_id)
        .execution_options(synchronize_session=False)
    )
    row = claimed.first()
    if row is None:
        raise ResetNotFound(token[:8])

    user = await db.get(User, row.user_id, with_for_update=True)
    if user is None or not user.is_active:  # pragma: no cover - the claim checked
        raise ResetNotFound(token[:8])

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
