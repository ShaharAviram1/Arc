"""Password reset, change, and invites by email (M22 T5, spec FR-E1–FR-E4).

Against the real test database, with the worker's job runner driving the email
jobs and ``smtplib`` replaced by a recorder for every test in this file — no
SMTP connection is ever opened. Tokens are read back out of the recorded
messages, exactly as a person would read them out of their inbox.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import smtplib
from collections.abc import AsyncIterator, Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from email.message import EmailMessage
from typing import Any

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from pydantic import SecretStr
from sqlalchemy import event, select, update
from sqlalchemy.ext.asyncio import AsyncEngine

import arc.services.email.jobs  # noqa: F401  (registers the email handlers)
from arc.api.admin_email import EMAIL_NOT_CONFIGURED
from arc.api.auth import (
    CHANGE_RATE_LIMITED,
    FORGOT_ACCEPTED,
    FORGOT_RATE_LIMITED,
    RESET_NOT_FOUND,
    RESET_RATE_LIMITED,
    WRONG_PASSWORD,
)
from arc.api.csrf import DENIED
from arc.api.users import USER_DEACTIVATED
from arc.config import Settings
from arc.core.security import hash_token
from arc.db import SessionFactory
from arc.main import create_app
from arc.models import Invite, Job, JobStatus, PasswordReset, ResetDelivery, Session, User, UserRole
from arc.services.auth.invites import PLACEHOLDER_PREFIX
from arc.services.email import names
from arc.services.jobs import claim_one, run_job
from tests.conftest import ADMIN_EMAIL, ADMIN_PASSWORD, ORIGIN, add_user, api_transport, login

pytestmark = pytest.mark.pg

USER_EMAIL = "member@arc.test"
USER_PASSWORD = "member-password"
NEW_PASSWORD = "a-brand-new-password"
WORKER = "test-worker"

RESET_LINK = re.compile(r"/reset-password/([A-Za-z0-9_-]+)")
INVITE_LINK = re.compile(r"/invite/([A-Za-z0-9_-]+)")


# --- The fake SMTP server -------------------------------------------------------------


@dataclass
class Outbox:
    """Every message handed to the fake server, and a switch to refuse some."""

    messages: list[EmailMessage] = field(default_factory=list)
    #: Refuse this many sends (after recording the message, as a server that
    #: rejects at the end of DATA would have seen it).
    refuse: int = 0
    connections: int = 0

    def bodies(self) -> list[str]:
        return [str(message.get_content()) for message in self.messages]

    def tokens(self, pattern: re.Pattern[str] = RESET_LINK) -> list[str]:
        return [m.group(1) for body in self.bodies() if (m := pattern.search(body))]


@pytest.fixture
def outbox(monkeypatch: pytest.MonkeyPatch) -> Iterator[Outbox]:
    box = Outbox()

    class FakeSMTP:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            box.connections += 1

        def __enter__(self) -> FakeSMTP:
            return self

        def __exit__(self, *exc: object) -> None:
            return None

        def ehlo(self) -> None: ...

        def starttls(self, **kwargs: Any) -> None: ...

        def login(self, user: str, password: str) -> None: ...

        def send_message(self, message: EmailMessage) -> None:
            box.messages.append(message)
            if box.refuse > 0:
                box.refuse -= 1
                raise smtplib.SMTPDataError(554, b"rejected for the test")

    monkeypatch.setattr(smtplib, "SMTP", FakeSMTP)
    monkeypatch.setattr(smtplib, "SMTP_SSL", FakeSMTP)
    yield box


# --- Apps and clients -----------------------------------------------------------------


@pytest.fixture
def mail_settings(settings: Settings) -> Settings:
    return settings.model_copy(
        update={
            "smtp_host": "smtp.arc.test",
            "smtp_user": "relay-user",
            "smtp_password": SecretStr("relay-secret"),
            "smtp_from": "Arc <arc@arc.test>",
        }
    )


def wire(app: FastAPI, engine: AsyncEngine, factory: SessionFactory) -> FastAPI:
    app.state.engine = engine
    app.state.session_factory = factory
    return app


@pytest.fixture
def mail_app(
    mail_settings: Settings, pg_engine: AsyncEngine, api_factory: SessionFactory
) -> FastAPI:
    return wire(create_app(mail_settings), pg_engine, api_factory)


@pytest.fixture
async def mail_client(mail_app: FastAPI) -> AsyncIterator[AsyncClient]:
    async with api_transport(mail_app) as client:
        yield client


def client_from(app: FastAPI, ip: str, *, origin: str | None = ORIGIN) -> AsyncClient:
    """A client that the rate limiters see as ``ip``."""
    return AsyncClient(
        transport=ASGITransport(app=app, client=(ip, 51000)),
        base_url="http://test",
        headers={"Origin": origin} if origin else None,
    )


async def signed_in(app: FastAPI, email: str, password: str) -> AsyncClient:
    client = api_transport(app)
    await login(client, email, password)
    return client


# --- Running jobs ---------------------------------------------------------------------


async def run_due(factory: SessionFactory, settings: Settings) -> list[tuple[str, JobStatus]]:
    """Claim and run every due job, as the worker would; ``(type, outcome)`` each."""
    ran: list[tuple[str, JobStatus]] = []
    while True:
        async with factory() as session:
            job = await claim_one(session, WORKER)
        if job is None:
            return ran
        ran.append((job.type, await run_job(job, factory, settings)))


async def make_due(factory: SessionFactory) -> None:
    """Bring every pending job's retry forward to now."""
    async with factory() as session:
        await session.execute(
            update(Job).where(Job.status == JobStatus.PENDING).values(run_after=datetime.now(UTC))
        )
        await session.commit()


async def jobs(factory: SessionFactory) -> list[Job]:
    async with factory() as session:
        return list((await session.scalars(select(Job).order_by(Job.id))).all())


async def resets(factory: SessionFactory) -> list[PasswordReset]:
    async with factory() as session:
        rows = await session.scalars(select(PasswordReset).order_by(PasswordReset.id))
        return list(rows.all())


async def age_sent(factory: SessionFactory, *, minutes: int) -> None:
    """Pretend every sent reset email went out ``minutes`` earlier."""
    async with factory() as session:
        await session.execute(
            update(PasswordReset)
            .where(PasswordReset.sent_at.is_not(None))
            .values(sent_at=PasswordReset.sent_at - timedelta(minutes=minutes))
        )
        await session.commit()


async def forgot(client: AsyncClient, email: Any) -> Any:
    return await client.post("/api/auth/password/forgot", json={"email": email})


async def user_id(factory: SessionFactory, email: str) -> int:
    async with factory() as session:
        found = await session.scalar(select(User.id).where(User.email == email))
        assert found is not None
        return int(found)


# --- Options and the not-configured state ---------------------------------------------


async def test_options_say_whether_the_forgot_form_is_offered(
    api_client: AsyncClient, mail_client: AsyncClient
) -> None:
    assert (await api_client.get("/api/auth/options")).json() == {"password_reset_email": False}
    assert (await mail_client.get("/api/auth/options")).json() == {"password_reset_email": True}


