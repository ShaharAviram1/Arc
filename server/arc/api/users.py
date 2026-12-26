"""User administration (spec §4.10 FR-D1): list, enable, promote; end a session (M23).

Admin-only apart from ``PATCH /api/users/me``, which is every account's own
profile: the timezone the schedule's weekdays are grouped in (FR-C3). It is
here rather than under ``/api/auth`` because it writes a ``users`` row, and
because a user and an admin changing the same table from two different routers
is how the two drift apart.

The rest of the router exists to protect one rule: **Arc must never end up with
no active admin**. Two guards enforce it, and both are needed:

* an admin may not deactivate or demote *themselves*. This is the friendly
  one — it catches the obvious mistake and gives a message that explains it.
  Somebody else's admin can always do it for them.
* the last active admin may not be removed by anyone. This is the one that
  survives concurrency: two admins, each demoting the other at the same
  instant, both pass the self-check and each sees the other still in place.
  The change is therefore made and *then* counted, inside a transaction
  serialised by an advisory lock, and rolled back if the count is zero.

Without them the only way back in is a database console.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, HTTPException, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from arc.api.admin_email import EMAIL_NOT_CONFIGURED
from arc.api.auth import SESSION_NOT_FOUND, SessionRef, forget_refresh
from arc.api.deps import SESSION_ID, AdminUser, CurrentUser, SessionDep, SettingsDep, UserId
from arc.api.schemas import UserAdminOut, UserOut
from arc.models import User, UserRole
from arc.services.auth import (
    count_active_admins,
    delete_user_sessions,
    lock_admin_changes,
    revoke_session,
)
from arc.services.auth import reset as reset_service
from arc.services.email import names as email_jobs
from arc.services.email.config import email_configured

router = APIRouter(prefix="/api/users", tags=["users"])

USER_NOT_FOUND = "user not found"
NO_SELF_DEACTIVATE = "you cannot deactivate your own account"
NO_SELF_DEMOTE = "you cannot change your own role"
LAST_ADMIN = "at least one active admin is required"
UNKNOWN_TIMEZONE = "not an IANA timezone this server knows"
#: FR-E3: a reset is not offered for a deactivated account (and could not be
#: used: the claim requires an active one).
USER_DEACTIVATED = "this account is deactivated"

#: The width of ``users.timezone``. Checked here so an over-long name is a 422
#: rather than a database error on the way out.
MAX_TIMEZONE_LENGTH = 64


class UserPatch(BaseModel):
    """Fields an admin may change. Omitted fields are left alone."""

    model_config = ConfigDict(extra="forbid")

    is_active: bool | None = None
    role: UserRole | None = None


class ProfilePatch(BaseModel):
    """What a user may change about their own account: the timezone (FR-C3)."""

    model_config = ConfigDict(extra="forbid")

    timezone: str = Field(min_length=1, max_length=MAX_TIMEZONE_LENGTH)

    @field_validator("timezone")
    @classmethod
    def known_zone(cls, value: str) -> str:
        """Refuse anything :mod:`zoneinfo` cannot resolve.

        The column is free text and
        :func:`arc.services.catalog.schedule.user_timezone` falls back to UTC
        rather than failing, which is right for a row that is already wrong —
        but a *write* is where the mistake can still be reported. Without this,
        ``"GMT+2"`` would be accepted, stored, and silently render every
        weekday in UTC for ever.
        """
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError) as exc:
            raise ValueError(UNKNOWN_TIMEZONE) from exc
        return value


async def _admin_views(session: AsyncSession, users: list[User]) -> list[UserAdminOut]:
    """Each account as the admin sees it, with its last reset email's time."""
    sent = await reset_service.last_sent_by_user(session)
    return [
        UserAdminOut.model_validate(user).model_copy(
            update={"last_reset_sent_at": sent.get(user.id)}
        )
        for user in users
    ]


@router.get("", response_model=list[UserAdminOut], summary="List accounts (admin)")
async def index(admin: AdminUser, session: SessionDep) -> list[UserAdminOut]:
    rows = await session.scalars(select(User).order_by(User.id))
    return await _admin_views(session, list(rows.all()))


class PasswordResetCreate(BaseModel):
    """An admin's reset for one account (FR-E3)."""

    model_config = ConfigDict(extra="forbid")

    #: ``link`` — shown once, to copy; ``email`` — sent by a job, never shown.
    deliver: Literal["link", "email"] = "link"
    expires_in_hours: int = Field(
        default=reset_service.ADMIN_DEFAULT_HOURS,
        ge=reset_service.ADMIN_MIN_HOURS,
        le=reset_service.ADMIN_MAX_HOURS,
    )


class PasswordResetCreated(BaseModel):
    """``url`` is the only sight of a copied link's token, and is ``None``
    when the link was emailed (the admin never sees an emailed one)."""

    url: str | None
    expires_at: datetime
    emailed: bool


@router.patch(
    "/me",
    response_model=UserOut,
    summary="Change your own timezone (FR-C3)",
    responses={422: {"description": UNKNOWN_TIMEZONE}},
)
async def update_me(body: ProfilePatch, user: CurrentUser, session: SessionDep) -> User:
    """Any signed-in account, and only their own row.

    Declared before ``/{user_id}`` so that ``me`` is a route and not a user id;
    it would be a 422 either way, but the order is what makes that an accident
    rather than the design.
    """
    user.timezone = body.timezone
    await session.commit()
    return user


