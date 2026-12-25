"""Accounts: ``users``, ``invites``, ``password_resets``, ``sessions`` (architecture.md §4)."""

from __future__ import annotations

import secrets
from datetime import datetime

from sqlalchemy import CheckConstraint, ForeignKey, Index, String, column, false, func, true
from sqlalchemy.orm import Mapped, mapped_column

from arc.db import Base
from arc.models._columns import TZDateTime, bigint_pk, created_at
from arc.models.enums import ResetDelivery, SessionKind, UserRole, enum_column


class User(Base):
    """A person with a login. Registration is invite-only (spec §2)."""

    __tablename__ = "users"
    __table_args__ = (
        # Uniqueness is case-insensitive and enforced by the database, not by
        # a convention the auth service is trusted to follow: ``Bob@x.com``
        # and ``bob@x.com`` are the same account. A functional unique index on
        # ``lower(email)`` is the only way to say that in Postgres — a plain
        # UNIQUE on the column would let both rows in.
        #
        # ``column("email")`` rather than ``User.email``: ``__table_args__`` is
        # evaluated inside the class body, before the mapped attribute exists.
        # Declarative binds the index to the table, so it renders as
        # ``CREATE UNIQUE INDEX uq_users_email_lower ON users (lower(email))``.
        Index("uq_users_email_lower", func.lower(column("email")), unique=True),
    )

    id: Mapped[int] = bigint_pk()
    #: Stored as the user typed it; compared case-insensitively (see the index
    #: above). The auth service still lowercases on lookup so the index is hit.
    email: Mapped[str] = mapped_column(String(320), nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    role: Mapped[UserRole] = mapped_column(
        enum_column(UserRole),
        nullable=False,
        default=UserRole.USER,
        server_default=UserRole.USER.value,
    )
    is_active: Mapped[bool] = mapped_column(nullable=False, default=True, server_default=true())
    # IANA name; drives the schedule page's weekday grouping (FR-C3).
    timezone: Mapped[str] = mapped_column(
        String(64), nullable=False, default="UTC", server_default="UTC"
    )
    created_at: Mapped[datetime] = created_at()


class Invite(Base):
    """A single-use registration link (architecture.md §7).

    Only the hash of the token is stored, so a database leak does not hand
    anybody a working invite.
    """

    __tablename__ = "invites"

    id: Mapped[int] = bigint_pk()
    token_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    # Optional: an invite may be bound to an address or be a generic link.
    email: Mapped[str | None] = mapped_column(String(320))
    # The admin who issued it. Kept as history if that account is deleted.
    created_by: Mapped[int | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"),
    )
    created_at: Mapped[datetime] = created_at()
    expires_at: Mapped[datetime] = mapped_column(TZDateTime, nullable=False)
    used_at: Mapped[datetime | None] = mapped_column(TZDateTime)
    #: M22 (spec FR-E3): when the ``invite_email`` job sent the link. An
    #: emailed invite is created with an unusable placeholder ``token_hash``
    #: and the job mints the real token (architecture.md §7).
    sent_at: Mapped[datetime | None] = mapped_column(TZDateTime)
    #: M22: true when the admin asked for the invite to be emailed. With
    #: ``sent_at`` null it reads "not sent (yet)" — a job that failed for good
    #: leaves exactly that for the admin to see.
    emailed: Mapped[bool] = mapped_column(nullable=False, default=False, server_default=false())


class PasswordReset(Base):
    """One password reset link (M22, spec FR-E2, FR-E3; architecture.md §7).

    Only ``sha256(token)`` is stored, like an invite's. ``token_hash`` is null
    until a token has been minted: an emailed reset's token is minted by the
    ``password_reset_email`` job just before it sends, so the raw token never
    sits anywhere — not in this row, not in the job queue. Single use is a
    claim ``UPDATE … WHERE used_at IS NULL`` (:mod:`arc.services.auth.reset`).
    """

    __tablename__ = "password_resets"

    id: Mapped[int] = bigint_pk()
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    token_hash: Mapped[str | None] = mapped_column(String(64), unique=True)
    created_at: Mapped[datetime] = created_at()
    expires_at: Mapped[datetime] = mapped_column(TZDateTime, nullable=False)
    used_at: Mapped[datetime | None] = mapped_column(TZDateTime)
    #: When the link was made dead by something else: a newer link, a use of
    #: another one, a password change, or the account being deactivated. Kept
    #: apart from ``expires_at`` so an unsent emailed link whose lifetime ran
    #: out while its job waited to retry can still be re-minted with a full
    #: lifetime, while a superseded one never is.
    revoked_at: Mapped[datetime | None] = mapped_column(TZDateTime)
    #: When the email carrying the link went out; null for a copied link.
    sent_at: Mapped[datetime | None] = mapped_column(TZDateTime)
    #: The admin who made it; null for a self-service "forgot password".
    #: Indexed so deleting an account does not scan the table.
    created_by: Mapped[int | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), index=True
    )
    delivery: Mapped[ResetDelivery] = mapped_column(enum_column(ResetDelivery), nullable=False)


