"""Login, logout, "who am I", passwords, and device sessions (spec §2; M22; M23).

Since M23 it also carries the native app's sign-in: ``POST /api/auth/token``
issues a device session whose token is returned once in the body,
``DELETE /api/auth/token`` ends the calling session, and ``/sessions`` lists
and revokes the caller's own browser and device sessions.

Since M22 this router also carries the password routes: whether email is
configured (``/options``), "forgot password" (``/password/forgot``), the reset
link (``/password/reset/{token}``) and a change while signed in
(``/password``). The business rules are in :mod:`arc.services.auth.reset`.

The cookie is set and cleared in exactly one place — :func:`set_session_cookie`
and :func:`clear_session_cookie` — so the flags that make it safe
(``HttpOnly``, ``SameSite=Lax``, ``Secure`` in production) cannot drift apart
between the routes that issue it. :class:`SessionRefreshMiddleware` lives here
for the same reason: it re-issues that cookie, so it must use those flags.
"""

from __future__ import annotations

import math
import re
from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import Annotated, Any, Final

from fastapi import APIRouter, Depends, HTTPException, Path, Request, Response, status
from fastapi.exceptions import RequestValidationError
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
)
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.types import ASGIApp

from arc.api.deps import (
    AUTH_VIA_BEARER,
    SESSION_ID,
    SESSION_REFRESHED_UNTIL,
    CurrentUser,
    OptionalUser,
    SessionDep,
    SettingsDep,
)
from arc.api.schemas import UserOut
from arc.config import Settings
from arc.core.security import MAX_PASSWORD_LENGTH, PasswordPolicyError
from arc.models import SESSION_REF_LENGTH, SessionKind, User
from arc.models.user import SESSION_LABEL_LENGTH
from arc.services.auth import (
    COOKIE_NAME,
    authenticate,
    create_device_session,
    create_session,
    delete_session,
    delete_session_by_id,
    list_sessions,
    normalize_email,
    revoke_session,
)
from arc.services.auth import reset as reset_service
from arc.services.auth.ratelimit import LoginRateLimiter, RateLimitWindow
from arc.services.email import names as email_jobs
from arc.services.email.config import email_configured
from arc.services.trips.device import canonical_device_id

router = APIRouter(prefix="/api/auth", tags=["auth"])

#: One message for "no such account", "wrong password" and "deactivated".
#: Telling them apart is a free user-enumeration and account-status oracle.
INVALID_CREDENTIALS = "invalid credentials"
RATE_LIMITED = "too many login attempts"
#: ``DELETE /api/auth/sessions/{ref}`` (and the admin's) for a ref that is not
#: the caller's: unknown, already ended, or another user's — all the same.
SESSION_NOT_FOUND = "session not found"
#: A device id that is not a version-4 UUID (the same rule as
#: ``/api/devices/{device_id}``, so the app uses one id for both).
BAD_DEVICE_ID = "device_id must be a version 4 UUID"

MAX_EMAIL_LENGTH = 320

#: A NUL or other control character in an address or a device label (M23
#: review). PostgreSQL cannot store a NUL at all (the INSERT, or the address
#: lookup, would be a 500 whose error carries the bound parameters into the
#: log); the others have no business in either. Surrounding whitespace that
#: :func:`normalize_email` / the label's own strip would remove is not counted.
CONTROL_CHARACTERS = "must not contain control characters"
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def _no_control_characters(value: str) -> str:
    if "\x00" in value or _CONTROL.search(value.strip()):
        raise ValueError(CONTROL_CHARACTERS)
    return value


def _no_nul(value: str) -> str:
    """A password may hold any other character, control ones included: one
    set with a tab must still sign in. A NUL is refused like everywhere else."""
    if "\x00" in value:
        raise ValueError(CONTROL_CHARACTERS)
    return value


#: An address or label with no control characters (see :data:`_CONTROL`).
PlainText = Annotated[str, AfterValidator(_no_control_characters)]
#: A password with no NUL.
NoNulText = Annotated[str, AfterValidator(_no_nul)]

#: The one answer "forgot password" ever gives (FR-E2): the same sentence and
#: status whether or not an active account has the address.
FORGOT_ACCEPTED = "If an active account has that address, a reset link is on its way."
#: Every token failure on the reset routes (FR-E2): unknown, used, expired,
#: superseded, or a deactivated account.
RESET_NOT_FOUND = "This link has expired or was already used. Ask for a new one."
FORGOT_RATE_LIMITED = "too many password reset requests"
RESET_RATE_LIMITED = "too many password reset requests"
CHANGE_RATE_LIMITED = "too many password change attempts"
WRONG_PASSWORD = "your current password is not right"


