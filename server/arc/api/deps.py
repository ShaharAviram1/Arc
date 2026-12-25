"""Shared FastAPI dependencies: settings, session, and who is calling.

Three levels of access, used as annotations on a route or as a router-wide
``dependencies=[…]``:

* :data:`OptionalUser` — the signed-in user, or ``None``.
* :data:`CurrentUser` — 401 ``not authenticated`` if there is nobody.
* :data:`AdminUser` — additionally 403 ``admin required`` for a non-admin.

Every ``/api`` route except ``/api/health``, the login/logout pair, the
two public invite routes and, since M22, the public password routes
(``/api/auth/options``, ``/api/auth/password/forgot`` and the two
``/api/auth/password/reset/{token}`` routes) takes one of the latter two
(spec §7: "all API and media routes require a session").

It is also where the **row-id path parameters** live (:data:`AnimeId` and
friends). Every id in Arc is a ``BIGSERIAL``, and a bare ``int`` in a path
lets a caller send a number Postgres cannot hold — the driver raises on the
way out and FastAPI turns that into a 500, which is an error page for what is
plainly a malformed request. The annotated aliases below bound the parameter
at the edge, so an out-of-range id is a 422 before any query is built.
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Final

from fastapi import Depends, HTTPException, Request, status
from fastapi import Path as PathParam
from sqlalchemy.ext.asyncio import AsyncSession

from arc.config import Settings
from arc.core.security import hash_token
from arc.db import get_session
from arc.models import User, UserRole
from arc.services.auth import COOKIE_NAME, resolve_session
from arc.services.catalog import CatalogService

NOT_AUTHENTICATED = "not authenticated"
ADMIN_REQUIRED = "admin required"

#: ``request.state`` attribute set to the new expiry when this request slid a
#: session's row forward. Read by
#: :class:`arc.api.csrf.SessionRefreshMiddleware`, which re-issues the cookie.
SESSION_REFRESHED_UNTIL = "session_refreshed_until"

#: ``request.state`` attribute holding the id (``sha256`` of the token) of the
#: session this request was authenticated by, once :func:`get_optional_user`
#: has resolved one. M22 (FR-E4): changing a password ends every *other*
#: session, and this is how the route knows which one is its own without
#: reading the cookie itself — a later token sign-in (M23) sets it the same way.
SESSION_ID = "auth_session_id"

#: Marker for "the cookie has not been looked up yet on this request".
_UNSET = object()

#: The largest value a Postgres ``bigint`` holds, and therefore the largest id
#: any Arc row can have (:func:`arc.models._columns.bigint_pk` is a
#: ``BIGSERIAL``). A path parameter above it can never name a row, and asking
#: for it is not a lookup that misses — it is a number the driver refuses to
#: bind, so it has to be refused a step earlier than the query.
MAX_ID: Final[int] = 2**63 - 1

#: The smallest. Sequences start at 1 and nothing hands out 0 or a negative id.
MIN_ID: Final[int] = 1

#: Row-id path parameters, one alias per kind of id. They are the same
#: constraint every time; separate names because they read as types at the
#: call site and because each carries its own line in the generated schema.
AnimeId = Annotated[int, PathParam(ge=MIN_ID, le=MAX_ID, description="An anime row id.")]
EpisodeId = Annotated[int, PathParam(ge=MIN_ID, le=MAX_ID, description="An episode row id.")]
InviteId = Annotated[int, PathParam(ge=MIN_ID, le=MAX_ID, description="An invite row id.")]
JobId = Annotated[int, PathParam(ge=MIN_ID, le=MAX_ID, description="A job row id.")]
MediaFileId = Annotated[int, PathParam(ge=MIN_ID, le=MAX_ID, description="A media file row id.")]
UserId = Annotated[int, PathParam(ge=MIN_ID, le=MAX_ID, description="A user row id.")]


def get_app_settings(request: Request) -> Settings:
    """The settings the app was built with (not the global singleton).

    Reading them off ``app.state`` keeps routers testable: ``create_app``
    can be handed a ``Settings`` instance and the whole app follows it.
    """
    settings: Settings = request.app.state.settings
    return settings


SettingsDep = Annotated[Settings, Depends(get_app_settings)]

#: One database session per request, from the factory the lifespan built.
#: Routers that write must commit; nothing here commits for them.
SessionDep = Annotated[AsyncSession, Depends(get_session)]


def get_catalog(request: Request) -> CatalogService:
    """The process-wide catalogue, built by :func:`arc.main.create_app`.

    One instance per app, on ``app.state``, for two reasons. The AniList client
    inside it is what paces requests to stay under AniList's limit, and a fresh
    one per request would pace against nothing (architecture.md §6). And the
    circuit breaker in front of both sources is only worth having if it is
    shared: an outage discovered by a search must not be rediscovered, at the
    cost of a timeout, by the show page a second later. Tests replace
    ``app.state.catalog`` with a service over mock transports.
    """
    catalog: CatalogService = request.app.state.catalog
    return catalog


CatalogDep = Annotated[CatalogService, Depends(get_catalog)]


async def get_optional_user(
    request: Request, session: SessionDep, settings: SettingsDep
) -> User | None:
    """Resolve the session cookie once per request, caching on ``request.state``.

    The cache matters because a route can depend on this transitively more
    than once (``AdminUser`` on the router *and* ``CurrentUser`` on the
    handler); without it each would be a separate query, and each could
    separately extend the session's expiry.

    When the session *is* extended, the new expiry is recorded on
    ``request.state`` so the cookie can be re-issued with a matching
    ``Max-Age`` on the way out (:data:`SESSION_REFRESHED_UNTIL`).
    """
    cached = getattr(request.state, "auth_user", _UNSET)
    if cached is not _UNSET:
        return cached  # type: ignore[return-value]

    def refreshed(until: datetime) -> None:
        setattr(request.state, SESSION_REFRESHED_UNTIL, until)

    token = request.cookies.get(COOKIE_NAME)
    user = await resolve_session(
        session,
        token,
        ttl=settings.session_ttl,
        on_extend=refreshed,
    )
    request.state.auth_user = user
    if user is not None and token:
        setattr(request.state, SESSION_ID, hash_token(token))
    return user


OptionalUser = Annotated[User | None, Depends(get_optional_user)]


async def get_current_user(user: OptionalUser) -> User:
    """The signed-in user, or 401."""
    if user is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=NOT_AUTHENTICATED)
    return user


CurrentUser = Annotated[User, Depends(get_current_user)]


async def get_admin_user(user: CurrentUser) -> User:
    """The signed-in user if they are an admin, else 403.

    401 and 403 are kept distinct on purpose: the client retries the first by
    sending the user to the login page, and must not do that for the second.
    """
    if user.role is not UserRole.ADMIN:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=ADMIN_REQUIRED)
    return user


AdminUser = Annotated[User, Depends(get_admin_user)]


__all__ = [
    "ADMIN_REQUIRED",
    "MAX_ID",
    "MIN_ID",
    "NOT_AUTHENTICATED",
    "SESSION_ID",
    "SESSION_REFRESHED_UNTIL",
    "AdminUser",
    "AnimeId",
    "CatalogDep",
    "CurrentUser",
    "EpisodeId",
    "InviteId",
    "JobId",
    "MediaFileId",
    "OptionalUser",
    "SessionDep",
    "SettingsDep",
    "UserId",
    "get_admin_user",
    "get_app_settings",
    "get_catalog",
    "get_current_user",
    "get_optional_user",
]
