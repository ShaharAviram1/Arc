"""The account-email job types and the helpers that queue them (M22, FR-E1).

Handler-free, like every ``names`` module: the routers queue these and the job
policy names them, and neither may import the handlers
(:mod:`arc.services.email.jobs`), which register in the worker only.

**No payload ever carries a token.** A reset or invite job carries the id of
its row (or, for a self-service request, the address asked about); the job
mints the token itself, writes only its hash, and sends (architecture.md §7).
"""

from __future__ import annotations

import hashlib
from typing import Final

from sqlalchemy.ext.asyncio import AsyncSession

from arc.models import Job
from arc.services.jobs.queue import enqueue

#: Send a password reset link: ``{reset_id}`` for an admin's emailed reset, or
#: ``{email}`` for a self-service "forgot password" (FR-E2, FR-E3). The second
#: form gains ``reset_id`` once the job has made its row, so a retry sends for
#: the same row with a fresh token rather than making another.
PASSWORD_RESET_EMAIL: Final[str] = "password_reset_email"
#: Send an invite link: ``{invite_id}`` (FR-E3).
INVITE_EMAIL: Final[str] = "invite_email"
#: "Your password was changed": ``{user_id}`` (FR-E2, FR-E4).
PASSWORD_CHANGED_EMAIL: Final[str] = "password_changed_email"
#: The admin's test message, to their own address: ``{user_id}`` (FR-E1).
EMAIL_TEST: Final[str] = "email_test"

EMAIL_TYPES: Final[frozenset[str]] = frozenset(
    {PASSWORD_RESET_EMAIL, INVITE_EMAIL, PASSWORD_CHANGED_EMAIL, EMAIL_TEST}
)

#: Ahead of almost everything: a person is waiting at the other end of each.
EMAIL_PRIORITY: Final[int] = 10
#: A relay that is down for a minute should not cost a reset link; five tries
#: with the queue's backoff span about an hour.
EMAIL_MAX_ATTEMPTS: Final[int] = 5


def address_key(email: str) -> str:
    """The dedupe key for a self-service request: ``sha256`` of the address.

    Hashed so the key itself is not the address (the payload still carries it:
    the job must look the account up).
    """
    return "forgot:" + hashlib.sha256(email.encode("utf-8")).hexdigest()


async def enqueue_forgot(session: AsyncSession, email: str) -> Job:
    """Queue a self-service reset for ``email`` (already normalised).

    Always — whether or not an account has that address — so the request does
    the same work either way (FR-E2). Deduplicated on the address while one is
    pending or running.
    """
    return await enqueue(
        session,
        PASSWORD_RESET_EMAIL,
        {"email": email},
        priority=EMAIL_PRIORITY,
        max_attempts=EMAIL_MAX_ATTEMPTS,
        dedupe_key=address_key(email),
    )


async def enqueue_reset(session: AsyncSession, reset_id: int, *, ttl_minutes: int) -> Job:
    """Queue the email for an admin's emailed reset row.

    ``ttl_minutes`` is the lifetime the admin chose; the job gives each token
    it mints that lifetime from the moment it mints it.
    """
    return await enqueue(
        session,
        PASSWORD_RESET_EMAIL,
        {"reset_id": reset_id, "ttl_minutes": ttl_minutes},
        priority=EMAIL_PRIORITY,
        max_attempts=EMAIL_MAX_ATTEMPTS,
        dedupe_key=f"reset:{reset_id}",
    )


async def enqueue_invite(session: AsyncSession, invite_id: int) -> Job:
    """Queue the email for an invite created with ``send_email``."""
    return await enqueue(
        session,
        INVITE_EMAIL,
        {"invite_id": invite_id},
        priority=EMAIL_PRIORITY,
        max_attempts=EMAIL_MAX_ATTEMPTS,
        dedupe_key=f"invite:{invite_id}",
    )


async def enqueue_password_changed(session: AsyncSession, user_id: int) -> Job:
    """Queue the "your password was changed" notice. One per change: no dedupe."""
    return await enqueue(
        session,
        PASSWORD_CHANGED_EMAIL,
        {"user_id": user_id},
        priority=EMAIL_PRIORITY,
        max_attempts=EMAIL_MAX_ATTEMPTS,
    )


async def enqueue_test(session: AsyncSession, user_id: int) -> Job:
    """Queue a test message to ``user_id``'s own address."""
    return await enqueue(
        session,
        EMAIL_TEST,
        {"user_id": user_id},
        priority=EMAIL_PRIORITY,
        # One try: the admin is testing the configuration and wants the
        # failure now, in the Jobs tab, not an hour of retries.
        max_attempts=1,
        dedupe_key=f"test:{user_id}",
    )


__all__ = [
    "EMAIL_MAX_ATTEMPTS",
    "EMAIL_PRIORITY",
    "EMAIL_TEST",
    "EMAIL_TYPES",
    "INVITE_EMAIL",
    "PASSWORD_CHANGED_EMAIL",
    "PASSWORD_RESET_EMAIL",
    "address_key",
    "enqueue_forgot",
    "enqueue_invite",
    "enqueue_password_changed",
    "enqueue_reset",
    "enqueue_test",
]