class LoginRequest(BaseModel):
    """Credentials. ``email`` is matched case-insensitively.

    The address is not format-validated: an address that does not exist fails
    the same way a wrong password does, and a 422 here would tell a caller
    which of the two it was without even a lookup.
    """

    # `extra="forbid"`: a field the server does not know is a client bug or a
    # probe, and answering 422 is cheaper than silently ignoring it.
    model_config = ConfigDict(extra="forbid")

    email: PlainText = Field(min_length=1, max_length=MAX_EMAIL_LENGTH)
    #: Deliberately *not* `max_length`-bounded. Pydantic's 422 for a length
    #: violation echoes the offending value back in `input`, which would put
    #: the caller's password in the response body and in any log that keeps
    #: bodies. The length is checked in the handler instead (see `login`).
    #: Parsed by hand (:func:`parse_body`) so no 422 echoes either field.
    password: NoNulText = Field(min_length=1)


def set_session_cookie(response: Response, token: str, settings: Settings) -> None:
    """Attach the session cookie.

    ``HttpOnly`` keeps it away from any script (so an XSS cannot lift it),
    ``SameSite=Lax`` is the first half of the CSRF defence (the origin check in
    :mod:`arc.api.csrf` is the second), and ``Secure`` is set in production
    only — a dev server on plain ``http://localhost`` would otherwise never
    receive the cookie back.
    """
    response.set_cookie(
        key=COOKIE_NAME,
        value=token,
        max_age=int(settings.session_ttl.total_seconds()),
        httponly=True,
        samesite="lax",
        secure=settings.is_prod,
        path="/",
    )


def clear_session_cookie(response: Response, settings: Settings) -> None:
    """Expire the cookie. The attributes must match the ones it was set with."""
    response.delete_cookie(
        key=COOKIE_NAME,
        httponly=True,
        samesite="lax",
        secure=settings.is_prod,
        path="/",
    )


class SessionRefreshMiddleware(BaseHTTPMiddleware):
    """Re-issue the session cookie whenever this request slid the row forward.

    A session has two halves that expire independently: the ``sessions`` row
    and the cookie's ``Max-Age``. :func:`arc.services.auth.resolve_session`
    pushes the row out on a request more than a day past its last extension,
    and without this the cookie would still die at ``SESSION_TTL_DAYS`` after
    *login* — sliding expiry that does not actually slide.

    Runs after the handler because the decision is made inside it: the
    dependency records the new expiry on ``request.state`` (see
    :data:`arc.api.deps.SESSION_REFRESHED_UNTIL`) and this reads it off the way
    out. A request that did not extend anything sets no header at all, so the
    common case costs one ``getattr``.
    """

    def __init__(self, app: ASGIApp, settings: Settings) -> None:
        super().__init__(app)
        self.settings = settings

    async def dispatch(
        self, request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        response = await call_next(request)

        # M23: a request authenticated by ``Authorization: Bearer`` (the native
        # app) never gets a cookie. ``get_optional_user`` already records no
        # refresh for one; this is the second lock on the same door.
        if getattr(request.state, AUTH_VIA_BEARER, False):
            return response
        until = getattr(request.state, SESSION_REFRESHED_UNTIL, None)
        if until is None:
            return response
        token = request.cookies.get(COOKIE_NAME)
        if not token:  # pragma: no cover - nothing can be extended without one
            return response
        # A handler that issued its own session cookie (login, invite accept)
        # has the newer token; never overwrite it with the one that arrived.
        if any(
            value.startswith(f"{COOKIE_NAME}=") for value in response.headers.getlist("set-cookie")
        ):
            return response

        set_session_cookie(response, token, self.settings)
        return response


def client_ip(request: Request) -> str:
    """The address the rate limiter counts against.

    Behind a reverse proxy this is only the *visitor's* address if uvicorn was
    told to trust ``X-Forwarded-For``; otherwise it is the proxy, and every
    user shares one budget. ``deploy/docker-compose.yml`` therefore runs the
    api with ``--forwarded-allow-ips`` set to the *frontend* compose subnet,
    which only Caddy is attached to. It must never be ``*``: uvicorn then
    takes the leftmost ``X-Forwarded-For`` entry, which is whatever the
    visitor's own browser put there — a free way to spoof an address, evade
    the budget, and lock somebody else out of it.
    """
    return request.client.host if request.client else "unknown"


async def check_credentials(
    request: Request, session: AsyncSession, raw_email: str, password: str
) -> User:
    """The account for these credentials, or the 429/401 to answer with.

    Shared by the web sign-in (``/login``) and the app's (``/token``, M23) so
    the two are one rule, not two copies: the same budget (one limiter, so an
    attempt on either route counts against both), the same order, the same
    failure bodies, and the same Argon2 work on an unknown address.
    """
    limiter: LoginRateLimiter = request.app.state.login_rate_limiter
    ip = client_ip(request)
    email = normalize_email(raw_email)

    wait = limiter.retry_after(ip=ip, email=email)
    if wait is not None:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=RATE_LIMITED,
            # Rounded up: a client that obeys a rounded-down value is refused
            # a second time, which looks like the limit never lifting.
            headers={"Retry-After": str(max(1, math.ceil(wait)))},
        )
    # Counted as soon as the attempt is admitted — before the credentials are
    # looked at, and whatever the outcome — so that a wrong password costs a
    # slot and a correct one cannot be used to reset the budget between
    # guesses.
    limiter.record(ip=ip, email=email)

    # No stored password is longer than the policy allows, so an over-long one
    # cannot match anything: refuse it as bad credentials rather than paying
    # Argon2 for an answer that is already known. Not a 422 — that would echo
    # the password back in the validation error.
    if len(password) > MAX_PASSWORD_LENGTH:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=INVALID_CREDENTIALS)

    user = await authenticate(session, raw_email, password)
    if user is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=INVALID_CREDENTIALS)
    return user


