"""Is account email configured, and what may an admin see of it (FR-E1)?"""

from __future__ import annotations

from dataclasses import dataclass

from arc.config import Settings


def email_configured(settings: Settings) -> bool:
    """True when ``SMTP_HOST`` and ``SMTP_FROM`` are both set.

    Everything else is optional (a relay may need no login) or has a default.
    Unset, every email feature is off and says so: the forgot-password form is
    not offered, the admin's "Email it" is disabled, invites are links.
    """
    return bool(settings.smtp_host and settings.smtp_from)


@dataclass(frozen=True, slots=True)
class EmailStatus:
    """What ``GET /api/admin/email`` shows. Never the password, by construction."""

    configured: bool
    host: str | None
    port: int
    tls: str
    sender: str | None


def email_status(settings: Settings) -> EmailStatus:
    return EmailStatus(
        configured=email_configured(settings),
        host=settings.smtp_host,
        port=settings.smtp_port,
        tls=settings.smtp_tls,
        sender=settings.smtp_from,
    )


__all__ = ["EmailStatus", "email_configured", "email_status"]
