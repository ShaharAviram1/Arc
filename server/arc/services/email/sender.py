"""Send one plain-text message over SMTP (M22, spec FR-E1; plan decision 9).

Python's own :mod:`smtplib`, called through :func:`asyncio.to_thread`: a
handful of account emails a month needs no async mail library. The connection
is opened per message and closed with it (``with`` sends ``QUIT``).

Three TLS modes (``SMTP_TLS``):

* ``starttls`` — ``SMTP(host, port)``, ``EHLO``, ``STARTTLS`` with
  :func:`ssl.create_default_context` (certificate and host name verified),
  ``EHLO`` again; the usual relay on port 587;
* ``tls`` — implicit TLS, ``SMTP_SSL(host, port, context=…)``; port 465;
* ``none`` — plain ``SMTP``; only for a relay on the same host (a startup
  warning in production, :mod:`arc.core.config_check`).

Header injection is refused before anything is built: an address or subject
carrying a CR or LF raises :class:`EmailHeaderError`, so a line break in a
value can never start a header of its own. :class:`email.message.EmailMessage`
would refuse it too; the explicit check makes the guarantee this module's.

No credential reaches an exception message or a log line: failures are
re-raised as :class:`EmailSendError` naming the host, port and the error's
class and text, never the user or password.
"""

from __future__ import annotations

import asyncio
import smtplib
import ssl
from email.message import EmailMessage
from email.utils import formatdate, make_msgid, parseaddr

from arc.config import Settings
from arc.services.email.config import email_configured

#: The longest subject Arc writes is under 60 characters; this is a bound.
MAX_SUBJECT_LENGTH = 200
MAX_ADDRESS_LENGTH = 320


class EmailError(Exception):
    """Base for the ways sending can fail."""


class EmailNotConfigured(EmailError):
    """``SMTP_HOST`` or ``SMTP_FROM`` is unset."""


class EmailHeaderError(EmailError, ValueError):
    """An address or subject that could inject a header, or is not an address."""


class EmailSendError(EmailError):
    """The SMTP server could not be reached, or refused the message."""


def _clean_header(value: str, what: str, limit: int) -> str:
    if "\r" in value or "\n" in value:
        raise EmailHeaderError(f"{what} contains a line break")
    if len(value) > limit:
        raise EmailHeaderError(f"{what} is too long")
    return value


def is_plain_address(value: str) -> bool:
    """One bare ``local@domain`` address: no display name, spaces, controls or commas."""
    if not value or len(value) > MAX_ADDRESS_LENGTH:
        return False
    if any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in value):
        return False
    if any(char in value for char in ',;<>()[]"\\'):
        return False
    local, at, domain = value.rpartition("@")
    return bool(at and local and domain and "@" not in local and "." in domain.strip("."))


def _clean_address(value: str, what: str) -> str:
    """A single bare address, with no line breaks, or :class:`EmailHeaderError`."""
    _clean_header(value, what, MAX_ADDRESS_LENGTH)
    _, address = parseaddr(value)
    if not address or "@" not in address or "," in value:
        raise EmailHeaderError(f"{what} is not a single email address")
    return value


def build_message(settings: Settings, to: str, subject: str, body: str) -> EmailMessage:
    """The message, headers checked. Pure: no network."""
    sender = settings.smtp_from
    if not sender or not email_configured(settings):
        raise EmailNotConfigured("email is not configured (SMTP_HOST and SMTP_FROM)")
    sender = _clean_address(sender, "SMTP_FROM")
    to = _clean_address(to, "recipient")
    subject = _clean_header(subject, "subject", MAX_SUBJECT_LENGTH)

    _, sender_address = parseaddr(sender)
    message = EmailMessage()
    message["From"] = sender
    message["To"] = to
    message["Subject"] = subject
    message["Date"] = formatdate(usegmt=True)
    message["Message-ID"] = make_msgid(domain=sender_address.rpartition("@")[2] or None)
    message["Auto-Submitted"] = "auto-generated"
    message.set_content(body)
    return message


def _deliver(settings: Settings, message: EmailMessage) -> None:
    """Blocking: connect, secure, log in, send, quit. Runs in a thread."""
    host = settings.smtp_host or ""
    port = settings.smtp_port
    timeout = settings.smtp_timeout_seconds
    password = settings.smtp_password.get_secret_value() if settings.smtp_password else ""

    client: smtplib.SMTP
    if settings.smtp_tls == "tls":
        client = smtplib.SMTP_SSL(host, port, timeout=timeout, context=ssl.create_default_context())
    else:
        client = smtplib.SMTP(host, port, timeout=timeout)
    with client:
        if settings.smtp_tls == "starttls":
            client.ehlo()
            client.starttls(context=ssl.create_default_context())
            client.ehlo()
        if settings.smtp_user:
            client.login(settings.smtp_user, password)
        client.send_message(message)


async def send(settings: Settings, to: str, subject: str, body: str) -> None:
    """Send one plain-text message. Raises an :class:`EmailError` on any failure.

    Header problems and a missing configuration are raised before any
    connection is opened.
    """
    message = build_message(settings, to, subject, body)
    try:
        await asyncio.to_thread(_deliver, settings, message)
    except (smtplib.SMTPException, OSError) as exc:
        # The text of an SMTP error is the server's reply; it does not carry
        # our password. The host and port are what an admin needs to act.
        raise EmailSendError(
            f"sending through {settings.smtp_host}:{settings.smtp_port} failed: "
            f"{type(exc).__name__}: {exc}"
        ) from None


__all__ = [
    "EmailError",
    "EmailHeaderError",
    "EmailNotConfigured",
    "EmailSendError",
    "build_message",
    "is_plain_address",
    "send",
]
