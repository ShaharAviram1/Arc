"""The four plain-text messages Arc sends (spec FR-E1). Pure functions.

Each returns ``(subject, body)``. Subjects are constants, so nothing a user
typed reaches a header; bodies are plain text (the orchestrator's call, plan
§1 small calls).
"""

from __future__ import annotations

from datetime import datetime

SIGNATURE = "— Arc"


def _when(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%d %H:%M UTC")


def _minutes_or_hours(minutes: int) -> str:
    if minutes % 60 == 0:
        hours = minutes // 60
        return "1 hour" if hours == 1 else f"{hours} hours"
    return f"{minutes} minutes"


def password_reset(url: str, expires_at: datetime, valid_minutes: int) -> tuple[str, str]:
    body = (
        "Someone asked to reset the password of your Arc account.\n"
        "\n"
        "To choose a new password, open this link:\n"
        "\n"
        f"{url}\n"
        "\n"
        f"It works once and expires in {_minutes_or_hours(valid_minutes)} "
        f"({_when(expires_at)}). Setting a new password signs you out everywhere else.\n"
        "\n"
        "If you did not ask for this, ignore this email: your password stays as it is.\n"
        "\n"
        f"{SIGNATURE}\n"
    )
    return "Reset your Arc password", body


def invite(url: str, expires_at: datetime) -> tuple[str, str]:
    body = (
        "You have been invited to Arc.\n"
        "\n"
        "To set up your account, open this link:\n"
        "\n"
        f"{url}\n"
        "\n"
        f"It works once and expires on {_when(expires_at)}.\n"
        "\n"
        f"{SIGNATURE}\n"
    )
    return "Your invitation to Arc", body


def password_changed(at: datetime) -> tuple[str, str]:
    body = (
        f"The password of your Arc account was changed at {_when(at)}.\n"
        "\n"
        "If that was you, there is nothing to do. If it was not, ask the admin "
        "of your Arc server for a reset link straight away.\n"
        "\n"
        f"{SIGNATURE}\n"
    )
    return "Your Arc password was changed", body


def check_message(at: datetime) -> tuple[str, str]:
    body = (
        f"This is a test message from Arc, sent at {_when(at)}.\n"
        "\n"
        "If you are reading it, account email works: password reset links and "
        "invites can be sent.\n"
        "\n"
        f"{SIGNATURE}\n"
    )
    return "Arc test message", body


__all__ = ["check_message", "invite", "password_changed", "password_reset"]
