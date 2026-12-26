"""Device sessions: the native app's sign-in (M23 T1, spec FR-N).

``POST /api/auth/token`` issues a per-device token, returned once in the body;
the app presents it as ``Authorization: Bearer`` (and AVPlayer as the
``arc_session`` cookie). These commit for real against the test database, like
``test_auth.py``: a session is only meaningful across several requests.
"""

from __future__ import annotations

import logging
import re
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi import FastAPI, Request
from httpx import AsyncClient, Response
from sqlalchemy import select, update

from arc.api.auth import (
    BAD_DEVICE_ID,
    CONTROL_CHARACTERS,
    INVALID_CREDENTIALS,
    RATE_LIMITED,
    SESSION_NOT_FOUND,
)
from arc.api.csrf import DENIED
from arc.api.deps import (
    ADMIN_REQUIRED,
    AUTH_VIA_BEARER,
    NOT_AUTHENTICATED,
    SESSION_REFRESHED_UNTIL,
)
from arc.config import Settings
from arc.core.security import hash_token
from arc.db import SessionFactory
from arc.models import Session, SessionKind, User, UserRole
from arc.services.auth import COOKIE_NAME
from tests.conftest import ADMIN_EMAIL, ADMIN_PASSWORD, add_user, api_transport, login

pytestmark = pytest.mark.pg

USER_EMAIL = "viewer@arc.test"
USER_PASSWORD = "viewerpassword"
OTHER_EMAIL = "other@arc.test"
OTHER_PASSWORD = "otherpassword1"
NEW_PASSWORD = "a-brand-new-password"


def new_device() -> str:
    return str(uuid.uuid4())


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def sign_in_device(
    client: AsyncClient,
    email: str = USER_EMAIL,
    password: str = USER_PASSWORD,
    *,
    device_id: str | None = None,
    label: str | None = "iPad",
) -> Response:
    body: dict[str, Any] = {
        "email": email,
        "password": password,
        "device_id": device_id or new_device(),
    }
    if label is not None:
        body["label"] = label
    return await client.post("/api/auth/token", json=body)


async def device_token(client: AsyncClient, **kwargs: Any) -> str:
    response = await sign_in_device(client, **kwargs)
    assert response.status_code == 200, response.text
    token: str = response.json()["token"]
    return token


def set_cookies(response: Response) -> list[str]:
    return response.headers.get_list("set-cookie")


async def session_rows(factory: SessionFactory, user_id: int) -> list[Session]:
    async with factory() as db:
        return list(await db.scalars(select(Session).where(Session.user_id == user_id)))


# --- Issuing a token ------------------------------------------------------------------


async def test_the_token_is_in_the_body_once_and_never_in_a_cookie(
    api_client: AsyncClient, api_factory: SessionFactory, settings: Settings
) -> None:
    user = await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    device = new_device()

    response = await sign_in_device(api_client, device_id=device, label="Shahar's iPad")

    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"token", "expires_at", "user"}
    assert body["user"]["email"] == USER_EMAIL
    assert set_cookies(response) == []
    assert COOKIE_NAME not in api_client.cookies
    assert response.headers["cache-control"] == "no-store"
    token = body["token"]
    assert response.text.count(token) == 1
    expires_at = datetime.fromisoformat(body["expires_at"])
    expected = datetime.now(UTC) + settings.device_session_ttl
    assert abs((expires_at - expected).total_seconds()) < 60

    # Only the hash is stored; the raw token is in no column.
    rows = await session_rows(api_factory, user.id)
    assert len(rows) == 1
    row = rows[0]
    assert row.id == hash_token(token)
    assert row.kind is SessionKind.DEVICE
    assert row.device_id == device
    assert row.label == "Shahar's iPad"
    assert token not in {row.id, row.ref, row.device_id, row.label, row.user_agent}
    assert len(row.ref) == 32


async def test_nothing_token_like_reaches_the_logs(
    api_client: AsyncClient, api_factory: SessionFactory, caplog: pytest.LogCaptureFixture
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    caplog.set_level(logging.DEBUG)

    token = await device_token(api_client)
    assert (await api_client.get("/api/auth/me", headers=bearer(token))).status_code == 200
    assert (await api_client.get("/api/auth/sessions", headers=bearer(token))).status_code == 200
    assert (await api_client.delete("/api/auth/token", headers=bearer(token))).status_code == 204

    # A failing request: a NUL in the label once reached the INSERT, whose
    # error would carry the bound parameters (the session id among them).
    refused = await sign_in_device(api_client, label="iPad\x00")
    assert refused.status_code == 422

    assert token not in caplog.text
    assert hash_token(token) not in caplog.text
    assert USER_PASSWORD not in caplog.text
    assert re.search(r"[0-9a-f]{64}", caplog.text) is None
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR]


