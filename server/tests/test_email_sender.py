"""Account email without a database (M22 T5, spec FR-E1; architecture.md §7, §8).

The SMTP sender's three TLS modes and its header-injection guard, the
configuration check, the email job types' control policy, and the token
redaction in Arc's logs, the job log tail and Caddy's access log. No SMTP
connection is ever opened: ``smtplib.SMTP`` and ``SMTP_SSL`` are replaced by a
recorder for every test in this file.
"""

from __future__ import annotations

import logging
import re
import smtplib
import ssl
from collections.abc import Iterator
from email.message import EmailMessage
from pathlib import Path
from typing import Any

import pytest
from pydantic import SecretStr

from arc.config import Settings
from arc.core import config_check
from arc.core.logging import RedactSecretUrls
from arc.services.email import names, templates
from arc.services.email.config import email_configured, email_status
from arc.services.email.sender import (
    EmailHeaderError,
    EmailNotConfigured,
    EmailSendError,
    build_message,
    send,
)
from arc.services.jobs import logtail
from arc.services.jobs.policy import INTERRUPT, POLICIES

REPO = Path(__file__).resolve().parents[2]
TOKEN = "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWprbG1u"


class FakeSMTP:
    """Records what Arc asks of an SMTP connection. Never touches a network."""

    calls: list[tuple[str, Any]]

    def __init__(self, log: list[tuple[str, Any]], kind: str, *args: Any, **kwargs: Any) -> None:
        self.calls = log
        self.calls.append((kind, {"args": args, **kwargs}))

    def __enter__(self) -> FakeSMTP:
        return self

    def __exit__(self, *exc: object) -> None:
        self.calls.append(("quit", None))

    def ehlo(self) -> None:
        self.calls.append(("ehlo", None))

    def starttls(self, *, context: ssl.SSLContext | None = None) -> None:
        self.calls.append(("starttls", context))

    def login(self, user: str, password: str) -> None:
        self.calls.append(("login", (user, password)))

    def send_message(self, message: EmailMessage) -> None:
        self.calls.append(("send_message", message))


@pytest.fixture
def calls(monkeypatch: pytest.MonkeyPatch) -> Iterator[list[tuple[str, Any]]]:
    log: list[tuple[str, Any]] = []
    monkeypatch.setattr(smtplib, "SMTP", lambda *a, **k: FakeSMTP(log, "SMTP", *a, **k))
    monkeypatch.setattr(smtplib, "SMTP_SSL", lambda *a, **k: FakeSMTP(log, "SMTP_SSL", *a, **k))
    yield log


def mail(**overrides: Any) -> Settings:
    values: dict[str, Any] = {
        "env": "test",
        "smtp_host": "smtp.arc.test",
        "smtp_port": 587,
        "smtp_user": "relay-user",
        "smtp_password": SecretStr("relay-secret"),
        "smtp_from": "Arc <arc@arc.test>",
        "smtp_timeout_seconds": 7.5,
    }
    values.update(overrides)
    return Settings(_env_file=None, **values)  # type: ignore[call-arg]


def names_of(log: list[tuple[str, Any]]) -> list[str]:
    return [name for name, _ in log]


# --- TLS modes ------------------------------------------------------------------------


async def test_starttls_upgrades_a_plain_connection_with_a_verifying_context(
    calls: list[tuple[str, Any]],
) -> None:
    await send(mail(smtp_tls="starttls"), "user@arc.test", "Subject", "Body")

    assert names_of(calls) == ["SMTP", "ehlo", "starttls", "ehlo", "login", "send_message", "quit"]
    opened = calls[0][1]
    assert opened["args"] == ("smtp.arc.test", 587) and opened["timeout"] == 7.5
    context = calls[2][1]
    assert isinstance(context, ssl.SSLContext)
    assert context.verify_mode is ssl.CERT_REQUIRED and context.check_hostname
    assert calls[4][1] == ("relay-user", "relay-secret")