@router.post(
    "/login",
    response_model=UserOut,
    summary="Sign in with email and password",
    responses={
        401: {"description": INVALID_CREDENTIALS},
        422: {"description": "malformed body (never echoed back)"},
        429: {"description": RATE_LIMITED},
    },
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {"application/json": {"schema": LoginRequest.model_json_schema()}},
        }
    },
)
async def login(
    request: Request, response: Response, session: SessionDep, settings: SettingsDep
) -> User:
    body = await parse_body(request, LoginRequest)
    user = await check_credentials(request, session, body.email, body.password)
    issued = await create_session(
        session,
        user.id,
        ttl=settings.session_ttl,
        user_agent=request.headers.get("user-agent"),
    )
    await session.commit()
    set_session_cookie(response, issued.token, settings)
    return user


@router.post(
    "/logout",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    summary="Sign out (idempotent)",
)
async def logout(request: Request, session: SessionDep, settings: SettingsDep) -> Response:
    """Delete the session row and clear the cookie.

    Always 204, even with no cookie or a stale one: "log me out" has no
    failure mode worth reporting, and a client tidying up after an expired
    session should not have to handle an error.
    """
    await delete_session(session, request.cookies.get(COOKIE_NAME))
    await session.commit()

    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    clear_session_cookie(response, settings)
    return response


@router.get("/me", response_model=UserOut, summary="The signed-in user")
async def me(user: CurrentUser) -> User:
    return user


# --- Device sessions (M23, spec FR-N) -------------------------------------------


