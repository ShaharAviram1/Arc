"""Sessions: create, resolve, list, revoke, delete, purge.

A session is a row in ``sessions`` whose primary key *is* ``sha256(token)``
(architecture.md §4). The raw token exists in exactly one place — the user's
``arc_session`` cookie for a browser session, the app's Keychain for a device
session (M23) — so a database dump contains no usable credential and a lookup
is a single indexed equality on the primary key.

Two kinds (:class:`~arc.models.SessionKind`). A **browser** session is issued
by the web sign-in and set as the cookie. A **device** session is issued by
``POST /api/auth/token`` to the native app, returned once in the response body,
and presented as ``Authorization: Bearer`` (or as the cookie, which is how
AVPlayer carries it). Each kind has its own TTL; both slide the same way.
Which credential channel may carry which kind is decided by the caller
(:func:`arc.api.deps.get_optional_user`) through ``require_kind``.

Expiry is **sliding**: every request extends a session that is more than
:data:`EXTEND_AFTER` from its last extension, so somebody using Arc daily is
never logged out, while an abandoned session dies ``SESSION_TTL_DAYS`` after
its last use. The "more than a day old" condition is what keeps that cheap —
without it every request would issue an UPDATE. ``last_seen_at`` rides on
that same UPDATE, so it is accurate to a day and costs nothing extra.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, cast

from sqlalchemy import CursorResult, delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from arc.core.security import generate_token, hash_token
from arc.models import Session, SessionKind, User

#: Cookie the browser carries the session token in.
COOKIE_NAME = "arc_session"

#: How stale a session's expiry must be before a request refreshes it. One
#: day: long enough that a busy tab writes at most one UPDATE per day, short
#: enough that the effective TTL is indistinguishable from the configured one.
EXTEND_AFTER = timedelta(days=1)

#: Longest user-agent string kept, matching ``sessions.user_agent``.
USER_AGENT_LIMIT = 512


@dataclass(frozen=True, slots=True)
class NewSession:
    """A freshly issued session. ``token`` is returned exactly once."""

    token: str
    expires_at: datetime


async def create_session(
    db: AsyncSession,
    user_id: int,
    *,
    ttl: timedelta,
    user_agent: str | None = None,
) -> NewSession:
    """Insert a session row and return the raw token to put in a cookie.

    Flushed, not committed: logging in also touches the user row (a password
    rehash) and accepting an invite creates the user, and those must land in
    the same transaction as the session or not at all.
    """
    token = generate_token()
    expires_at = datetime.now(UTC) + ttl
    db.add(
        Session(
            id=hash_token(token),
            user_id=user_id,
            expires_at=expires_at,
            user_agent=user_agent[:USER_AGENT_LIMIT] if user_agent else None,
        )
    )
    await db.flush()
    return NewSession(token=token, expires_at=expires_at)


@dataclass(frozen=True, slots=True)
class NewDeviceSession:
    """A freshly issued device session. ``token`` is returned exactly once."""

    token: str
    expires_at: datetime
    ref: str


@dataclass(frozen=True, slots=True)
class ResolvedSession:
    """Who a token signs in, and what kind of session it is.

    ``extended_until`` is the new expiry when this lookup slid the row
    forward, ``None`` when it did not.
    """

    user: User
    session_id: str
    kind: SessionKind
    extended_until: datetime | None


async def create_device_session(
    db: AsyncSession,
    user_id: int,
    *,
    device_id: str,
    label: str | None,
    ttl: timedelta,
    user_agent: str | None = None,
) -> NewDeviceSession:
    """Insert a device session, replacing that device's older one. Flushed.

    ``device_id`` must already be canonical (version-4 UUID text). Signing in
    again on the same device (a reinstall, a re-sign-in after a revoke) must
    not pile up rows, so the older session of ``(user_id, device_id)`` is
    deleted first: its token stops working with this transaction's commit.

    The user row is taken ``FOR UPDATE`` before the delete. Two sign-ins of the
    same device at once then run one after the other, and the second's delete
    sees (and removes) the first's row instead of both inserting and one
    failing on ``uq_sessions_user_id_device_id``.
    """
    await db.execute(select(User.id).where(User.id == user_id).with_for_update())
    await db.execute(
        delete(Session).where(Session.user_id == user_id, Session.device_id == device_id)
    )
    token = generate_token()
    now = datetime.now(UTC)
    expires_at = now + ttl
    row = Session(
        id=hash_token(token),
        user_id=user_id,
        expires_at=expires_at,
        user_agent=user_agent[:USER_AGENT_LIMIT] if user_agent else None,
        kind=SessionKind.DEVICE,
        device_id=device_id,
        label=label,
        created_at=now,
        last_seen_at=now,
    )
    db.add(row)
    await db.flush()
    return NewDeviceSession(token=token, expires_at=expires_at, ref=row.ref)


async def resolve_token(
    db: AsyncSession,
    token: str | None,
    *,
    ttl: timedelta,
    device_ttl: timedelta,
    require_kind: SessionKind | None = None,
) -> ResolvedSession | None:
    """The session ``token`` signs in, or ``None``.

    ``None`` for no token, an unknown one, an expired row, a deactivated
    account, and a row of a kind other than ``require_kind`` (when given) —
    all the same, because the caller answers all of them with one 401. A row
    refused for its kind is not extended.

    Slides the row forward by its own kind's TTL (``ttl`` for a browser
    session, ``device_ttl`` for a device one) when it is more than
    :data:`EXTEND_AFTER` past its last extension, setting ``last_seen_at`` in
    the same UPDATE, and commits that: the extension must survive even if the
    request it rode in on later raises.
    """
    if not token:
        return None

    row = await db.execute(
        select(Session, User)
        .join(User, User.id == Session.user_id)
        .where(Session.id == hash_token(token))
    )
    found = row.first()
    if found is None:
        return None
    session_row: Session = found[0]
    user: User = found[1]

    now = datetime.now(UTC)
    if session_row.expires_at <= now or not user.is_active:
        return None
    if require_kind is not None and session_row.kind is not require_kind:
        return None

    kind_ttl = device_ttl if session_row.kind is SessionKind.DEVICE else ttl
    extended: datetime | None = None
    if session_row.expires_at - now < kind_ttl - EXTEND_AFTER:
        extended = now + kind_ttl
        session_row.expires_at = extended
        session_row.last_seen_at = now
        await db.commit()

    return ResolvedSession(
        user=user, session_id=session_row.id, kind=session_row.kind, extended_until=extended
    )


async def resolve_session(
    db: AsyncSession,
    token: str | None,
    *,
    ttl: timedelta,
    device_ttl: timedelta | None = None,
    on_extend: Callable[[datetime], None] | None = None,
) -> User | None:
    """The signed-in user for ``token``, or ``None`` (any kind of session).

    A thin wrapper over :func:`resolve_token` for callers that only need the
    user; ``device_ttl`` defaults to ``ttl``.

    ``None`` covers every failure the same way — no cookie, a tampered or
    unknown token, an expired row, a deactivated account — because the caller
    turns all of them into the same 401 and there is nothing useful to tell
    the client apart from "log in again".

    Deactivation takes effect immediately: ``is_active`` is checked here, on
    every request, rather than only at login, so an admin switching a user off
    ends that user's existing sessions without having to delete rows.

    Commits when it extends the session. That is a write inside what is
    otherwise a read, and it is deliberate: the extension must survive even if
    the request it rode in on later raises.

    ``on_extend`` is called with the *new* expiry whenever the row is pushed
    out, and not otherwise. The caller needs it because the row is only half
    the session: the cookie carries its own ``Max-Age``, and a database row
    that lives for another 30 days behind a cookie the browser drops in one is
    a session that expires exactly as if nothing had been extended. The
    service does not set cookies itself — it has no response to set one on —
    so it reports the fact and :class:`arc.api.csrf.SessionRefreshMiddleware`
    turns it into a ``Set-Cookie``.
    """
    resolved = await resolve_token(
        db, token, ttl=ttl, device_ttl=device_ttl if device_ttl is not None else ttl
    )
    if resolved is None:
        return None
    if resolved.extended_until is not None and on_extend is not None:
        on_extend(resolved.extended_until)
    return resolved.user


async def delete_session(db: AsyncSession, token: str | None) -> bool:
    """Drop the row for ``token``. ``False`` if there was nothing to drop."""
    if not token:
        return False
    result = cast(
        "CursorResult[Any]",
        await db.execute(delete(Session).where(Session.id == hash_token(token))),
    )
    return bool(result.rowcount)


async def delete_session_by_id(db: AsyncSession, session_id: str) -> bool:
    """Drop the row whose id (the token's hash) is ``session_id``. Not committed."""
    result = cast(
        "CursorResult[Any]", await db.execute(delete(Session).where(Session.id == session_id))
    )
    return bool(result.rowcount)


async def list_sessions(db: AsyncSession, user_id: int) -> list[Session]:
    """``user_id``'s unexpired sessions, most recently seen first."""
    rows = await db.scalars(
        select(Session)
        .where(Session.user_id == user_id, Session.expires_at > datetime.now(UTC))
        .order_by(Session.last_seen_at.desc(), Session.created_at.desc(), Session.ref)
    )
    return list(rows)


async def revoke_session(db: AsyncSession, user_id: int, ref: str) -> str | None:
    """End ``user_id``'s session with public handle ``ref``. Not committed.

    Returns the ended row's id, or ``None`` when ``user_id`` has no session
    with that ``ref`` — including when the ``ref`` is somebody else's, which
    the caller must answer exactly like an unknown one (404), so a ``ref``
    says nothing about whose it is.
    """
    result = await db.execute(
        delete(Session).where(Session.user_id == user_id, Session.ref == ref).returning(Session.id)
    )
    return result.scalar_one_or_none()


async def delete_user_sessions(
    db: AsyncSession, user_id: int, *, except_id: str | None = None
) -> int:
    """Drop every session of ``user_id`` except ``except_id``; returns how many went.

    M22 (spec FR-E2, FR-E4): a password reset ends **every** session of the
    user (``except_id=None``), a change every *other* one (``except_id`` the
    caller's own session id, i.e. ``sha256`` of its token). By ``user_id``, so
    it covers any later kind of session too (M23). Not committed.
    """
    statement = delete(Session).where(Session.user_id == user_id)
    if except_id is not None:
        statement = statement.where(Session.id != except_id)
    result = cast("CursorResult[Any]", await db.execute(statement))
    return max(result.rowcount, 0)


async def purge_expired(db: AsyncSession) -> int:
    """Delete every session past its expiry; returns how many went.

    Expired rows are already refused by :func:`resolve_session`, so this is
    housekeeping rather than a security control — it stops the table growing
    without bound. Run hourly by the worker's scheduler (``arc.worker``).
    """
    result = cast(
        "CursorResult[Any]",
        await db.execute(delete(Session).where(Session.expires_at <= datetime.now(UTC))),
    )
    await db.commit()
    return max(result.rowcount, 0)


__all__ = [
    "COOKIE_NAME",
    "EXTEND_AFTER",
    "USER_AGENT_LIMIT",
    "NewDeviceSession",
    "NewSession",
    "ResolvedSession",
    "create_device_session",
    "create_session",
    "delete_session",
    "delete_session_by_id",
    "delete_user_sessions",
    "list_sessions",
    "purge_expired",
    "resolve_session",
    "resolve_token",
    "revoke_session",
]