async def test_implicit_tls_uses_smtp_ssl_and_never_starttls(calls: list[tuple[str, Any]]) -> None:
    await send(mail(smtp_tls="tls", smtp_port=465), "user@arc.test", "Subject", "Body")

    assert names_of(calls) == ["SMTP_SSL", "login", "send_message", "quit"]
    opened = calls[0][1]
    assert opened["args"] == ("smtp.arc.test", 465)
    assert isinstance(opened["context"], ssl.SSLContext)
    assert opened["context"].verify_mode is ssl.CERT_REQUIRED


async def test_no_tls_is_plain_smtp_and_no_user_means_no_login(
    calls: list[tuple[str, Any]],
) -> None:
    await send(mail(smtp_tls="none", smtp_user=None, smtp_password=None), "u@arc.test", "S", "B")

    assert names_of(calls) == ["SMTP", "send_message", "quit"]


async def test_the_message_is_plain_text_with_the_configured_sender(
    calls: list[tuple[str, Any]],
) -> None:
    await send(mail(), "user@arc.test", "Reset your Arc password", "line one\nline two\n")

    message = next(value for name, value in calls if name == "send_message")
    assert message["From"] == "Arc <arc@arc.test>"
    assert message["To"] == "user@arc.test"
    assert message["Subject"] == "Reset your Arc password"
    assert message["Message-ID"].endswith("@arc.test>")
    assert message.get_content_type() == "text/plain"
    assert message.get_content() == "line one\nline two\n"