#: Length of ``sessions.ref``: 16 random bytes as lowercase hex.
SESSION_REF_LENGTH = 32

#: Longest device label kept (``sessions.label``), e.g. "Shahar's iPad".
SESSION_LABEL_LENGTH = 64


def new_session_ref() -> str:
    """A fresh public handle for a session: 128 random bits, lowercase hex."""
    return secrets.token_hex(SESSION_REF_LENGTH // 2)


class Session(Base):
    """A signed-in session: a browser's cookie or, since M23, a device's token.

    The primary key *is* the hash of the token: the raw token is only ever in
    the user's cookie (browser) or the app's Keychain (device), and a lookup
    hashes what arrives. Because the id is a credential's hash it is never
    shown to anybody; ``ref`` is the public handle the "signed-in devices"
    list and the revoke routes use instead.
    """

    __tablename__ = "sessions"
    __table_args__ = (
        # A device row always names its device and a browser row never does,
        # so "the device session of (user, device)" is well defined.
        CheckConstraint(
            "(kind = 'device') = (device_id IS NOT NULL)",
            name="device_id_iff_device",
        ),
        # One device session per (user, device): signing in again on the same
        # device replaces the row (``create_device_session``), and this is the
        # backstop. NULLs are distinct, so browser rows never collide. Also
        # serves every "this user's sessions" lookup (list, password reset).
        Index("uq_sessions_user_id_device_id", "user_id", "device_id", unique=True),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    #: Indexed for the hourly purge (``arc.worker``), which is the only query
    #: that does not go through the primary key: without it, deleting expired
    #: rows is a sequential scan of every live session every hour.
    expires_at: Mapped[datetime] = mapped_column(TZDateTime, nullable=False, index=True)
    user_agent: Mapped[str | None] = mapped_column(String(512))
    kind: Mapped[SessionKind] = mapped_column(
        enum_column(SessionKind),
        nullable=False,
        default=SessionKind.BROWSER,
        server_default=SessionKind.BROWSER.value,
    )
    #: The device's own version-4 UUID, canonical text; ``kind='device'`` only.
    device_id: Mapped[str | None] = mapped_column(String(36))
    #: What the device calls itself ("iPad"); shown in the sessions list.
    label: Mapped[str | None] = mapped_column(String(SESSION_LABEL_LENGTH))
    created_at: Mapped[datetime] = created_at()
    #: Written when the session slides forward, so at most once a day.
    last_seen_at: Mapped[datetime] = mapped_column(
        TZDateTime, nullable=False, server_default=func.now()
    )
    #: Public random handle (never derived from the token).
    ref: Mapped[str] = mapped_column(
        String(SESSION_REF_LENGTH), nullable=False, unique=True, default=new_session_ref
    )