@router.patch(
    "/{user_id}",
    response_model=UserAdminOut,
    summary="Enable/disable an account or change its role (admin)",
    responses={
        404: {"description": USER_NOT_FOUND},
        409: {"description": f"{NO_SELF_DEACTIVATE} / {NO_SELF_DEMOTE} / {LAST_ADMIN}"},
    },
)
async def update(
    user_id: UserId, body: UserPatch, admin: AdminUser, session: SessionDep
) -> UserAdminOut:
    removes_an_admin = body.is_active is False or (
        body.role is not None and body.role is not UserRole.ADMIN
    )
    if removes_an_admin:
        # Before the row is read, so that two of these run one after the
        # other rather than side by side. Released when the transaction ends,
        # either way.
        await lock_admin_changes(session)

    user = await session.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=USER_NOT_FOUND)

    if user.id == admin.id:
        if body.is_active is False:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=NO_SELF_DEACTIVATE)
        if body.role is not None and body.role is not UserRole.ADMIN:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=NO_SELF_DEMOTE)

    if body.is_active is not None:
        # Takes effect at once: `resolve_session` checks `is_active` on every
        # request, so a deactivated user's open tabs are logged out on their
        # next call rather than when their session eventually expires.
        user.is_active = body.is_active
        if not body.is_active:
            # N5: a deactivated account's reset links die now, so turning it
            # back on later does not bring an old link back to life.
            await reset_service.expire_open_resets(session, user.id)
            # M23: and so do its sessions, browser and device alike. They are
            # refused while it is off anyway, but a device's would otherwise
            # come back to life with the account, for up to 180 days.
            await delete_user_sessions(session, user.id)
    if body.role is not None:
        user.role = body.role

    if removes_an_admin:
        # Counted *after* the change and before the commit, so the question
        # asked is "what would this leave behind?" rather than "what is there
        # now?" — the second is what the caller's own admin row answers, and
        # it is exactly the one that is wrong under a concurrent demotion.
        await session.flush()
        if await count_active_admins(session) == 0:
            await session.rollback()
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=LAST_ADMIN)

    await session.commit()
    return (await _admin_views(session, [user]))[0]


@router.post(
    "/{user_id}/password-reset",
    response_model=PasswordResetCreated,
    status_code=status.HTTP_201_CREATED,
    summary="Make a password reset link for an account, or email it (admin)",
    responses={
        202: {"description": "the link is being emailed"},
        404: {"description": USER_NOT_FOUND},
        409: {"description": f"{USER_DEACTIVATED} / {EMAIL_NOT_CONFIGURED}"},
    },
)
async def create_password_reset(
    user_id: UserId,
    body: PasswordResetCreate,
    admin: AdminUser,
    session: SessionDep,
    settings: SettingsDep,
    response: Response,
) -> PasswordResetCreated:
    """FR-E3. ``link`` → 201 with the URL, shown once. ``email`` → 202; the
    ``password_reset_email`` job mints the token and sends it.

    Either way the account's other unused links die: at most one is live.
    Making a link changes nothing else — the password and the sessions stay
    until the link is used — so this cannot lock anybody out, the last admin
    included.
    """
    user = await session.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=USER_NOT_FOUND)
    if not user.is_active:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=USER_DEACTIVATED)
    lifetime = timedelta(hours=body.expires_in_hours)

    if body.deliver == "email":
        if not email_configured(settings):
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=EMAIL_NOT_CONFIGURED)
        reset = await reset_service.create_email_reset(
            session, user.id, lifetime=lifetime, created_by=admin.id
        )
        await email_jobs.enqueue_reset(session, reset.id, ttl_minutes=body.expires_in_hours * 60)
        await session.commit()
        response.status_code = status.HTTP_202_ACCEPTED
        return PasswordResetCreated(url=None, expires_at=reset.expires_at, emailed=True)

    created = await reset_service.create_link_reset(
        session, user.id, lifetime=lifetime, created_by=admin.id
    )
    await session.commit()
    return PasswordResetCreated(
        url=f"{settings.public_url.rstrip('/')}/reset-password/{created.token}",
        expires_at=created.reset.expires_at,
        emailed=False,
    )


@router.delete(
    "/{user_id}/sessions/{ref}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    summary="Sign one of an account's sessions out (admin)",
    responses={404: {"description": f"{USER_NOT_FOUND} / {SESSION_NOT_FOUND}"}},
)
async def revoke_user_session(
    user_id: UserId, ref: SessionRef, request: Request, admin: AdminUser, session: SessionDep
) -> Response:
    """M23: end one browser or device session of ``user_id``.

    404 when the account does not exist, and when ``ref`` is not one of *that*
    account's sessions (another account's ref included). Ending the admin's own
    current session is allowed: it is the same as signing out there.
    """
    if await session.get(User, user_id) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=USER_NOT_FOUND)
    ended = await revoke_session(session, user_id, ref)
    if ended is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=SESSION_NOT_FOUND)
    await session.commit()
    if ended == getattr(request.state, SESSION_ID, None):
        # The admin's own current session: if this request also slid it, the
        # refresh middleware must not re-set a cookie for a dead token.
        forget_refresh(request)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


__all__ = [
    "LAST_ADMIN",
    "MAX_TIMEZONE_LENGTH",
    "NO_SELF_DEACTIVATE",
    "NO_SELF_DEMOTE",
    "UNKNOWN_TIMEZONE",
    "USER_DEACTIVATED",
    "USER_NOT_FOUND",
    "router",
]