async def test_a_refused_send_names_the_server_and_never_the_password(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class Refusing(FakeSMTP):
        def send_message(self, message: EmailMessage) -> None:
            raise smtplib.SMTPDataError(554, b"relay denied")

    log: list[tuple[str, Any]] = []
    monkeypatch.setattr(smtplib, "SMTP", lambda *a, **k: Refusing(log, "SMTP", *a, **k))

    with pytest.raises(EmailSendError) as raised:
        await send(mail(), "user@arc.test", "S", "B")

    assert "smtp.arc.test:587" in str(raised.value)
    assert "relay-secret" not in str(raised.value)
    assert raised.value.__cause__ is None


# --- Header injection -----------------------------------------------------------------


@pytest.mark.parametrize(
    ("to", "subject"),
    [
        ("victim@arc.test\r\nBcc: everyone@evil.test", "Subject"),
        ("victim@arc.test\nBcc: everyone@evil.test", "Subject"),
        ("victim@arc.test", "Subject\r\nBcc: everyone@evil.test"),
        ("victim@arc.test", "Subject\nX-Injected: 1"),
        ("one@arc.test, two@arc.test", "Subject"),
        ("not an address", "Subject"),
    ],
)
async def test_a_line_break_or_a_second_address_is_refused_before_any_connection(
    calls: list[tuple[str, Any]], to: str, subject: str
) -> None:
    with pytest.raises(EmailHeaderError):
        await send(mail(), to, subject, "Body")
    assert calls == [], "no connection is opened for a refused header"


def test_a_sender_with_a_line_break_is_refused() -> None:
    with pytest.raises(EmailHeaderError):
        build_message(mail(smtp_from="arc@arc.test\r\nBcc: x@evil.test"), "u@arc.test", "S", "B")


# --- Not configured -------------------------------------------------------------------


async def test_not_configured_means_no_host_or_no_sender(calls: list[tuple[str, Any]]) -> None:
    assert email_configured(mail())
    assert not email_configured(mail(smtp_host=None))
    assert not email_configured(mail(smtp_from=None))
    assert not email_configured(Settings(_env_file=None))  # type: ignore[call-arg]

    with pytest.raises(EmailNotConfigured):
        await send(mail(smtp_host=None), "u@arc.test", "S", "B")
    assert calls == []


def test_blank_variables_read_as_unset_and_defaults() -> None:
    blank = Settings(  # type: ignore[call-arg]
        _env_file=None, smtp_host=" ", smtp_from="", smtp_port="", smtp_tls="", smtp_user=""
    )
    assert (blank.smtp_host, blank.smtp_from, blank.smtp_user) == (None, None, None)
    assert (blank.smtp_port, blank.smtp_tls, blank.smtp_timeout_seconds) == (587, "starttls", 20)
    assert blank.password_reset_ttl_minutes == 60
    assert (blank.reset_rate_limit_per_ip, blank.reset_rate_limit_per_email) == (5, 3)


def test_the_status_an_admin_sees_has_no_password() -> None:
    status = email_status(mail())
    assert (status.configured, status.host, status.port, status.tls, status.sender) == (
        True,
        "smtp.arc.test",
        587,
        "starttls",
        "Arc <arc@arc.test>",
    )
    assert "relay-secret" not in repr(status)


# --- The configuration check ----------------------------------------------------------


def _email_keys(settings: Settings) -> list[str]:
    return [warning.key for warning in config_check.email_warnings(settings)]


def test_a_half_done_email_configuration_is_a_startup_warning() -> None:
    assert _email_keys(mail()) == []
    assert _email_keys(Settings(_env_file=None)) == []  # type: ignore[call-arg]
    assert _email_keys(mail(smtp_from=None)) == ["SMTP_FROM"]
    assert _email_keys(mail(smtp_host=None)) == ["SMTP_HOST"]
    assert _email_keys(mail(smtp_password=None)) == ["SMTP_PASSWORD"]
    assert _email_keys(mail(smtp_tls="none")) == ["SMTP_TLS"]

    prod = mail(env="prod", smtp_tls="none", smtp_password=None)
    found = {w.key: w for w in config_check.warnings(prod)}
    assert {"SMTP_TLS", "SMTP_PASSWORD"} <= set(found)
    assert all(found[key].level == "warning" for key in ("SMTP_TLS", "SMTP_PASSWORD"))
    assert config_check.warnings(mail(smtp_tls="none")) == [], "only production is checked"


# --- Templates ------------------------------------------------------------------------


def test_templates_are_plain_text_with_constant_subjects() -> None:
    from datetime import UTC, datetime

    at = datetime(2026, 12, 25, 9, 30, tzinfo=UTC)
    subject, body = templates.password_reset("https://arc.test/reset-password/T", at, 60)
    assert subject == "Reset your Arc password"
    assert "https://arc.test/reset-password/T" in body and "1 hour" in body
    assert "2026-12-25 09:30 UTC" in body
    assert templates.password_reset("u", at, 1440)[1].count("24 hours") == 1
    assert templates.invite("https://arc.test/invite/T", at)[0] == "Your invitation to Arc"
    assert templates.password_changed(at)[0] == "Your Arc password was changed"
    assert templates.check_message(at)[0] == "Arc test message"
    for subject, _ in (
        templates.invite("u", at),
        templates.password_changed(at),
        templates.check_message(at),
    ):
        assert "\n" not in subject and "\r" not in subject


# --- The job control policy -----------------------------------------------------------


def test_the_email_job_types_are_interruptible_pausable_and_not_queueable_by_hand() -> None:
    """Interrupt: each job commits its minted token before it sends and mints
    again on retry, so a stop leaves at most one usable link and no half-written
    row. Pausable: an admin fixing the relay may hold them back. Never queued
    by hand: they act on rows the routes create."""
    for job_type in names.EMAIL_TYPES:
        policy = POLICIES[job_type]
        assert policy.stop == INTERRUPT, job_type
        assert policy.stop_cleanup is not None, job_type
        assert policy.pausable and policy.pause_warning, job_type
        assert not policy.manual_enqueue and policy.recurring is None, job_type
        assert policy.group == "Accounts"


# --- Tokens never reach a log ---------------------------------------------------------


@pytest.mark.parametrize(
    "path",
    [
        f"/reset-password/{TOKEN}",
        f"/api/auth/password/reset/{TOKEN}",
        f"/invite/{TOKEN}",
        f"/api/invites/{TOKEN}/accept",
    ],
)
def test_the_job_log_tail_redacts_reset_and_invite_links(path: str) -> None:
    line = logtail.redact(f"sending https://arc.test{path} now")
    assert TOKEN not in line
    assert logtail.REDACTED in line


@pytest.mark.parametrize("path", [f"/api/auth/password/reset/{TOKEN}", f"/reset-password/{TOKEN}"])
def test_the_api_access_log_redacts_the_reset_paths(path: str) -> None:
    record = logging.LogRecord(
        "uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/1.1" %d',
        ("1.2.3.4", "POST", path, 200), None,
    )  # fmt: skip
    RedactSecretUrls().filter(record)
    assert TOKEN not in record.getMessage()
    assert "REDACTED" in record.getMessage()


def _caddy_uri_filter() -> tuple[re.Pattern[str], str]:
    """The ``request>uri regexp`` line of ``deploy/Caddyfile``, as Python sees it.

    Validate the file itself with the line at its top (``caddy validate``);
    this checks only what the pattern matches.
    """
    text = (REPO / "deploy" / "Caddyfile").read_text()
    found = re.search(r'request>uri regexp "((?:[^"\\]|\\.)*)" "([^"]*)"', text)
    assert found is not None, "the Caddyfile has no request>uri redaction"
    pattern = found.group(1).replace("\\\\", "\\")
    replacement = found.group(2).replace("${1}", r"\1")
    return re.compile(pattern), replacement


@pytest.mark.parametrize(
    ("uri", "expected"),
    [
        (f"/reset-password/{TOKEN}", "/reset-password/REDACTED"),
        (f"/api/auth/password/reset/{TOKEN}", "/api/auth/password/reset/REDACTED"),
        (f"/invite/{TOKEN}", "/invite/REDACTED"),
        (f"/api/invites/{TOKEN}/accept", "/api/invites/REDACTED"),
        ("/api/mal/callback?code=abc&state=def", "/api/mal/callback?REDACTED"),
        ("/api/auth/password/forgot", "/api/auth/password/forgot"),
        ("/api/auth/password", "/api/auth/password"),
        ("/api/users/3/password-reset", "/api/users/3/password-reset"),
        # N1: the client's router matches these in any case, so must the log.
        (f"/RESET-PASSWORD/{TOKEN}", "/RESET-PASSWORD/REDACTED"),
        (f"/Invite/{TOKEN}", "/Invite/REDACTED"),
        (f"/API/Auth/Password/Reset/{TOKEN}", "/API/Auth/Password/Reset/REDACTED"),
    ],
)
def test_caddys_access_log_redacts_reset_links(uri: str, expected: str) -> None:
    pattern, replacement = _caddy_uri_filter()
    assert pattern.sub(replacement, uri) == expected


# --- Fix round 1 ---------------------------------------------------------------------


def test_caddy_drops_the_referer_from_its_access_log() -> None:
    """S1: a request made from a token page names that page in its Referer.

    Checked live while fixing (``caddy:2`` with this file): the access line for
    ``/api/auth/password/reset/<t>`` sent with ``Referer: …/reset-password/<t>``
    kept neither copy of the token.
    """
    text = (REPO / "deploy" / "Caddyfile").read_text()
    log_block = text[text.index("format filter") :]
    assert re.search(r"^\s*request>headers>Referer delete\s*$", log_block, re.M)


def test_caddy_serves_no_referrer_on_the_token_pages_and_only_there() -> None:
    """S1: the reset and invite pages send no Referer with anything they load;
    every other page keeps origin-only referrers. Two disjoint matchers, so
    neither header can overwrite the other."""
    text = (REPO / "deploy" / "Caddyfile").read_text()
    assert re.search(r"^\s*@token_pages path /invite/\* /reset-password/\*\s*$", text, re.M)
    assert re.search(r'^\s*header @token_pages Referrer-Policy "no-referrer"\s*$', text, re.M)
    assert re.search(r"^\s*@other_pages not path /invite/\* /reset-password/\*\s*$", text, re.M)
    assert re.search(
        r'^\s*header @other_pages Referrer-Policy "strict-origin-when-cross-origin"\s*$', text, re.M
    )
    site_start = text.index("{$PUBLIC_HOST} {")
    arc_site = text[site_start : text.index("\n}\n", site_start)]
    assert len(re.findall(r"Referrer-Policy", arc_site)) == 2, "no third, unscoped policy"


def test_one_redaction_pattern_serves_the_access_log_and_the_job_log_tail() -> None:
    """N7."""
    from arc.core.logging import SECRET_URL

    assert logtail._SECRET_URL is SECRET_URL
    for path in ("/reset-password/", "/invite/", "/api/auth/password/reset/", "/api/invites/"):
        assert SECRET_URL.search(f"GET {path}{TOKEN} 200")


def test_the_access_log_redacts_the_invite_page_too() -> None:
    record = logging.LogRecord(
        "uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/1.1" %d',
        ("1.2.3.4", "GET", f"/invite/{TOKEN}", 200), None,
    )  # fmt: skip
    RedactSecretUrls().filter(record)
    assert TOKEN not in record.getMessage()


def test_the_stop_confirmation_says_a_handed_over_message_may_still_arrive() -> None:
    """N12."""
    cleanup = POLICIES[names.PASSWORD_RESET_EMAIL].stop_cleanup or ""
    assert "may still arrive" in cleanup
    assert "stays valid" in cleanup


# --- Fix round 2 ---------------------------------------------------------------------


def _caddy_blocks() -> tuple[str, str]:
    """The global options block and Arc's site block of ``deploy/Caddyfile``."""
    text = (REPO / "deploy" / "Caddyfile").read_text()
    site_start = text.index("{$PUBLIC_HOST} {")
    global_start = text.index("\n{\n")
    assert global_start < site_start, "the global options block comes first"
    return text[global_start:site_start], text[site_start:]


def test_caddys_default_logger_carries_both_token_filters() -> None:
    """SF1: Caddy's error lines (a 502 while the api restarts) go to the default
    logger, with the request's URI and headers. Checked live while fixing
    (``caddy:2``, unreachable upstream): 502s on
    ``/api/auth/password/reset/<t>`` and ``/api/invites/<t>`` sent with a
    token Referer left the token nowhere in the container's log."""
    global_block, site_block = _caddy_blocks()
    assert re.search(r"^\s*log default \{", global_block, re.M)
    assert re.search(r"^\s*output stderr\s*$", global_block, re.M)
    assert re.search(r"^\s*wrap json\s*$", global_block, re.M)
    assert re.search(r"^\s*request>headers>Referer delete\s*$", global_block, re.M)
    patterns = re.findall(r'request>uri regexp ("(?:[^"\\]|\\.)*" "[^"]*")', global_block)
    in_site = re.findall(r'request>uri regexp ("(?:[^"\\]|\\.)*" "[^"]*")', site_block)
    assert len(patterns) == 1 and patterns == in_site, "one pattern, the same in both"


@pytest.mark.parametrize(
    "path", [f"/Reset-Password/{TOKEN}", f"/INVITE/{TOKEN}", f"/Api/Auth/Password/Reset/{TOKEN}"]
)
def test_arcs_own_redaction_ignores_case(path: str) -> None:
    """N1."""
    assert TOKEN not in logtail.redact(f"GET {path} 200")
    record = logging.LogRecord(
        "uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/1.1" %d',
        ("1.2.3.4", "GET", path, 200), None,
    )  # fmt: skip
    RedactSecretUrls().filter(record)
    assert TOKEN not in record.getMessage()