async def test_without_email_every_email_job_ends_quietly_and_sends_nothing(
    api_client: AsyncClient, api_factory: SessionFactory, settings: Settings, outbox: Outbox
) -> None:
    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id
    async with api_factory() as session:
        await names.enqueue_forgot(session, USER_EMAIL)
        await names.enqueue_password_changed(session, uid)
        await names.enqueue_test(session, uid)
        await session.commit()
    assert (await forgot(api_client, USER_EMAIL)).status_code == 202

    ran = await run_due(api_factory, settings)

    assert {status for _, status in ran} == {JobStatus.DONE}
    assert outbox.connections == 0
    assert await resets(api_factory) == []


async def test_without_email_the_admin_email_choices_are_refused(
    admin_client: AsyncClient, api_factory: SessionFactory
) -> None:
    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id

    emailed = await admin_client.post(f"/api/users/{uid}/password-reset", json={"deliver": "email"})
    assert emailed.status_code == 409
    assert emailed.json() == {"detail": EMAIL_NOT_CONFIGURED}

    test = await admin_client.post("/api/admin/email/test")
    assert test.status_code == 409

    status = (await admin_client.get("/api/admin/email")).json()
    assert status == {
        "configured": False,
        "host": None,
        "port": 587,
        "tls": "starttls",
        "from": None,
    }

    # An invite asked to be emailed is the link it always was.
    invite = await admin_client.post(
        "/api/invites", json={"email": "new@arc.test", "send_email": True}
    )
    assert invite.status_code == 201
    assert invite.json()["emailed"] is False and invite.json()["url"]
    assert await jobs(api_factory) == []


# --- Forgot password: no enumeration --------------------------------------------------


#: Headers left out of the comparison: none today. ``date`` and ``server``
#: would differ by clock or proxy rather than by account if a layer added them,
#: so they are listed for the day one does; everything else must match.
VOLATILE_HEADERS = frozenset({"date", "server"})


def comparable(response: Any) -> dict[str, str]:
    return {k.lower(): v for k, v in response.headers.items() if k.lower() not in VOLATILE_HEADERS}