class TokenRequest(BaseModel):
    """The native app's sign-in: credentials plus which device is asking.

    Parsed by hand in :func:`issue_token` rather than as a body parameter, so
    a 422 never echoes the request back: a missing ``device_id`` would
    otherwise be reported with the whole object — password included — as its
    ``input``.
    """

    model_config = ConfigDict(extra="forbid")

    email: PlainText = Field(min_length=1, max_length=MAX_EMAIL_LENGTH)
    #: Not length-bounded, like :class:`LoginRequest`'s (see there).
    password: NoNulText = Field(min_length=1)
    #: The device's own UUID (version 4), the one it also reports holdings
    #: under. Any spelling :class:`uuid.UUID` accepts; stored canonical.
    device_id: str = Field(min_length=32, max_length=45)
    #: What the device calls itself, shown in the signed-in sessions list.
    label: PlainText | None = Field(default=None, max_length=SESSION_LABEL_LENGTH)

    @field_validator("device_id")
    @classmethod
    def _canonical_device_id(cls, value: str) -> str:
        try:
            return canonical_device_id(value)
        except ValueError:
            raise ValueError(BAD_DEVICE_ID) from None

    @field_validator("label")
    @classmethod
    def _blank_label_is_none(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return value.strip() or None


class TokenOut(BaseModel):
    """A new device session. ``token`` appears here once and nowhere else."""

    token: str
    expires_at: datetime
    user: UserOut


#: ``Cache-Control`` for the token response: no cache, proxy or browser may
#: keep a copy of a credential.
NO_STORE: Final[dict[str, str]] = {"Cache-Control": "no-store", "Pragma": "no-cache"}


_JSON_INVALID: Final = [{"type": "json_invalid", "loc": ("body",), "msg": "JSON decode error"}]


async def parse_body[M: BaseModel](request: Request, model: type[M]) -> M:
    """The JSON body as ``model``, or a 422 that carries no input.

    For the credential routes (``/login``, ``/token``): FastAPI's own 422
    echoes each offending value back as ``input`` (and a missing field's error
    the whole object, password included). Malformed JSON, nested too deep to
    decode (``RecursionError``), is the same ``json_invalid`` 422 as any other.
    """
    try:
        raw: Any = await request.json()
    except ValueError, RecursionError:
        raise RequestValidationError(_JSON_INVALID, body=None) from None
    try:
        return model.model_validate(raw)
    except ValidationError as exc:
        errors = [
            {**error, "loc": ("body", *error["loc"])}
            for error in exc.errors(include_url=False, include_input=False, include_context=False)
        ]
        raise RequestValidationError(errors, body=None) from None


@router.post(
    "/token",
    response_model=TokenOut,
    summary="Sign a device in and get its token (the native app)",
    responses={
        401: {"description": INVALID_CREDENTIALS},
        422: {"description": f"malformed body, e.g. {BAD_DEVICE_ID}"},
        429: {"description": RATE_LIMITED},
    },
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {"application/json": {"schema": TokenRequest.model_json_schema()}},
        }
    },
)
async def issue_token(
    request: Request, response: Response, session: SessionDep, settings: SettingsDep
) -> TokenOut:
    """A device session for ``device_id`` (M23): the token, in this body only.

    Rate-limited and checked exactly like ``/login`` (:func:`check_credentials`).
    The token is never set as a cookie and never logged; only its ``sha256``
    is stored. A new token for the same user and device ends that device's
    previous session, so a reinstall does not pile up rows.
    """
    body = await parse_body(request, TokenRequest)
    user = await check_credentials(request, session, body.email, body.password)
    issued = await create_device_session(
        session,
        user.id,
        device_id=body.device_id,
        label=body.label,
        ttl=settings.device_session_ttl,
        user_agent=request.headers.get("user-agent"),
    )
    await session.commit()
    response.headers.update(NO_STORE)
    return TokenOut(
        token=issued.token, expires_at=issued.expires_at, user=UserOut.model_validate(user)
    )


def forget_refresh(request: Request) -> None:
    """Drop a pending cookie refresh: the session it would refresh is gone."""
    setattr(request.state, SESSION_REFRESHED_UNTIL, None)


@router.delete(
    "/token",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    summary="End the calling session (the app's sign-out; idempotent)",
)
async def end_token(request: Request, user: OptionalUser, session: SessionDep) -> Response:
    """Delete the session this request is authenticated by. Always 204.

    Like ``/logout``, "sign me out" has no failure worth reporting: with no
    valid credential there is nothing to end.
    """
    session_id: str | None = getattr(request.state, SESSION_ID, None)
    if user is not None and session_id is not None:
        await delete_session_by_id(session, session_id)
        await session.commit()
        forget_refresh(request)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


class SessionOut(BaseModel):
    """One signed-in session, as its owner sees it. Never its id or token."""

    model_config = ConfigDict(from_attributes=True)

    ref: str
    kind: SessionKind
    label: str | None
    created_at: datetime
    last_seen_at: datetime
    #: Whether this is the session the request was made with.
    current: bool = False


SessionRef = Annotated[
    str,
    Path(
        min_length=SESSION_REF_LENGTH,
        max_length=SESSION_REF_LENGTH,
        pattern="^[0-9a-f]+$",
        description="A session's public handle (``ref`` in the sessions list).",
    ),
]


@router.get(
    "/sessions", response_model=list[SessionOut], summary="Your signed-in browsers and devices"
)
async def sessions_index(
    request: Request, user: CurrentUser, session: SessionDep
) -> list[SessionOut]:
    current: str | None = getattr(request.state, SESSION_ID, None)
    rows = await list_sessions(session, user.id)
    return [
        SessionOut.model_validate(row).model_copy(update={"current": row.id == current})
        for row in rows
    ]


