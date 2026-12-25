"""Account email (M22, spec FR-E1): SMTP from env, plain text, sent from jobs.

Layout:

* ``config`` — whether email is configured, and what the admin may see of it
* ``sender`` — one message over SMTP (stdlib ``smtplib`` in a thread)
* ``templates`` — the four plain-text messages Arc ever sends
* ``names`` — the job types and their enqueue helpers, handler-free
* ``jobs`` — the handlers (registered in the worker only)

Arc sends email for exactly four things: a password reset link, an invite,
"your password was changed" and an admin's test message. Never an episode
notification (spec FR-E1, FR-W6).
"""

from __future__ import annotations

from arc.services.email.config import EmailStatus, email_configured, email_status

__all__ = ["EmailStatus", "email_configured", "email_status"]