async def test_forgot_answers_byte_identically_and_does_the_same_work_for_every_address(
    mail_client: AsyncClient, api_factory: SessionFactory, pg_engine: AsyncEngine
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await add_user(api_factory, "gone@arc.test", USER_PASSWORD, is_active=False)

    statements: list[str] = []

    def record(_c: Any, _cur: Any, statement: str, *_rest: Any) -> None:
        statements.append(statement)

    answers: list[tuple[int, bytes, dict[str, str]]] = []
    work: list[list[str]] = []
    event.listen(pg_engine.sync_engine, "before_cursor_execute", record)
    try:
        for address in (USER_EMAIL, "nobody@arc.test", "gone@arc.test"):
            statements.clear()
            response = await forgot(mail_client, address)
            answers.append((response.status_code, response.content, comparable(response)))
            work.append(list(statements))
    finally:
        event.remove(pg_engine.sync_engine, "before_cursor_execute", record)

    assert answers[0][0] == 202
    assert answers[0] == answers[1] == answers[2], "status, body and headers all match"
    assert "content-type" in answers[0][2]
    assert json.loads(answers[0][1]) == {"detail": FORGOT_ACCEPTED}
    # The same statements, in the same order: the request never looks the
    # address up, so whether it has an account cannot change its work (or time).
    assert work[0] == work[1] == work[2]
    assert not any("users" in statement for statement in work[0])

    queued = await jobs(api_factory)
    assert [job.type for job in queued] == [names.PASSWORD_RESET_EMAIL] * 3
    assert [job.payload["email"] for job in queued] == [
        USER_EMAIL,
        "nobody@arc.test",
        "gone@arc.test",
    ]


async def test_the_forgot_job_sends_only_to_an_active_account(
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await add_user(api_factory, "gone@arc.test", USER_PASSWORD, is_active=False)
    for address in ("Member@ARC.test", "nobody@arc.test", "gone@arc.test"):
        assert (await forgot(mail_client, address)).status_code == 202

    ran = await run_due(api_factory, mail_settings)

    assert [status for _, status in ran] == [JobStatus.DONE] * 3
    assert [message["To"] for message in outbox.messages] == [USER_EMAIL]
    assert outbox.messages[0]["Subject"] == "Reset your Arc password"
    rows = await resets(api_factory)
    assert len(rows) == 1
    assert rows[0].delivery is ResetDelivery.EMAIL and rows[0].created_by is None
    assert rows[0].sent_at is not None
    ttl = rows[0].expires_at - rows[0].created_at
    assert timedelta(minutes=59) < ttl <= timedelta(minutes=60, seconds=5)


async def test_only_the_hash_is_stored_and_the_token_is_never_in_a_job_or_a_log(
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
    caplog: pytest.LogCaptureFixture,
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await forgot(mail_client, USER_EMAIL)
    outbox.refuse = 1  # the first send fails, so a log tail and an error are kept

    def stored(rows: list[Job]) -> str:
        return json.dumps([[j.payload, j.last_error, j.log_tail] for j in rows])

    with caplog.at_level(logging.DEBUG):
        first = await run_due(api_factory, mail_settings)
        after_failure = await jobs(api_factory)
        await make_due(api_factory)
        second = await run_due(api_factory, mail_settings)

    assert [s for _, s in first] == [JobStatus.PENDING]
    assert [s for _, s in second] == [JobStatus.DONE]
    tokens = outbox.tokens()
    assert len(tokens) == 2 and tokens[0] != tokens[1]
    # The failed run kept its log tail and error: the place a token would leak.
    assert after_failure[0].log_tail and "failed" in after_failure[0].log_tail.lower()
    assert after_failure[0].last_error and "SMTPDataError" in after_failure[0].last_error

    (row,) = await resets(api_factory)
    assert row.token_hash == hash_token(tokens[1])
    every_job = await jobs(api_factory)
    for token in tokens:
        assert token not in stored(after_failure)
        assert token not in stored(every_job)
        assert token not in caplog.text
        assert row.token_hash is not None and token not in row.token_hash
    assert set(every_job[0].payload) == {"reset_id", "ttl_minutes"}


# --- Using a link ---------------------------------------------------------------------


async def emailed_reset_token(
    client: AsyncClient, factory: SessionFactory, settings: Settings, outbox: Outbox, email: str
) -> str:
    assert (await forgot(client, email)).status_code == 202
    await run_due(factory, settings)
    return outbox.tokens()[-1]


async def test_a_reset_ends_every_session_signs_this_device_in_and_sends_the_notice(
    mail_app: FastAPI,
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    laptop = await signed_in(mail_app, USER_EMAIL, USER_PASSWORD)
    phone = await signed_in(mail_app, USER_EMAIL, USER_PASSWORD)
    token = await emailed_reset_token(mail_client, api_factory, mail_settings, outbox, USER_EMAIL)

    shown = await mail_client.get(f"/api/auth/password/reset/{token}")
    assert shown.status_code == 200
    assert shown.json()["email"] == USER_EMAIL

    used = await mail_client.post(
        f"/api/auth/password/reset/{token}", json={"password": NEW_PASSWORD}
    )

    assert used.status_code == 200, used.text
    assert used.json()["email"] == USER_EMAIL
    assert "arc_session=" in used.headers["set-cookie"]
    assert (await mail_client.get("/api/auth/me")).status_code == 200
    for other in (laptop, phone):
        assert (await other.get("/api/auth/me")).status_code == 401
        await other.aclose()
    async with api_factory() as session:
        assert len((await session.scalars(select(Session))).all()) == 1

    fresh = api_transport(mail_app)
    assert (
        await fresh.post("/api/auth/login", json={"email": USER_EMAIL, "password": USER_PASSWORD})
    ).status_code == 401
    await login(fresh, USER_EMAIL, NEW_PASSWORD)
    await fresh.aclose()

    assert [j.type for j in await jobs(api_factory)][-1] == names.PASSWORD_CHANGED_EMAIL
    await run_due(api_factory, mail_settings)
    assert outbox.messages[-1]["Subject"] == "Your Arc password was changed"
    assert outbox.messages[-1]["To"] == USER_EMAIL


async def test_two_submits_at_once_use_the_link_once(
    mail_app: FastAPI,
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    token = await emailed_reset_token(mail_client, api_factory, mail_settings, outbox, USER_EMAIL)

    async with api_transport(mail_app) as a, api_transport(mail_app) as b:
        answers = await asyncio.gather(
            a.post(f"/api/auth/password/reset/{token}", json={"password": NEW_PASSWORD}),
            b.post(f"/api/auth/password/reset/{token}", json={"password": "another-password-1"}),
        )

    assert sorted(r.status_code for r in answers) == [200, 404]
    async with api_factory() as session:
        assert len((await session.scalars(select(Session))).all()) == 1


async def test_expired_used_and_unknown_links_all_read_the_same_refusal(
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    used = await emailed_reset_token(mail_client, api_factory, mail_settings, outbox, USER_EMAIL)
    ok = await mail_client.post(f"/api/auth/password/reset/{used}", json={"password": NEW_PASSWORD})
    assert ok.status_code == 200
    await age_sent(api_factory, minutes=11)
    expired = await emailed_reset_token(mail_client, api_factory, mail_settings, outbox, USER_EMAIL)
    async with api_factory() as session:
        await session.execute(
            update(PasswordReset)
            .where(PasswordReset.token_hash == hash_token(expired))
            .values(expires_at=datetime.now(UTC) - timedelta(seconds=1))
        )
        await session.commit()

    refusals = []
    for token in (used, expired, "never-issued-token", PLACEHOLDER_PREFIX + "0" * 56):
        for response in (
            await mail_client.get(f"/api/auth/password/reset/{token}"),
            await mail_client.post(
                f"/api/auth/password/reset/{token}", json={"password": "whatever-password"}
            ),
        ):
            refusals.append((response.status_code, response.content))
    assert len(set(refusals)) == 1
    status, content = refusals[0]
    assert status == 404 and json.loads(content) == {"detail": RESET_NOT_FOUND}


async def test_a_weak_password_is_refused_and_leaves_the_link_usable(
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    token = await emailed_reset_token(mail_client, api_factory, mail_settings, outbox, USER_EMAIL)

    weak = await mail_client.post(f"/api/auth/password/reset/{token}", json={"password": "short"})
    assert weak.status_code == 422
    assert "short" not in weak.text
    good = await mail_client.post(
        f"/api/auth/password/reset/{token}", json={"password": NEW_PASSWORD}
    )
    assert good.status_code == 200


async def test_asking_again_kills_the_earlier_link(
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    first = await emailed_reset_token(mail_client, api_factory, mail_settings, outbox, USER_EMAIL)
    await age_sent(api_factory, minutes=11)
    second = await emailed_reset_token(mail_client, api_factory, mail_settings, outbox, USER_EMAIL)

    assert first != second
    assert (await mail_client.get(f"/api/auth/password/reset/{first}")).status_code == 404
    assert (await mail_client.get(f"/api/auth/password/reset/{second}")).status_code == 200


async def test_a_retry_after_a_failed_send_mints_a_fresh_link_and_kills_the_old(
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await forgot(mail_client, USER_EMAIL)
    outbox.refuse = 1
    await run_due(api_factory, mail_settings)
    (undelivered,) = outbox.tokens()
    (row,) = await resets(api_factory)
    assert row.sent_at is None and row.token_hash == hash_token(undelivered)

    await make_due(api_factory)
    await run_due(api_factory, mail_settings)

    _, delivered = outbox.tokens()
    (after,) = await resets(api_factory)
    assert after.id == row.id, "the retry sends for the same row, not a new one"
    assert after.sent_at is not None
    assert (await mail_client.get(f"/api/auth/password/reset/{undelivered}")).status_code == 404
    assert (await mail_client.get(f"/api/auth/password/reset/{delivered}")).status_code == 200


async def test_a_deactivated_account_cannot_reset(
    admin_client: AsyncClient, api_factory: SessionFactory
) -> None:
    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id
    made = await admin_client.post(f"/api/users/{uid}/password-reset", json={})
    token = made.json()["url"].rsplit("/", 1)[1]
    await admin_client.patch(f"/api/users/{uid}", json={"is_active": False})

    assert (await admin_client.get(f"/api/auth/password/reset/{token}")).status_code == 404
    refused = await admin_client.post(
        f"/api/auth/password/reset/{token}", json={"password": NEW_PASSWORD}
    )
    assert refused.status_code == 404
    again = await admin_client.post(f"/api/users/{uid}/password-reset", json={})
    assert again.status_code == 409
    assert again.json() == {"detail": USER_DEACTIVATED}


# --- The admin's reset ----------------------------------------------------------------


async def test_an_admin_link_is_shown_once_lasts_24_hours_and_works(
    admin_client: AsyncClient, api_factory: SessionFactory, api_app: FastAPI
) -> None:
    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id

    made = await admin_client.post(f"/api/users/{uid}/password-reset", json={"deliver": "link"})

    assert made.status_code == 201
    body = made.json()
    assert body["emailed"] is False
    assert body["url"].startswith("http://localhost:5173/reset-password/")
    token = body["url"].rsplit("/", 1)[1]
    expires = datetime.fromisoformat(body["expires_at"])
    assert timedelta(hours=23, minutes=59) < expires - datetime.now(UTC) <= timedelta(hours=24)
    listing = await admin_client.get("/api/users")
    assert token not in listing.text
    (row,) = await resets(api_factory)
    assert row.token_hash == hash_token(token) and row.delivery is ResetDelivery.LINK

    async with api_transport(api_app) as stranger:
        used = await stranger.post(
            f"/api/auth/password/reset/{token}", json={"password": NEW_PASSWORD}
        )
        assert used.status_code == 200
        assert (await stranger.get("/api/auth/me")).json()["email"] == USER_EMAIL
    # The admin's own session is untouched by another account's reset.
    assert (await admin_client.get("/api/auth/me")).status_code == 200


async def test_an_admin_link_lifetime_is_1_to_72_hours(
    admin_client: AsyncClient, api_factory: SessionFactory
) -> None:
    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id
    for hours, expected in ((0, 422), (73, 422), (1, 201), (72, 201)):
        response = await admin_client.post(
            f"/api/users/{uid}/password-reset", json={"expires_in_hours": hours}
        )
        assert response.status_code == expected, hours
    rows = await resets(api_factory)
    live = [r for r in rows if r.expires_at > datetime.now(UTC)]
    assert len(live) == 1, "a new link kills the earlier ones"


async def test_only_an_admin_may_make_a_reset_link_and_only_for_a_known_account(
    admin_client: AsyncClient, api_app: FastAPI, api_factory: SessionFactory
) -> None:
    assert (await admin_client.post("/api/users/999/password-reset", json={})).status_code == 404
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    member = await signed_in(api_app, USER_EMAIL, USER_PASSWORD)
    uid = await user_id(api_factory, ADMIN_EMAIL)
    assert (await member.post(f"/api/users/{uid}/password-reset", json={})).status_code == 403
    await member.aclose()


async def test_an_emailed_admin_reset_is_queued_sent_and_shown_as_sent(
    mail_app: FastAPI, api_factory: SessionFactory, mail_settings: Settings, outbox: Outbox
) -> None:
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id
    admin = await signed_in(mail_app, ADMIN_EMAIL, ADMIN_PASSWORD)

    made = await admin.post(
        f"/api/users/{uid}/password-reset", json={"deliver": "email", "expires_in_hours": 48}
    )

    assert made.status_code == 202
    assert made.json()["url"] is None and made.json()["emailed"] is True
    (job,) = await jobs(api_factory)
    assert job.type == names.PASSWORD_RESET_EMAIL and set(job.payload) == {
        "reset_id",
        "ttl_minutes",
        "dedupe_key",
    }
    (row,) = await resets(api_factory)
    assert row.token_hash is None, "no token exists until the job mints it"

    await run_due(api_factory, mail_settings)

    (token,) = outbox.tokens()
    assert "2 days" in outbox.bodies()[0] or "48 hours" in outbox.bodies()[0]
    listing = {u["email"]: u for u in (await admin.get("/api/users")).json()}
    assert listing[USER_EMAIL]["last_reset_sent_at"] is not None
    assert listing[ADMIN_EMAIL]["last_reset_sent_at"] is None
    assert (await admin.get(f"/api/auth/password/reset/{token}")).status_code == 200
    await admin.aclose()


# --- Changing a password --------------------------------------------------------------


async def test_a_change_ends_every_other_session_but_not_this_one_and_sends_the_notice(
    mail_app: FastAPI, api_factory: SessionFactory, mail_settings: Settings, outbox: Outbox
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    here = await signed_in(mail_app, USER_EMAIL, USER_PASSWORD)
    there = await signed_in(mail_app, USER_EMAIL, USER_PASSWORD)

    changed = await here.post(
        "/api/auth/password", json={"current": USER_PASSWORD, "new": NEW_PASSWORD}
    )

    assert changed.status_code == 204, changed.text
    assert (await here.get("/api/auth/me")).status_code == 200
    assert (await there.get("/api/auth/me")).status_code == 401
    (job,) = await jobs(api_factory)
    assert job.type == names.PASSWORD_CHANGED_EMAIL
    await run_due(api_factory, mail_settings)
    assert [m["Subject"] for m in outbox.messages] == ["Your Arc password was changed"]
    await login(there, USER_EMAIL, NEW_PASSWORD)
    await here.aclose()
    await there.aclose()


async def test_a_change_without_email_queues_no_notice_and_kills_open_links(
    admin_client: AsyncClient, api_app: FastAPI, api_factory: SessionFactory
) -> None:
    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id
    link = (await admin_client.post(f"/api/users/{uid}/password-reset", json={})).json()["url"]
    member = await signed_in(api_app, USER_EMAIL, USER_PASSWORD)

    changed = await member.post(
        "/api/auth/password", json={"current": USER_PASSWORD, "new": NEW_PASSWORD}
    )

    assert changed.status_code == 204
    assert await jobs(api_factory) == []
    token = link.rsplit("/", 1)[1]
    assert (await member.get(f"/api/auth/password/reset/{token}")).status_code == 404
    await member.aclose()


async def test_a_wrong_current_password_or_a_weak_new_one_is_refused(
    api_app: FastAPI, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    member = await signed_in(api_app, USER_EMAIL, USER_PASSWORD)

    wrong = await member.post(
        "/api/auth/password", json={"current": "nope-nope-nope", "new": NEW_PASSWORD}
    )
    assert wrong.status_code == 400 and wrong.json() == {"detail": WRONG_PASSWORD}
    long = await member.post("/api/auth/password", json={"current": "x" * 500, "new": NEW_PASSWORD})
    assert long.status_code == 400
    weak = await member.post("/api/auth/password", json={"current": USER_PASSWORD, "new": "short"})
    assert weak.status_code == 422 and "short" not in weak.text
    assert (await member.get("/api/auth/me")).status_code == 200
    await member.aclose()

    anonymous = api_transport(api_app)
    refused = await anonymous.post(
        "/api/auth/password", json={"current": USER_PASSWORD, "new": NEW_PASSWORD}
    )
    assert refused.status_code == 401
    await anonymous.aclose()


async def test_a_change_is_rate_limited_like_login(
    api_app: FastAPI, api_factory: SessionFactory, settings: Settings
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    member = await signed_in(api_app, USER_EMAIL, USER_PASSWORD)
    for _ in range(settings.login_rate_limit_per_email):
        response = await member.post(
            "/api/auth/password", json={"current": "wrong-password", "new": NEW_PASSWORD}
        )
        assert response.status_code == 400

    limited = await member.post(
        "/api/auth/password", json={"current": USER_PASSWORD, "new": NEW_PASSWORD}
    )

    assert limited.status_code == 429
    assert limited.json() == {"detail": CHANGE_RATE_LIMITED}
    assert int(limited.headers["Retry-After"]) >= 1
    await member.aclose()


# --- Rate limits ----------------------------------------------------------------------


async def test_forgot_is_limited_to_3_an_hour_per_address_from_any_network(
    mail_app: FastAPI,
) -> None:
    answers = []
    for n in range(4):
        async with client_from(mail_app, f"10.0.0.{n + 1}") as client:
            answers.append(await forgot(client, USER_EMAIL))
    assert [a.status_code for a in answers] == [202, 202, 202, 429]
    assert answers[-1].json() == {"detail": FORGOT_RATE_LIMITED}
    assert 3500 <= int(answers[-1].headers["Retry-After"]) <= 3600


async def test_forgot_is_limited_to_5_an_hour_per_network_address(mail_app: FastAPI) -> None:
    async with client_from(mail_app, "10.1.1.1") as client:
        codes = [(await forgot(client, f"person{n}@arc.test")).status_code for n in range(6)]
    assert codes == [202] * 5 + [429]
    async with client_from(mail_app, "10.1.1.2") as other:
        assert (await forgot(other, "person9@arc.test")).status_code == 202


async def test_the_reset_link_routes_are_limited_per_network_address(
    settings: Settings, pg_engine: AsyncEngine, api_factory: SessionFactory
) -> None:
    app = wire(
        create_app(settings.model_copy(update={"invite_rate_limit_per_ip": 2})),
        pg_engine,
        api_factory,
    )
    async with client_from(app, "10.2.2.2") as client:
        codes = [
            (await client.get("/api/auth/password/reset/unknown-token")).status_code,
            (
                await client.post(
                    "/api/auth/password/reset/unknown-token", json={"password": NEW_PASSWORD}
                )
            ).status_code,
        ]
        limited = await client.get("/api/auth/password/reset/unknown-token")
    assert codes == [404, 404]
    assert limited.status_code == 429 and limited.json() == {"detail": RESET_RATE_LIMITED}
    assert int(limited.headers["Retry-After"]) >= 1


# --- The last admin -------------------------------------------------------------------


async def test_the_last_admin_is_never_locked_out_by_a_reset_or_a_change(
    mail_app: FastAPI,
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
) -> None:
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    admin = await signed_in(mail_app, ADMIN_EMAIL, ADMIN_PASSWORD)
    uid = await user_id(api_factory, ADMIN_EMAIL)

    # A link for themselves changes nothing until it is used.
    own = await admin.post(f"/api/users/{uid}/password-reset", json={})
    assert own.status_code == 201
    assert (await admin.get("/api/users")).status_code == 200

    # A change keeps their own session.
    assert (
        await admin.post(
            "/api/auth/password", json={"current": ADMIN_PASSWORD, "new": NEW_PASSWORD}
        )
    ).status_code == 204
    assert (await admin.get("/api/users")).status_code == 200

    # A self-service reset signs them back in, still an active admin.
    token = await emailed_reset_token(mail_client, api_factory, mail_settings, outbox, ADMIN_EMAIL)
    used = await mail_client.post(
        f"/api/auth/password/reset/{token}", json={"password": "the-third-password"}
    )
    assert used.status_code == 200 and used.json()["role"] == "admin"
    assert (await mail_client.get("/api/users")).status_code == 200
    async with api_factory() as session:
        row = await session.get(User, uid)
        assert row is not None and row.is_active and row.role is UserRole.ADMIN
    await admin.aclose()


# --- Invites by email -----------------------------------------------------------------


async def test_an_emailed_invite_is_minted_by_its_job_and_its_placeholder_cannot_be_accepted(
    mail_app: FastAPI, api_factory: SessionFactory, mail_settings: Settings, outbox: Outbox
) -> None:
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    admin = await signed_in(mail_app, ADMIN_EMAIL, ADMIN_PASSWORD)

    created = await admin.post(
        "/api/invites", json={"email": "Friend@arc.test", "send_email": True}
    )

    assert created.status_code == 201
    body = created.json()
    assert body["emailed"] is True and body["url"] is None and body["token"] is None
    async with api_factory() as session:
        invite = await session.get(Invite, body["id"])
        assert invite is not None and invite.token_hash.startswith(PLACEHOLDER_PREFIX)
        placeholder = invite.token_hash
    (job,) = await jobs(api_factory)
    assert job.type == names.INVITE_EMAIL and set(job.payload) == {"invite_id", "dedupe_key"}
    for guess in (placeholder, placeholder[len(PLACEHOLDER_PREFIX) :]):
        assert (await admin.get(f"/api/invites/{guess}")).status_code == 404

    outbox.refuse = 1
    await run_due(api_factory, mail_settings)
    await make_due(api_factory)
    await run_due(api_factory, mail_settings)

    undelivered, delivered = outbox.tokens(INVITE_LINK)
    assert [m["To"] for m in outbox.messages] == ["friend@arc.test"] * 2
    assert (await admin.get(f"/api/invites/{undelivered}")).status_code == 404
    assert (await admin.get(f"/api/invites/{delivered}")).status_code == 200
    stored = json.dumps([[j.payload, j.last_error, j.log_tail] for j in await jobs(api_factory)])
    assert undelivered not in stored and delivered not in stored
    listing = (await admin.get("/api/invites")).json()
    assert listing[0]["sent_at"] is not None

    async with api_transport(mail_app) as invitee:
        accepted = await invitee.post(
            f"/api/invites/{delivered}/accept", json={"password": NEW_PASSWORD}
        )
        assert accepted.status_code == 201
    await admin.aclose()


async def test_an_open_invite_asked_to_be_emailed_is_a_link(
    mail_app: FastAPI, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    admin = await signed_in(mail_app, ADMIN_EMAIL, ADMIN_PASSWORD)

    created = await admin.post("/api/invites", json={"send_email": True})

    assert created.status_code == 201
    assert created.json()["emailed"] is False and created.json()["url"]
    assert await jobs(api_factory) == []
    await admin.aclose()


# --- Admin email status and test message ----------------------------------------------


async def test_the_admin_sees_the_configuration_but_never_the_password_and_can_send_a_test(
    mail_app: FastAPI, api_factory: SessionFactory, mail_settings: Settings, outbox: Outbox
) -> None:
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    admin = await signed_in(mail_app, ADMIN_EMAIL, ADMIN_PASSWORD)
    member = await signed_in(mail_app, USER_EMAIL, USER_PASSWORD)

    shown = await admin.get("/api/admin/email")
    assert shown.json() == {
        "configured": True,
        "host": "smtp.arc.test",
        "port": 587,
        "tls": "starttls",
        "from": "Arc <arc@arc.test>",
    }
    assert "relay-secret" not in shown.text
    assert (await member.get("/api/admin/email")).status_code == 403
    assert (await member.post("/api/admin/email/test")).status_code == 403

    queued = await admin.post("/api/admin/email/test")
    assert queued.status_code == 202
    await run_due(api_factory, mail_settings)
    assert [(m["To"], m["Subject"]) for m in outbox.messages] == [(ADMIN_EMAIL, "Arc test message")]
    await admin.aclose()
    await member.aclose()


# --- The origin check -----------------------------------------------------------------


async def test_every_new_write_needs_an_allowed_origin(
    mail_app: FastAPI, api_factory: SessionFactory
) -> None:
    """None of the new routes is exempt (architecture §7: "Origin required"),
    the public ones included — the check runs before anything else."""
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    admin = await signed_in(mail_app, ADMIN_EMAIL, ADMIN_PASSWORD)
    cookie = admin.cookies.get("arc_session")
    assert cookie
    uid = await user_id(api_factory, ADMIN_EMAIL)

    writes: list[tuple[str, dict[str, Any]]] = [
        ("/api/auth/password/forgot", {"email": ADMIN_EMAIL}),
        ("/api/auth/password/reset/some-token", {"password": NEW_PASSWORD}),
        ("/api/auth/password", {"current": ADMIN_PASSWORD, "new": NEW_PASSWORD}),
        (f"/api/users/{uid}/password-reset", {}),
        ("/api/admin/email/test", {}),
        ("/api/invites", {"email": "x@arc.test", "send_email": True}),
    ]
    for origin in (None, "https://evil.example"):
        async with client_from(mail_app, "10.9.9.9", origin=origin) as foreign:
            foreign.cookies.set("arc_session", cookie)
            for path, body in writes:
                response = await foreign.post(path, json=body)
                assert response.status_code == 403, (origin, path)
                assert response.json() == {"detail": DENIED}
    assert await jobs(api_factory) == []
    assert await resets(api_factory) == []
    await admin.aclose()


# --- Fix round 1 (Reviewer and Validator findings) -----------------------------------


async def test_without_email_forgot_queues_nothing_and_answers_alike_for_every_address(
    api_client: AsyncClient, api_factory: SessionFactory
) -> None:
    """S3: nothing is queued while email is not configured; within that one
    configuration the answer is still identical for every address."""
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await add_user(api_factory, "gone@arc.test", USER_PASSWORD, is_active=False)

    answers = []
    for address in (USER_EMAIL, "nobody@arc.test", "gone@arc.test"):
        response = await forgot(api_client, address)
        answers.append((response.status_code, response.content, comparable(response)))

    assert answers[0][0] == 202 and answers[0] == answers[1] == answers[2]
    assert json.loads(answers[0][1]) == {"detail": FORGOT_ACCEPTED}
    assert await jobs(api_factory) == []
    assert await resets(api_factory) == []


async def test_without_email_forgot_is_still_rate_limited(api_app: FastAPI) -> None:
    async with client_from(api_app, "10.3.3.3") as client:
        codes = [(await forgot(client, USER_EMAIL)).status_code for _ in range(4)]
    assert codes == [202, 202, 202, 429]


async def test_a_second_request_within_10_minutes_sends_nothing_and_keeps_the_link(
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
) -> None:
    """S2(a): "Forgot password?" cannot flood an inbox or keep killing the
    link somebody is about to use."""
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    first = await emailed_reset_token(mail_client, api_factory, mail_settings, outbox, USER_EMAIL)

    assert (await forgot(mail_client, USER_EMAIL)).status_code == 202
    ran = await run_due(api_factory, mail_settings)

    assert [status for _, status in ran] == [JobStatus.DONE]
    assert len(outbox.messages) == 1, "no second email"
    assert len(await resets(api_factory)) == 1, "no second row"
    assert (await mail_client.get(f"/api/auth/password/reset/{first}")).status_code == 200


async def test_a_self_service_request_never_kills_a_link_an_admin_made(
    mail_app: FastAPI,
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
) -> None:
    """S2(b): copied and admin-emailed links both survive a stranger's request."""
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id
    admin = await signed_in(mail_app, ADMIN_EMAIL, ADMIN_PASSWORD)

    copied = (await admin.post(f"/api/users/{uid}/password-reset", json={})).json()["url"]
    copied_token = copied.rsplit("/", 1)[1]
    assert (await forgot(mail_client, USER_EMAIL)).status_code == 202
    await run_due(api_factory, mail_settings)
    assert (await mail_client.get(f"/api/auth/password/reset/{copied_token}")).status_code == 200

    # An admin's new link (emailed) kills every earlier one, self-service included.
    self_service = outbox.tokens()[-1]
    emailed = await admin.post(f"/api/users/{uid}/password-reset", json={"deliver": "email"})
    assert emailed.status_code == 202
    await run_due(api_factory, mail_settings)
    admin_token = outbox.tokens()[-1]
    for dead in (copied_token, self_service):
        assert (await mail_client.get(f"/api/auth/password/reset/{dead}")).status_code == 404

    # And a later self-service request (past the quiet period) leaves it alive.
    await age_sent(api_factory, minutes=11)
    assert (await forgot(mail_client, USER_EMAIL)).status_code == 202
    await run_due(api_factory, mail_settings)
    newest = outbox.tokens()[-1]
    assert newest != admin_token
    for live in (admin_token, newest):
        assert (await mail_client.get(f"/api/auth/password/reset/{live}")).status_code == 200

    # Using one kills all the others.
    used = await mail_client.post(
        f"/api/auth/password/reset/{newest}", json={"password": NEW_PASSWORD}
    )
    assert used.status_code == 200
    assert (await mail_client.get(f"/api/auth/password/reset/{admin_token}")).status_code == 404
    await admin.aclose()


@pytest.mark.parametrize("outcome", ["found", "not_found", "deactivated", "recently_emailed"])
async def test_no_job_row_keeps_the_address_after_the_run(
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
    outcome: str,
) -> None:
    """S4: the address leaves the payload as soon as the job has resolved it."""
    address = "asked-about@arc.test"
    if outcome in ("found", "recently_emailed"):
        await add_user(api_factory, address, USER_PASSWORD)
    if outcome == "deactivated":
        await add_user(api_factory, address, USER_PASSWORD, is_active=False)
    if outcome == "recently_emailed":
        await emailed_reset_token(mail_client, api_factory, mail_settings, outbox, address)

    assert (await forgot(mail_client, address)).status_code == 202
    queued = await jobs(api_factory)
    assert queued[-1].payload["email"] == address, "the address is there until the job runs"
    await run_due(api_factory, mail_settings)

    rows = await jobs(api_factory)
    dumped = json.dumps([[j.payload, j.last_error, j.log_tail] for j in rows])
    assert address not in dumped
    assert names.address_key(address) not in dumped
    assert all("email" not in j.payload for j in rows)


async def test_a_pending_request_is_deduplicated_and_a_failed_send_retries_without_the_address(
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
) -> None:
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    for _ in range(2):
        assert (await forgot(mail_client, USER_EMAIL)).status_code == 202
    assert len(await jobs(api_factory)) == 1, "deduplicated while pending"

    outbox.refuse = 1
    await run_due(api_factory, mail_settings)
    (retrying,) = await jobs(api_factory)
    assert retrying.status is JobStatus.PENDING
    assert "email" not in retrying.payload and retrying.payload["reset_id"]
    # Still deduplicated while the retry waits (by the hash, not the address).
    assert (await forgot(mail_client, USER_EMAIL)).status_code == 202
    assert len(await jobs(api_factory)) == 1

    await make_due(api_factory)
    await run_due(api_factory, mail_settings)
    (done,) = await jobs(api_factory)
    assert done.status is JobStatus.DONE and set(done.payload) == {"reset_id", "ttl_minutes"}
    assert len(outbox.messages) == 2


async def test_a_retry_61_minutes_later_still_sends_a_link_with_its_full_lifetime(
    mail_client: AsyncClient,
    api_factory: SessionFactory,
    mail_settings: Settings,
    outbox: Outbox,
) -> None:
    """V5: the lifetime restarts when the token is minted."""
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    await forgot(mail_client, USER_EMAIL)
    outbox.refuse = 1
    await run_due(api_factory, mail_settings)
    async with api_factory() as session:
        await session.execute(
            update(PasswordReset).values(
                created_at=PasswordReset.created_at - timedelta(minutes=61),
                expires_at=PasswordReset.expires_at - timedelta(minutes=61),
            )
        )
        await session.commit()

    await make_due(api_factory)
    await run_due(api_factory, mail_settings)

    token = outbox.tokens()[-1]
    shown = await mail_client.get(f"/api/auth/password/reset/{token}")
    assert shown.status_code == 200
    left = datetime.fromisoformat(shown.json()["expires_at"]) - datetime.now(UTC)
    assert timedelta(minutes=59) < left <= timedelta(minutes=60)
    assert "expires in 1 hour" in outbox.bodies()[-1]


async def test_an_admins_emailed_link_retried_later_gets_the_lifetime_the_admin_chose(
    mail_app: FastAPI, api_factory: SessionFactory, mail_settings: Settings, outbox: Outbox
) -> None:
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id
    admin = await signed_in(mail_app, ADMIN_EMAIL, ADMIN_PASSWORD)
    await admin.post(
        f"/api/users/{uid}/password-reset", json={"deliver": "email", "expires_in_hours": 2}
    )
    outbox.refuse = 1
    await run_due(api_factory, mail_settings)
    async with api_factory() as session:
        await session.execute(
            update(PasswordReset).values(expires_at=datetime.now(UTC) - timedelta(minutes=1))
        )
        await session.commit()

    await make_due(api_factory)
    await run_due(api_factory, mail_settings)

    shown = await admin.get(f"/api/auth/password/reset/{outbox.tokens()[-1]}")
    left = datetime.fromisoformat(shown.json()["expires_at"]) - datetime.now(UTC)
    assert timedelta(minutes=119) < left <= timedelta(hours=2)
    assert "expires in 2 hours" in outbox.bodies()[-1]
    await admin.aclose()


async def test_a_superseded_unsent_link_is_never_sent_on_retry(
    mail_app: FastAPI, api_factory: SessionFactory, mail_settings: Settings, outbox: Outbox
) -> None:
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id
    admin = await signed_in(mail_app, ADMIN_EMAIL, ADMIN_PASSWORD)
    await admin.post(f"/api/users/{uid}/password-reset", json={"deliver": "email"})
    outbox.refuse = 1
    await run_due(api_factory, mail_settings)
    await admin.post(f"/api/users/{uid}/password-reset", json={"deliver": "link"})

    await make_due(api_factory)
    await run_due(api_factory, mail_settings)

    assert len(outbox.messages) == 1, "only the refused attempt; the retry sent nothing"
    await admin.aclose()


async def test_deactivating_an_account_kills_its_links_and_reactivating_does_not_revive_them(
    admin_client: AsyncClient, api_factory: SessionFactory
) -> None:
    """N5."""
    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id
    url = (await admin_client.post(f"/api/users/{uid}/password-reset", json={})).json()["url"]
    token = url.rsplit("/", 1)[1]

    await admin_client.patch(f"/api/users/{uid}", json={"is_active": False})
    await admin_client.patch(f"/api/users/{uid}", json={"is_active": True})

    assert (await admin_client.get(f"/api/auth/password/reset/{token}")).status_code == 404
    (row,) = await resets(api_factory)
    assert row.revoked_at is not None


async def test_a_session_signed_in_between_opening_the_link_and_using_it_is_ended(
    mail_app: FastAPI, admin_client: AsyncClient, api_factory: SessionFactory
) -> None:
    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id
    url = (await admin_client.post(f"/api/users/{uid}/password-reset", json={})).json()["url"]
    token = url.rsplit("/", 1)[1]
    async with api_transport(mail_app) as page:
        assert (await page.get(f"/api/auth/password/reset/{token}")).status_code == 200
        meanwhile = await signed_in(mail_app, USER_EMAIL, USER_PASSWORD)
        used = await page.post(f"/api/auth/password/reset/{token}", json={"password": NEW_PASSWORD})
        assert used.status_code == 200
    assert (await meanwhile.get("/api/auth/me")).status_code == 401
    await meanwhile.aclose()


async def test_token_failures_carry_no_part_of_the_token(api_factory: SessionFactory) -> None:
    """N6: nothing of a token reaches an exception, and so no traceback or log."""
    from datetime import timedelta as td

    from arc.services.auth import InviteNotFound, accept
    from arc.services.auth.reset import ResetNotFound, reset_password

    token = "guessed-token-abcdefgh"
    async with api_factory() as session:
        with pytest.raises(ResetNotFound) as reset_error:
            await reset_password(session, token, password=NEW_PASSWORD, session_ttl=td(days=1))
        await session.rollback()
        with pytest.raises(InviteNotFound) as invite_error:
            await accept(
                session, token, password=NEW_PASSWORD, email="x@arc.test", session_ttl=td(days=1)
            )
        await session.rollback()
    for error in (reset_error.value, invite_error.value):
        assert error.args == () and token[:8] not in repr(error)


# --- Invites by email: fix round ------------------------------------------------------


async def test_a_blank_address_with_send_email_is_an_open_copyable_link(
    mail_app: FastAPI, api_factory: SessionFactory
) -> None:
    """V6: normalised first; blank or all-space is no address at all."""
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    admin = await signed_in(mail_app, ADMIN_EMAIL, ADMIN_PASSWORD)
    for blank in ("", "   ", "\t"):
        created = await admin.post("/api/invites", json={"email": blank, "send_email": True})
        assert created.status_code == 201, blank
        body = created.json()
        assert body["emailed"] is False and body["url"] and body["email"] is None
    assert await jobs(api_factory) == []
    await admin.aclose()


@pytest.mark.parametrize(
    "address", ["no-at-sign", "two@@arc.test", "a b@arc.test", "x@nodot", "Name <x@arc.test>"]
)
async def test_an_invite_to_an_address_that_cannot_be_emailed_is_422(
    mail_app: FastAPI, api_factory: SessionFactory, address: str
) -> None:
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    admin = await signed_in(mail_app, ADMIN_EMAIL, ADMIN_PASSWORD)
    refused = await admin.post("/api/invites", json={"email": address, "send_email": True})
    assert refused.status_code == 422
    assert await jobs(api_factory) == []
    async with api_factory() as session:
        assert (await session.scalars(select(Invite))).all() == []
    await admin.aclose()


async def test_an_emailed_invite_that_failed_for_good_reads_as_not_sent(
    mail_app: FastAPI, api_factory: SessionFactory, mail_settings: Settings, outbox: Outbox
) -> None:
    """N10: ``emailed`` true with ``sent_at`` null is what the admin sees."""
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    admin = await signed_in(mail_app, ADMIN_EMAIL, ADMIN_PASSWORD)
    await admin.post("/api/invites", json={"email": "friend@arc.test", "send_email": True})
    await admin.post("/api/invites", json={"email": "shown@arc.test"})
    outbox.refuse = names.EMAIL_MAX_ATTEMPTS

    for _ in range(names.EMAIL_MAX_ATTEMPTS):
        await make_due(api_factory)
        await run_due(api_factory, mail_settings)

    (job,) = await jobs(api_factory)
    assert job.status is JobStatus.FAILED
    listing = {row["email"]: row for row in (await admin.get("/api/invites")).json()}
    assert listing["friend@arc.test"]["emailed"] is True
    assert listing["friend@arc.test"]["sent_at"] is None
    assert listing["shown@arc.test"]["emailed"] is False
    await admin.aclose()


async def test_the_placeholder_and_a_guessed_unsent_value_cannot_accept_an_invite(
    mail_app: FastAPI, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    admin = await signed_in(mail_app, ADMIN_EMAIL, ADMIN_PASSWORD)
    created = await admin.post("/api/invites", json={"email": "f@arc.test", "send_email": True})
    async with api_factory() as session:
        invite = await session.get(Invite, created.json()["id"])
        assert invite is not None
        placeholder = invite.token_hash
    for guess in (placeholder, PLACEHOLDER_PREFIX + "0" * 56, PLACEHOLDER_PREFIX):
        accepted = await admin.post(f"/api/invites/{guess}/accept", json={"password": NEW_PASSWORD})
        assert accepted.status_code == 404, guess
    await admin.aclose()


# --- Odd input and access -------------------------------------------------------------


@pytest.mark.parametrize(
    "value",
    [
        "MEMBER@ARC.TEST",
        "  member@arc.test  ",
        "x" * 309 + "@arc.test.ab",  # 321 characters
        "mémbér@ärc.test",
        "member@arc.test\r\nBcc: x@evil.test",
        "",
        "member@arc.test\x00",
        "\x00",
        12345,
        None,
        ["member@arc.test"],
        {"email": "member@arc.test"},
    ],
)
async def test_forgot_with_odd_input_never_fails_and_answers_alike_with_or_without_an_account(
    mail_app: FastAPI, api_factory: SessionFactory, value: Any
) -> None:
    async def ask(ip: str) -> tuple[int, Any]:
        async with client_from(mail_app, ip) as client:
            response = await forgot(client, value)
        return response.status_code, response.json()

    without = await ask("10.4.4.1")
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    if isinstance(value, str) and value.strip() and "\x00" not in value:
        await add_user(api_factory, f"odd-{abs(hash(value))}@arc.test", USER_PASSWORD)
    with_account = await ask("10.4.4.2")

    assert without[0] < 500 and with_account[0] < 500
    assert without[0] == with_account[0]
    assert without[0] in (202, 422)
    if without[0] == 202:
        assert without[1] == with_account[1] == {"detail": FORGOT_ACCEPTED}
    assert all("\x00" not in json.dumps(j.payload) for j in await jobs(api_factory))


async def test_every_new_signed_in_or_admin_route_refuses_strangers_and_non_admins(
    api_app: FastAPI, api_factory: SessionFactory
) -> None:
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    admin_id = await user_id(api_factory, ADMIN_EMAIL)
    member = await signed_in(api_app, USER_EMAIL, USER_PASSWORD)
    stranger = api_transport(api_app)

    admin_routes = [
        ("GET", "/api/admin/email", None),
        ("POST", "/api/admin/email/test", {}),
        ("POST", f"/api/users/{admin_id}/password-reset", {}),
        ("POST", f"/api/users/{admin_id}/password-reset", {"deliver": "email"}),
    ]
    for method, path, body in admin_routes:
        assert (await stranger.request(method, path, json=body)).status_code == 401, path
        assert (await member.request(method, path, json=body)).status_code == 403, path
    change = {"current": USER_PASSWORD, "new": NEW_PASSWORD}
    assert (await stranger.post("/api/auth/password", json=change)).status_code == 401
    assert await resets(api_factory) == [] and await jobs(api_factory) == []
    await member.aclose()
    await stranger.aclose()


# --- Fix round 2 ---------------------------------------------------------------------


async def test_two_forgot_jobs_for_one_address_running_at_once_send_one_email(
    api_factory: SessionFactory, mail_settings: Settings, outbox: Outbox
) -> None:
    """SF2: the account row is locked before the quiet-period check, so check,
    revoke and insert of one job finish before the other looks."""
    from arc.services.jobs import enqueue

    await add_user(api_factory, USER_EMAIL, USER_PASSWORD)
    async with api_factory() as session:
        for _ in range(2):  # no dedupe: two workers, or a retry beside a request
            await enqueue(session, names.PASSWORD_RESET_EMAIL, {"email": USER_EMAIL})
        await session.commit()
    claimed = []
    for _ in range(2):
        async with api_factory() as session:
            job = await claim_one(session, WORKER)
        assert job is not None
        claimed.append(job)

    outcomes = await asyncio.gather(*(run_job(j, api_factory, mail_settings) for j in claimed))

    assert outcomes == [JobStatus.DONE, JobStatus.DONE]
    assert len(outbox.messages) == 1
    live = [r for r in await resets(api_factory) if r.revoked_at is None and r.used_at is None]
    assert len(live) == 1 and live[0].created_by is None
    assert live[0].token_hash == hash_token(outbox.tokens()[0])


async def test_a_job_without_ttl_minutes_gives_the_link_the_settings_lifetime(
    api_factory: SessionFactory, mail_settings: Settings, outbox: Outbox
) -> None:
    """N3: no other fallback; a row whose job names no lifetime gets
    ``PASSWORD_RESET_TTL_MINUTES``."""
    from arc.services.auth.reset import create_email_reset
    from arc.services.jobs import enqueue

    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id
    admin_id = await user_id(api_factory, ADMIN_EMAIL)
    async with api_factory() as session:
        reset = await create_email_reset(
            session, uid, lifetime=timedelta(hours=48), created_by=admin_id
        )
        await enqueue(session, names.PASSWORD_RESET_EMAIL, {"reset_id": reset.id})
        await session.commit()

    await run_due(api_factory, mail_settings)

    (row,) = await resets(api_factory)
    left = row.expires_at - datetime.now(UTC)
    assert timedelta(minutes=59) < left <= timedelta(minutes=60)
    assert "expires in 1 hour" in outbox.bodies()[0]


async def test_a_link_still_on_its_way_counts_as_recently_emailed(
    api_factory: SessionFactory,
) -> None:
    """SF2: an unsent self-service row made in the quiet period belongs to a
    job that is minting or sending it (or will retry it); a second request
    then must not supersede it and send beside it. One made before the quiet
    period, or already revoked, does not count."""
    from arc.services.auth.reset import create_email_reset, recently_emailed

    uid = (await add_user(api_factory, USER_EMAIL, USER_PASSWORD)).id
    async with api_factory() as session:
        reset = await create_email_reset(session, uid, lifetime=timedelta(hours=1), created_by=None)
        await session.commit()
        assert await recently_emailed(session, uid)

        reset.created_at = datetime.now(UTC) - timedelta(minutes=11)
        await session.commit()
        assert not await recently_emailed(session, uid)

        reset.created_at = datetime.now(UTC)
        reset.revoked_at = datetime.now(UTC)
        await session.commit()
        assert not await recently_emailed(session, uid)