@router.delete(
    "/sessions/{ref}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    summary="Sign one of your sessions out",
    responses={404: {"description": SESSION_NOT_FOUND}},
)
async def sessions_revoke(
    ref: SessionRef, request: Request, user: CurrentUser, session: SessionDep
) -> Response:
    """End one of the caller's own sessions; another user's ``ref`` is a 404."""
    ended = await revoke_session(session, user.id, ref)
    if ended is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=SESSION_NOT_FOUND)
    await session.commit()
    if ended == getattr(request.state, SESSION_ID, None):
        forget_refresh(request)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --- Passwords (M22, spec FR-E1–FR-E4) ----------------------------------------


def _too_many(detail: str, wait: float) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_429_TOO_MANY_REQUESTS,
        detail=detail,
        # Rounded up, as login's is: a client obeying a rounded-down value is
        # refused a second time.
        headers={"Retry-After": str(max(1, math.ceil(wait)))},
    )


class AuthOptions(BaseModel):
    """What the sign-in page may offer before anyone is signed in."""

    #: Whether "Forgot password?" is offered (email configured) or the line
    #: "Forgot your password? Ask the admin for a reset link." (FR-E1).
    password_reset_email: bool


@router.get("/options", response_model=AuthOptions, summary="Sign-in options (public)")
async def options(settings: SettingsDep) -> AuthOptions:
    return AuthOptions(password_reset_email=email_configured(settings))


class ForgotRequest(BaseModel):
    """An address to send a reset link to. Not format-validated, like login's:
    a 422 for one address and a 202 for another would be a difference."""

    model_config = ConfigDict(extra="forbid")

    email: str = Field(min_length=1, max_length=MAX_EMAIL_LENGTH)


def _could_be_an_address(email: str) -> bool:
    """No control characters (CR, LF, NUL…) and an ``@``: nothing more is asked."""
    return "@" in email and not any(ord(char) < 32 or ord(char) == 127 for char in email)


class Accepted(BaseModel):
    detail: str


@router.post(
    "/password/forgot",
    response_model=Accepted,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Ask for a password reset link by email (public)",
    responses={429: {"description": FORGOT_RATE_LIMITED}},
)
async def forgot_password(
    body: ForgotRequest, request: Request, session: SessionDep, settings: SettingsDep
) -> Accepted:
    """Always 202 with the same body (FR-E2).

    No account lookup happens here: the request always queues the same job
    (deduplicated on the address), and the job decides, out of band, whether
    there is an active account to send to. So neither the body, the status nor
    the timing says whether the address has an account. Rate-limited per
    network address and per address asked about, counted before anything else.
    """
    limiter: LoginRateLimiter = request.app.state.forgot_rate_limiter
    ip = client_ip(request)
    email = normalize_email(body.email)
    wait = limiter.retry_after(ip=ip, email=email)
    if wait is not None:
        raise _too_many(FORGOT_RATE_LIMITED, wait)
    limiter.record(ip=ip, email=email)

    # Queued only while email is configured (a global fact, not a per-address
    # one, so skipping says nothing about accounts) and only for an address
    # that could be one: a control character (a NUL cannot even be stored in a
    # JSON payload) never is, whoever asks. The answer is the same either way.
    if email_configured(settings) and _could_be_an_address(email):
        await email_jobs.enqueue_forgot(session, email)
        await session.commit()
    return Accepted(detail=FORGOT_ACCEPTED)


def check_reset_rate_limit(request: Request) -> None:
    """Per-IP budget for the two public reset-link routes, like the invite routes'."""
    limiter: RateLimitWindow = request.app.state.reset_rate_limiter
    ip = client_ip(request)
    wait = limiter.retry_after(ip)
    if wait is not None:
        raise _too_many(RESET_RATE_LIMITED, wait)
    limiter.record(ip)


ResetRateLimit = Depends(check_reset_rate_limit)
ResetToken = Annotated[str, Path(min_length=1, max_length=128)]


class ResetInfo(BaseModel):
    """What the reset page may know: whose account, and until when."""

    email: str
    expires_at: datetime


class ResetSubmit(BaseModel):
    model_config = ConfigDict(extra="forbid")

    #: No ``max_length``: a pydantic length error echoes the value back in the
    #: 422 body. ``validate_password`` checks both bounds instead.
    password: str = Field(min_length=1)