async def test_the_device_id_is_canonicalised_and_must_be_a_v4_uuid(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    user = await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    device = uuid.uuid4()

    # iOS spells UUIDs in upper case; stored canonical, like /api/devices.
    response = await sign_in_device(api_client, device_id=str(device).upper())
    assert response.status_code == 200, response.text
    assert [row.device_id for row in await session_rows(api_factory, user.id)] == [str(device)]

    for bad in ("not-a-uuid-at-all-not-a-uuid-at-all", str(uuid.uuid1()), "x" * 46):
        refused = await sign_in_device(api_client, device_id=bad)
        assert refused.status_code == 422, bad
        assert USER_PASSWORD not in refused.text
    refused = await sign_in_device(api_client, device_id="not-a-uuid-at-all-not-a-uuid-at-all")
    assert BAD_DEVICE_ID in refused.text


async def test_the_label_is_at_most_64_characters(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)

    assert (await sign_in_device(api_client, label="x" * 64)).status_code == 200
    refused = await sign_in_device(api_client, label="x" * 65)
    assert refused.status_code == 422
    assert USER_PASSWORD not in refused.text


async def test_a_malformed_body_never_echoes_the_password(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    """A missing field's pydantic error carries the whole object as ``input``."""
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)

    for body in (
        {"email": USER_EMAIL, "password": USER_PASSWORD},
        {"password": USER_PASSWORD, "device_id": new_device()},
        {"email": USER_EMAIL, "password": USER_PASSWORD, "device_id": new_device(), "x": 1},
        [USER_PASSWORD],
    ):
        response = await api_client.post("/api/auth/token", json=body)
        assert response.status_code == 422, body
        assert USER_PASSWORD not in response.text, response.text

    garbled = await api_client.post(
        "/api/auth/token",
        content=f'{{"password": "{USER_PASSWORD}"',
        headers={"Content-Type": "application/json"},
    )
    assert garbled.status_code == 422
    assert USER_PASSWORD not in garbled.text


async def test_control_characters_are_a_422_that_echoes_nothing(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    """A NUL used to reach PostgreSQL (which cannot store one) and 500: in the
    label on the INSERT, in the address on the lookup, on both routes."""
    user = await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    device = new_device()
    token_bodies: list[dict[str, Any]] = [
        {"email": USER_EMAIL, "password": USER_PASSWORD, "device_id": device, "label": "a\x00b"},
        {"email": USER_EMAIL, "password": USER_PASSWORD, "device_id": device, "label": "a\nb"},
        {"email": USER_EMAIL, "password": USER_PASSWORD, "device_id": device, "label": "a\x7fb"},
        {"email": f"{USER_EMAIL}\x00", "password": USER_PASSWORD, "device_id": device},
        {"email": "view\ter@arc.test", "password": USER_PASSWORD, "device_id": device},
        {"email": USER_EMAIL, "password": f"{USER_PASSWORD}\x00", "device_id": device},
    ]
    login_bodies: list[dict[str, Any]] = [
        {"email": f"{USER_EMAIL}\x00", "password": USER_PASSWORD},
        {"email": USER_EMAIL, "password": f"{USER_PASSWORD}\x00"},
    ]
    for path, bodies in (("/api/auth/token", token_bodies), ("/api/auth/login", login_bodies)):
        for body in bodies:
            response = await api_client.post(path, json=body)
            assert response.status_code == 422, (path, body, response.text)
            assert CONTROL_CHARACTERS in response.text
            assert USER_PASSWORD not in response.text
            assert "arc.test" not in response.text
            assert '"input"' not in response.text
    assert await session_rows(api_factory, user.id) == []
    assert COOKIE_NAME not in api_client.cookies

    # Surrounding whitespace is still just trimmed, as before.
    ok = await sign_in_device(api_client, email=f" {USER_EMAIL}\n", label="iPad\n")
    assert ok.status_code == 200, ok.text
    rows = await session_rows(api_factory, user.id)
    assert [row.label for row in rows] == ["iPad"]
    # Bad credentials still answer exactly as before.
    wrong = await api_client.post(
        "/api/auth/login", json={"email": USER_EMAIL, "password": "not-the-password"}
    )
    assert wrong.status_code == 401
    assert wrong.json() == {"detail": INVALID_CREDENTIALS}


async def test_a_password_with_a_tab_still_signs_in(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    """Only a NUL is refused in a password: a tab is a character it may hold."""
    await add_user(api_factory, USER_EMAIL, "tab\tpassword")
    assert (await sign_in_device(api_client, password="tab\tpassword")).status_code == 200
    await login(api_client, USER_EMAIL, "tab\tpassword")


async def test_json_nested_too_deep_is_a_422_never_a_500(api_client: AsyncClient) -> None:
    """Whether ``json.loads`` gives up on this depth (``RecursionError``) depends on
    the interpreter build: macOS raises, the Linux CI image decodes it. Either way
    the answer is a 422 that echoes nothing: ``json_invalid`` where the decoder gave
    up, ``model_type`` where it produced a list."""
    deep = "[" * 100_000 + "]" * 100_000
    for path in ("/api/auth/token", "/api/auth/login"):
        response = await api_client.post(
            path, content=deep, headers={"Content-Type": "application/json"}
        )
        assert response.status_code == 422, path
        detail = response.json()["detail"]
        assert [e["type"] for e in detail] in (["json_invalid"], ["model_type"]), path
        assert all("input" not in e for e in detail), path


async def test_a_recursion_error_while_decoding_is_the_json_invalid_422(
    api_client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The decoder giving up used to escape as a 500 (M23 review). Forced here, so
    the catch is proven on every platform."""
    from starlette.requests import Request

    async def too_deep(self: Request) -> object:
        raise RecursionError("maximum recursion depth exceeded")

    monkeypatch.setattr(Request, "json", too_deep)
    for path in ("/api/auth/token", "/api/auth/login"):
        response = await api_client.post(path, json={"email": USER_EMAIL})
        assert response.status_code == 422, path
        assert [e["type"] for e in response.json()["detail"]] == ["json_invalid"]


# --- Failures and the rate limit, exactly like /login ---------------------------------


async def test_unknown_email_and_wrong_password_are_indistinguishable(
    api_client: AsyncClient, api_factory: SessionFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    import arc.services.auth.users as users_module

    verified: list[str] = []
    real = users_module.verify_password_async

    async def counting(stored: str, password: str) -> bool:
        verified.append(stored)
        return await real(stored, password)

    monkeypatch.setattr(users_module, "verify_password_async", counting)

    wrong_password = await sign_in_device(api_client, password="not-the-password")
    unknown_email = await sign_in_device(api_client, email="nobody@arc.test")
    login_failure = await api_client.post(
        "/api/auth/login", json={"email": "nobody2@arc.test", "password": USER_PASSWORD}
    )

    assert wrong_password.status_code == unknown_email.status_code == 401
    assert wrong_password.json() == unknown_email.json() == {"detail": INVALID_CREDENTIALS}
    assert login_failure.json() == wrong_password.json()
    # The same Argon2 work whether or not the address exists (timing).
    assert len(verified) == 3
    assert set_cookies(wrong_password) == set_cookies(unknown_email) == []


async def test_an_inactive_user_gets_no_token(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD, is_active=False)
    response = await sign_in_device(api_client)
    assert response.status_code == 401
    assert response.json() == {"detail": INVALID_CREDENTIALS}


async def test_the_token_route_shares_the_login_budget(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    """Five per address across /login and /token together; a correct password
    does not bypass it."""
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)

    for _ in range(3):
        response = await api_client.post(
            "/api/auth/login", json={"email": USER_EMAIL, "password": "wrong-password"}
        )
        assert response.status_code == 401
    for _ in range(2):
        assert (await sign_in_device(api_client, password="wrong-password")).status_code == 401

    blocked = await sign_in_device(api_client)
    assert blocked.status_code == 429
    assert blocked.json() == {"detail": RATE_LIMITED}
    assert int(blocked.headers["retry-after"]) > 0


async def test_the_eleventh_token_attempt_from_one_ip_is_rate_limited(
    api_client: AsyncClient,
) -> None:
    for attempt in range(10):
        response = await sign_in_device(api_client, email=f"nobody{attempt}@arc.test")
        assert response.status_code == 401, response.text
    blocked = await sign_in_device(api_client, email="nobody10@arc.test")
    assert blocked.status_code == 429
    assert blocked.json() == {"detail": RATE_LIMITED}


# --- Using the token ------------------------------------------------------------------


async def test_a_bearer_device_token_works_on_api_and_media(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    token = await device_token(api_client)

    me = await api_client.get("/api/auth/me", headers=bearer(token))
    assert me.status_code == 200
    assert me.json()["email"] == USER_EMAIL
    assert set_cookies(me) == []

    # Past authentication: a 404 for an episode that does not exist, not 401.
    media = await api_client.get("/media/999999/index.m3u8", headers=bearer(token))
    assert media.status_code == 404
    anonymous = await api_client.get("/media/999999/index.m3u8")
    assert anonymous.status_code == 401


async def test_the_bearer_scheme_is_case_insensitive_and_others_are_ignored(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await add_user(api_factory, OTHER_EMAIL, OTHER_PASSWORD)
    token = await device_token(api_client)

    lower = await api_client.get("/api/auth/me", headers={"Authorization": f"bearer {token}"})
    assert lower.status_code == 200
    empty = await api_client.get("/api/auth/me", headers={"Authorization": "Bearer "})
    assert empty.status_code == 401
    basic = await api_client.get("/api/auth/me", headers={"Authorization": f"Basic {token}"})
    assert basic.status_code == 401

    # With a valid browser cookie alongside: another scheme is not ours, so the
    # cookie decides; an empty Bearer is still the Bearer scheme, so it does not.
    await login(api_client, OTHER_EMAIL, OTHER_PASSWORD)
    assert COOKIE_NAME in api_client.cookies
    basic = await api_client.get("/api/auth/me", headers={"Authorization": f"Basic {token}"})
    assert basic.status_code == 200
    assert basic.json()["email"] == OTHER_EMAIL
    for header in ("Bearer ", "Bearer", "Bearer   "):
        empty = await api_client.get("/api/auth/me", headers={"Authorization": header})
        assert empty.status_code == 401, repr(header)


async def test_any_whitespace_separates_the_bearer_scheme(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    """``Bearer\\t<token>`` is the Bearer scheme: a cookie alongside is ignored."""
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await add_user(api_factory, OTHER_EMAIL, OTHER_PASSWORD)
    token = await device_token(api_client)

    for header in (f"Bearer\t{token}", f"Bearer   {token}", f"BEARER \t {token}"):
        me = await api_client.get("/api/auth/me", headers={"Authorization": header})
        assert me.status_code == 200, repr(header)
        assert me.json()["email"] == USER_EMAIL

    await login(api_client, OTHER_EMAIL, OTHER_PASSWORD)
    assert (await api_client.get("/api/auth/me")).json()["email"] == OTHER_EMAIL
    for header in ("Bearer\tnot-a-real-token", "Bearer    not-a-real-token"):
        refused = await api_client.get("/api/auth/me", headers={"Authorization": header})
        assert refused.status_code == 401, repr(header)


async def test_a_browser_token_sent_as_a_bearer_is_refused(
    api_app: FastAPI, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    async with api_transport(api_app) as browser:
        await login(browser, USER_EMAIL, USER_PASSWORD)
        cookie_token = browser.cookies[COOKIE_NAME]

    async with api_transport(api_app) as stranger:
        response = await stranger.get("/api/auth/me", headers=bearer(cookie_token))
        assert response.status_code == 401
        assert response.json() == {"detail": NOT_AUTHENTICATED}
        media = await stranger.get("/media/999999/index.m3u8", headers=bearer(cookie_token))
        assert media.status_code == 401

        # The cookie itself still works where it belongs.
        stranger.cookies.set(COOKIE_NAME, cookie_token)
        assert (await stranger.get("/api/auth/me")).status_code == 200


async def test_a_refused_browser_bearer_is_not_extended(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    user = await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await login(api_client, USER_EMAIL, USER_PASSWORD)
    cookie_token = api_client.cookies[COOKIE_NAME]
    api_client.cookies.clear()
    nearly_gone = datetime.now(UTC) + timedelta(hours=1)
    async with api_factory() as db:
        await db.execute(
            update(Session).where(Session.user_id == user.id).values(expires_at=nearly_gone)
        )
        await db.commit()

    assert (await api_client.get("/api/auth/me", headers=bearer(cookie_token))).status_code == 401
    async with api_factory() as db:
        row = await db.get(Session, hash_token(cookie_token))
        assert row is not None
        assert row.expires_at == nearly_gone


async def test_a_device_token_sent_as_the_cookie_is_accepted(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    """The AVPlayer path: ``AVURLAssetHTTPCookiesKey`` carries the device token."""
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    token = await device_token(api_client)

    api_client.cookies.set(COOKIE_NAME, token)
    me = await api_client.get("/api/auth/me")
    assert me.status_code == 200
    assert me.json()["email"] == USER_EMAIL
    assert (await api_client.get("/media/999999/index.m3u8")).status_code == 404


async def test_the_bearer_wins_over_another_users_cookie(
    api_app: FastAPI, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await add_user(api_factory, OTHER_EMAIL, OTHER_PASSWORD)
    async with api_transport(api_app) as client:
        token = await device_token(client)
        await login(client, OTHER_EMAIL, OTHER_PASSWORD)
        assert COOKIE_NAME in client.cookies

        me = await client.get("/api/auth/me", headers=bearer(token))
        assert me.json()["email"] == USER_EMAIL

        # A failing bearer does not fall back to the cookie.
        refused = await client.get("/api/auth/me", headers=bearer("not-a-real-token"))
        assert refused.status_code == 401

        # Without the header the cookie is the other user, as before.
        assert (await client.get("/api/auth/me")).json()["email"] == OTHER_EMAIL


async def test_writes_still_need_an_origin_with_a_bearer(
    api_app: FastAPI, api_factory: SessionFactory
) -> None:
    """CSRF is unchanged: the app sends ``Origin`` itself."""
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    async with api_transport(api_app) as with_origin:
        token = await device_token(with_origin)

    async with api_transport(api_app, origin=None) as no_origin:
        sign_in = await sign_in_device(no_origin)
        assert sign_in.status_code == 403
        assert sign_in.json() == {"detail": DENIED}
        sign_out = await no_origin.delete("/api/auth/token", headers=bearer(token))
        assert sign_out.status_code == 403

    async with api_transport(api_app, origin="https://evil.example") as foreign:
        assert (await foreign.delete("/api/auth/token", headers=bearer(token))).status_code == 403

    # Still signed in: neither refused write did anything.
    async with api_transport(api_app) as client:
        assert (await client.get("/api/auth/me", headers=bearer(token))).status_code == 200


# --- One session per device -----------------------------------------------------------


async def test_signing_in_again_on_the_same_device_replaces_its_session(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    user = await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    device = new_device()

    first = await device_token(api_client, device_id=device)
    second = await device_token(api_client, device_id=device.upper(), label="iPad again")

    rows = await session_rows(api_factory, user.id)
    assert [(row.id, row.label) for row in rows] == [(hash_token(second), "iPad again")]
    assert (await api_client.get("/api/auth/me", headers=bearer(first))).status_code == 401
    assert (await api_client.get("/api/auth/me", headers=bearer(second))).status_code == 200

    third = await device_token(api_client, device_id=new_device(), label="iPhone")
    assert len(await session_rows(api_factory, user.id)) == 2
    assert (await api_client.get("/api/auth/me", headers=bearer(second))).status_code == 200
    assert (await api_client.get("/api/auth/me", headers=bearer(third))).status_code == 200


async def test_two_users_on_one_device_each_keep_a_session(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await add_user(api_factory, OTHER_EMAIL, OTHER_PASSWORD)
    device = new_device()

    mine = await device_token(api_client, device_id=device)
    theirs = await device_token(
        api_client, email=OTHER_EMAIL, password=OTHER_PASSWORD, device_id=device
    )

    assert (await api_client.get("/api/auth/me", headers=bearer(mine))).status_code == 200
    assert (await api_client.get("/api/auth/me", headers=bearer(theirs))).status_code == 200


# --- Listing and revoking -------------------------------------------------------------


async def test_the_list_shows_only_your_own_sessions_and_which_is_current(
    api_app: FastAPI, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await add_user(api_factory, OTHER_EMAIL, OTHER_PASSWORD)
    async with api_transport(api_app) as client:
        ipad = await device_token(client, label="iPad")
        await device_token(client, label="iPhone")
        await device_token(client, email=OTHER_EMAIL, password=OTHER_PASSWORD, label="Theirs")
        await login(client, USER_EMAIL, USER_PASSWORD)

        listed = await client.get("/api/auth/sessions", headers=bearer(ipad))
        assert listed.status_code == 200
        sessions = listed.json()
        assert sorted((s["kind"], s["label"]) for s in sessions) == [
            ("browser", None),
            ("device", "iPad"),
            ("device", "iPhone"),
        ]
        for entry in sessions:
            assert set(entry) == {"ref", "kind", "label", "created_at", "last_seen_at", "current"}
        assert [s["label"] for s in sessions if s["current"]] == ["iPad"]

        # From the browser, the browser row is the current one.
        from_browser = (await client.get("/api/auth/sessions")).json()
        assert [s["kind"] for s in from_browser if s["current"]] == ["browser"]


async def test_revoking_your_own_session_ends_it(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    phone = await device_token(api_client, label="iPhone")
    ipad = await device_token(api_client, label="iPad")

    sessions = (await api_client.get("/api/auth/sessions", headers=bearer(ipad))).json()
    phone_ref = next(s["ref"] for s in sessions if s["label"] == "iPhone")

    revoked = await api_client.delete(f"/api/auth/sessions/{phone_ref}", headers=bearer(ipad))
    assert revoked.status_code == 204
    assert (await api_client.get("/api/auth/me", headers=bearer(phone))).status_code == 401
    assert (await api_client.get("/api/auth/me", headers=bearer(ipad))).status_code == 200

    again = await api_client.delete(f"/api/auth/sessions/{phone_ref}", headers=bearer(ipad))
    assert again.status_code == 404
    assert again.json() == {"detail": SESSION_NOT_FOUND}


async def test_another_users_ref_is_a_404_and_stays_signed_in(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await add_user(api_factory, OTHER_EMAIL, OTHER_PASSWORD)
    mine = await device_token(api_client)
    theirs = await device_token(api_client, email=OTHER_EMAIL, password=OTHER_PASSWORD)
    their_ref = (await api_client.get("/api/auth/sessions", headers=bearer(theirs))).json()[0][
        "ref"
    ]

    response = await api_client.delete(f"/api/auth/sessions/{their_ref}", headers=bearer(mine))
    assert response.status_code == 404
    assert response.json() == {"detail": SESSION_NOT_FOUND}
    unknown = await api_client.delete(f"/api/auth/sessions/{'0' * 32}", headers=bearer(mine))
    assert unknown.json() == response.json()
    assert (await api_client.get("/api/auth/me", headers=bearer(theirs))).status_code == 200

    malformed = await api_client.delete("/api/auth/sessions/xyz", headers=bearer(mine))
    assert malformed.status_code == 422


async def test_the_sessions_routes_need_a_session(api_client: AsyncClient) -> None:
    assert (await api_client.get("/api/auth/sessions")).status_code == 401
    assert (await api_client.delete(f"/api/auth/sessions/{'0' * 32}")).status_code == 401


async def test_signing_out_ends_only_the_calling_session(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    user = await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    ipad = await device_token(api_client)
    phone = await device_token(api_client)

    response = await api_client.delete("/api/auth/token", headers=bearer(ipad))
    assert response.status_code == 204
    assert set_cookies(response) == []
    assert (await api_client.get("/api/auth/me", headers=bearer(ipad))).status_code == 401
    assert (await api_client.get("/api/auth/me", headers=bearer(phone))).status_code == 200
    assert len(await session_rows(api_factory, user.id)) == 1

    # Idempotent, like /logout.
    assert (await api_client.delete("/api/auth/token", headers=bearer(ipad))).status_code == 204
    assert (await api_client.delete("/api/auth/token")).status_code == 204


async def test_an_admin_can_revoke_a_users_session(
    admin_client: AsyncClient, api_factory: SessionFactory, api_app: FastAPI
) -> None:
    user = await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    async with api_transport(api_app) as app_client:
        token = await device_token(app_client)
        ref = (await app_client.get("/api/auth/sessions", headers=bearer(token))).json()[0]["ref"]

        # Wrong account for the ref, and an account that does not exist: 404.
        async with api_factory() as db:
            admin_id = await db.scalar(select(User.id).where(User.email == ADMIN_EMAIL))
        assert admin_id is not None
        wrong = await admin_client.delete(f"/api/users/{admin_id}/sessions/{ref}")
        assert wrong.status_code == 404
        missing = await admin_client.delete(f"/api/users/999999/sessions/{ref}")
        assert missing.status_code == 404
        assert (await app_client.get("/api/auth/me", headers=bearer(token))).status_code == 200

        revoked = await admin_client.delete(f"/api/users/{user.id}/sessions/{ref}")
        assert revoked.status_code == 204
        assert (await app_client.get("/api/auth/me", headers=bearer(token))).status_code == 401


async def test_an_admin_ending_their_own_current_session_gets_no_cookie_back(
    admin_client: AsyncClient, api_factory: SessionFactory, settings: Settings
) -> None:
    """Even when the same request slid that session, the refresh middleware
    must not re-set a cookie holding the token that was just ended."""
    cookie_token = admin_client.cookies[COOKIE_NAME]
    ref = (await admin_client.get("/api/auth/sessions")).json()[0]["ref"]
    async with api_factory() as db:
        admin_id = await db.scalar(select(User.id).where(User.email == ADMIN_EMAIL))
    # Due a slide: more than a day since its last extension.
    await _set_row(
        api_factory,
        cookie_token,
        expires_at=datetime.now(UTC) + settings.session_ttl - timedelta(days=2),
    )

    response = await admin_client.delete(f"/api/users/{admin_id}/sessions/{ref}")

    assert response.status_code == 204
    assert not [c for c in set_cookies(response) if cookie_token in c]
    async with api_factory() as db:
        assert await db.get(Session, hash_token(cookie_token)) is None
    assert (await admin_client.get("/api/auth/me")).status_code == 401


async def test_deactivating_an_account_ends_its_sessions(
    api_app: FastAPI, api_factory: SessionFactory
) -> None:
    """Turned back on, the account's old cookie and device token stay dead."""
    user = await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    async with (
        api_transport(api_app) as admin,
        api_transport(api_app) as browser,
        api_transport(api_app) as app_client,
    ):
        await login(admin, ADMIN_EMAIL, ADMIN_PASSWORD)
        await login(browser, USER_EMAIL, USER_PASSWORD)
        token = await device_token(app_client)
        assert len(await session_rows(api_factory, user.id)) == 2

        off = await admin.patch(f"/api/users/{user.id}", json={"is_active": False})
        assert off.status_code == 200, off.text
        assert await session_rows(api_factory, user.id) == []
        on = await admin.patch(f"/api/users/{user.id}", json={"is_active": True})
        assert on.status_code == 200, on.text

        assert (await browser.get("/api/auth/me")).status_code == 401
        assert (await app_client.get("/api/auth/me", headers=bearer(token))).status_code == 401
        app_client.cookies.set(COOKIE_NAME, token)
        assert (await app_client.get("/api/auth/me")).status_code == 401
        # The admin's own session is untouched.
        assert (await admin.get("/api/auth/me")).status_code == 200


async def test_a_non_admin_cannot_use_the_admin_revoke(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    other = await add_user(api_factory, OTHER_EMAIL, OTHER_PASSWORD)
    theirs = await device_token(api_client, email=OTHER_EMAIL, password=OTHER_PASSWORD)
    their_ref = (await api_client.get("/api/auth/sessions", headers=bearer(theirs))).json()[0][
        "ref"
    ]
    mine = await device_token(api_client)

    response = await api_client.delete(
        f"/api/users/{other.id}/sessions/{their_ref}", headers=bearer(mine)
    )
    assert response.status_code == 403
    assert response.json() == {"detail": ADMIN_REQUIRED}
    assert (await api_client.get("/api/auth/me", headers=bearer(theirs))).status_code == 200


# --- Passwords end device sessions ----------------------------------------------------


async def test_a_password_reset_ends_device_sessions(
    admin_client: AsyncClient, api_factory: SessionFactory, api_app: FastAPI
) -> None:
    user = await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    async with api_transport(api_app) as app_client:
        token = await device_token(app_client)
        assert (await app_client.get("/api/auth/me", headers=bearer(token))).status_code == 200

        made = await admin_client.post(f"/api/users/{user.id}/password-reset", json={})
        assert made.status_code == 201, made.text
        reset_token = made.json()["url"].rsplit("/", 1)[1]
        async with api_transport(api_app) as browser:
            done = await browser.post(
                f"/api/auth/password/reset/{reset_token}", json={"password": NEW_PASSWORD}
            )
            assert done.status_code == 200, done.text

        assert (await app_client.get("/api/auth/me", headers=bearer(token))).status_code == 401
        rows = await session_rows(api_factory, user.id)
        assert [row.kind for row in rows] == [SessionKind.BROWSER]


async def test_a_password_change_ends_device_sessions_but_not_the_caller(
    api_app: FastAPI, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    async with api_transport(api_app) as client:
        ipad = await device_token(client)
        phone = await device_token(client)
        await login(client, USER_EMAIL, USER_PASSWORD)

        changed = await client.post(
            "/api/auth/password", json={"current": USER_PASSWORD, "new": NEW_PASSWORD}
        )
        assert changed.status_code == 204, changed.text
        assert (await client.get("/api/auth/me", headers=bearer(ipad))).status_code == 401
        assert (await client.get("/api/auth/me", headers=bearer(phone))).status_code == 401
        assert (await client.get("/api/auth/me")).status_code == 200

        # And from a device: that device stays, the others go.
        ipad = await device_token(client, password=NEW_PASSWORD)
        phone = await device_token(client, password=NEW_PASSWORD)
        changed = await client.post(
            "/api/auth/password",
            json={"current": NEW_PASSWORD, "new": USER_PASSWORD},
            headers=bearer(ipad),
        )
        assert changed.status_code == 204, changed.text
        assert (await client.get("/api/auth/me", headers=bearer(ipad))).status_code == 200
        assert (await client.get("/api/auth/me", headers=bearer(phone))).status_code == 401
        client.cookies.clear()


# --- Sliding expiry, last seen, and no cookies ----------------------------------------


async def _set_row(factory: SessionFactory, token: str, **values: Any) -> None:
    async with factory() as db:
        await db.execute(update(Session).where(Session.id == hash_token(token)).values(**values))
        await db.commit()


async def _row(factory: SessionFactory, token: str) -> Session:
    async with factory() as db:
        row = await db.get(Session, hash_token(token))
        assert row is not None
        return row


async def test_last_seen_is_written_at_most_daily_and_the_device_ttl_slides(
    api_client: AsyncClient, api_factory: SessionFactory, settings: Settings
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    token = await device_token(api_client)
    long_ago = datetime.now(UTC) - timedelta(days=3)

    # Fresh (extended less than a day ago): neither column is written.
    fresh = datetime.now(UTC) + settings.device_session_ttl - timedelta(hours=1)
    await _set_row(api_factory, token, last_seen_at=long_ago, expires_at=fresh)
    for _ in range(3):
        response = await api_client.get("/api/auth/me", headers=bearer(token))
        assert response.status_code == 200
    row = await _row(api_factory, token)
    assert row.last_seen_at == long_ago
    assert row.expires_at == fresh

    # More than a day since the last extension: one UPDATE moves both, by the
    # device TTL (not the browser one), and sets no cookie.
    stale = datetime.now(UTC) + settings.device_session_ttl - timedelta(days=2)
    await _set_row(api_factory, token, expires_at=stale)
    response = await api_client.get("/api/auth/me", headers=bearer(token))
    assert response.status_code == 200
    assert set_cookies(response) == []
    row = await _row(api_factory, token)
    assert abs((row.last_seen_at - datetime.now(UTC)).total_seconds()) < 60
    expected = datetime.now(UTC) + settings.device_session_ttl
    assert abs((row.expires_at - expected).total_seconds()) < 60
    assert settings.device_session_ttl > settings.session_ttl


async def test_a_device_session_slid_through_the_cookie_sets_no_cookie(
    api_client: AsyncClient, api_factory: SessionFactory, settings: Settings
) -> None:
    """AVPlayer's cookie is the app's to set: the server never re-issues it."""
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    token = await device_token(api_client)
    await _set_row(api_factory, token, expires_at=datetime.now(UTC) + timedelta(days=10))

    api_client.cookies.set(COOKIE_NAME, token)
    response = await api_client.get("/api/auth/me")
    assert response.status_code == 200
    assert set_cookies(response) == []
    row = await _row(api_factory, token)
    expected = datetime.now(UTC) + settings.device_session_ttl
    assert abs((row.expires_at - expected).total_seconds()) < 60


async def test_a_bearer_request_never_gets_a_cookie_even_with_a_stale_browser_cookie(
    api_app: FastAPI, api_factory: SessionFactory
) -> None:
    """The browser cookie that rides along is neither resolved nor refreshed."""
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    async with api_transport(api_app) as client:
        token = await device_token(client)
        await login(client, USER_EMAIL, USER_PASSWORD)
        cookie_token = client.cookies[COOKIE_NAME]
        nearly_gone = datetime.now(UTC) + timedelta(hours=1)
        await _set_row(api_factory, cookie_token, expires_at=nearly_gone)
        await _set_row(api_factory, token, expires_at=datetime.now(UTC) + timedelta(days=10))

        for path in ("/api/auth/me", "/api/auth/sessions", "/media/999999/index.m3u8"):
            response = await client.get(path, headers=bearer(token))
            assert response.status_code in (200, 404), path
            assert set_cookies(response) == [], path
        assert (await _row(api_factory, cookie_token)).expires_at == nearly_gone

        # Without the header, the browser session slides and its cookie is set.
        response = await client.get("/api/auth/me")
        assert any(c.startswith(f"{COOKIE_NAME}=") for c in set_cookies(response))


async def test_an_expired_device_session_is_refused(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    token = await device_token(api_client)
    await _set_row(api_factory, token, expires_at=datetime.now(UTC) - timedelta(seconds=1))

    assert (await api_client.get("/api/auth/me", headers=bearer(token))).status_code == 401
    api_client.cookies.set(COOKIE_NAME, token)
    assert (await api_client.get("/api/auth/me")).status_code == 401


async def test_a_deactivated_users_device_token_stops_working(
    admin_client: AsyncClient, api_factory: SessionFactory, api_app: FastAPI
) -> None:
    user = await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    async with api_transport(api_app) as app_client:
        token = await device_token(app_client)
        off = await admin_client.patch(f"/api/users/{user.id}", json={"is_active": False})
        assert off.status_code == 200, off.text
        assert (await app_client.get("/api/auth/me", headers=bearer(token))).status_code == 401


async def test_the_refresh_middleware_skips_bearer_requests_on_its_own(
    api_app: FastAPI,
) -> None:
    """The middleware's own lock, independent of ``get_optional_user``: a
    request marked bearer-authenticated gets no cookie even if something asked
    for a refresh."""

    @api_app.get("/api/_test/refresh")
    async def refresh(request: Request, via_bearer: bool) -> dict[str, bool]:
        setattr(request.state, SESSION_REFRESHED_UNTIL, datetime.now(UTC) + timedelta(days=1))
        setattr(request.state, AUTH_VIA_BEARER, via_bearer)
        return {"ok": True}

    async with api_transport(api_app) as client:
        client.cookies.set(COOKIE_NAME, "a-cookie-value")
        marked = await client.get("/api/_test/refresh", params={"via_bearer": True})
        assert marked.status_code == 200, marked.text
        assert set_cookies(marked) == []
        unmarked = await client.get("/api/_test/refresh", params={"via_bearer": False})
        assert any(c.startswith(f"{COOKIE_NAME}=") for c in set_cookies(unmarked))