@router.get(
    "/password/reset/{token}",
    response_model=ResetInfo,
    summary="Check a password reset link (public)",
    dependencies=[ResetRateLimit],
    responses={404: {"description": RESET_NOT_FOUND}, 429: {"description": RESET_RATE_LIMITED}},
)
async def show_reset(token: ResetToken, session: SessionDep) -> ResetInfo:
    found = await reset_service.get_valid(session, token)
    if found is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=RESET_NOT_FOUND)
    reset, user = found
    return ResetInfo(email=user.email, expires_at=reset.expires_at)


@router.post(
    "/password/reset/{token}",
    response_model=UserOut,
    summary="Set a new password from a reset link and sign in (public)",
    dependencies=[ResetRateLimit],
    responses={
        404: {"description": RESET_NOT_FOUND},
        422: {"description": "the password does not meet the rule"},
        429: {"description": RESET_RATE_LIMITED},
    },
)
async def submit_reset(
    token: ResetToken,
    body: ResetSubmit,
    request: Request,
    response: Response,
    session: SessionDep,
    settings: SettingsDep,
) -> User:
    """Use the link (FR-E2): new password, every session ended, this device signed in.

    Nothing is committed until all of it has worked, so a rejected password
    leaves the link unused.
    """
    try:
        user, issued = await reset_service.reset_password(
            session,
            token,
            password=body.password,
            session_ttl=settings.session_ttl,
            user_agent=request.headers.get("user-agent"),
        )
    except reset_service.ResetNotFound:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=RESET_NOT_FOUND) from None
    except PasswordPolicyError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)
        ) from None

    if email_configured(settings):
        await email_jobs.enqueue_password_changed(session, user.id)
    await session.commit()
    set_session_cookie(response, issued.token, settings)
    return user


class PasswordChange(BaseModel):
    """Current and new password. Neither is length-bounded here (see
    :class:`ResetSubmit`): the service checks both."""

    model_config = ConfigDict(extra="forbid")

    current: str = Field(min_length=1)
    new: str = Field(min_length=1)


@router.post(
    "/password",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    summary="Change your password (signed in)",
    responses={
        400: {"description": WRONG_PASSWORD},
        422: {"description": "the new password does not meet the rule"},
        429: {"description": CHANGE_RATE_LIMITED},
    },
)
async def change_password(
    body: PasswordChange,
    request: Request,
    user: CurrentUser,
    session: SessionDep,
    settings: SettingsDep,
) -> Response:
    """FR-E4: every *other* session ends; this one stays.

    Rate-limited like login (per network address and per account), counted
    whatever the outcome, so a stolen session cannot grind through guesses
    at the current password. A wrong current password is a 400, not a 401:
    the caller *is* signed in, and a 401 would send the client to the login
    page.
    """
    limiter: LoginRateLimiter = request.app.state.password_change_rate_limiter
    ip = client_ip(request)
    key = normalize_email(user.email)
    wait = limiter.retry_after(ip=ip, email=key)
    if wait is not None:
        raise _too_many(CHANGE_RATE_LIMITED, wait)
    limiter.record(ip=ip, email=key)

    try:
        await reset_service.change_password(
            session,
            user,
            current=body.current,
            new=body.new,
            keep_session_id=getattr(request.state, SESSION_ID, None),
        )
    except reset_service.WrongPassword:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail=WRONG_PASSWORD
        ) from None
    except PasswordPolicyError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(exc)
        ) from None

    if email_configured(settings):
        await email_jobs.enqueue_password_changed(session, user.id)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


__all__ = [
    "BAD_DEVICE_ID",
    "CHANGE_RATE_LIMITED",
    "CONTROL_CHARACTERS",
    "FORGOT_ACCEPTED",
    "FORGOT_RATE_LIMITED",
    "INVALID_CREDENTIALS",
    "MAX_EMAIL_LENGTH",
    "RATE_LIMITED",
    "RESET_NOT_FOUND",
    "RESET_RATE_LIMITED",
    "SESSION_NOT_FOUND",
    "WRONG_PASSWORD",
    "SessionOut",
    "SessionRef",
    "TokenOut",
    "TokenRequest",
    "check_credentials",
    "forget_refresh",
    "parse_body",
    "check_reset_rate_limit",
    "SessionRefreshMiddleware",
    "clear_session_cookie",
    "client_ip",
    "router",
    "set_session_cookie",
]
