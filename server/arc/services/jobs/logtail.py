"""The last log lines of each running job, for the admin job detail (FR-D6).

:func:`arc.services.jobs.runner.run_job` marks the job it is running in a
``contextvars`` variable; every task the handler starts inherits it. One
logging handler on the root logger (:class:`JobLogTail`, installed once per
process by :func:`install`) files every record emitted under that mark into a
50-line deque for the job, and the runner's ``_finish`` writes the deque's
text to ``jobs.log_tail`` — at most :data:`MAX_TAIL_BYTES`, keeping the end.

**What goes in.** The same records the worker's own log already carries, so
nothing here is new information about the deployment. Even so, the column is
read through an API, so each line is cleaned on the way in: extras whose name
says credential (``password``, ``token``, ``secret``, ``cookie``, ``api_key``,
``authorization``) are replaced, URL query strings carrying ``api_key``,
``token`` or ``code`` are cut, and the two credential URL shapes the access
log already redacts (an invite link, the MyAnimeList callback) are redacted
here too.
"""

from __future__ import annotations

import logging
import re
from collections import deque
from contextvars import ContextVar, Token
from datetime import UTC, datetime
from typing import Final

#: Lines kept per job, and the cap on what is stored.
MAX_TAIL_LINES: Final[int] = 50
MAX_TAIL_BYTES: Final[int] = 4096
#: One line's cap, so one huge record cannot push every other line out of
#: the 4 KB.
MAX_LINE_CHARS: Final[int] = 400

REDACTED: Final[str] = "[redacted]"

#: The job the current task is running, if any.
current_job_id: ContextVar[int | None] = ContextVar("arc_job_id", default=None)

#: Attribute names a ``LogRecord`` always has: everything else is an extra.
_RESERVED: Final[frozenset[str]] = frozenset(
    logging.LogRecord("", 0, "", 0, "", None, None).__dict__
) | {"message", "asctime", "taskName", "color_message"}

_SECRET_KEY = re.compile(r"pass|token|secret|cookie|api_?key|authori[sz]ation|credential", re.I)
_SECRET_QUERY = re.compile(r"((?:api_key|access_token|refresh_token|token|code|state)=)[^&\s\"']+")
_SECRET_URL = re.compile(r"(/api/invites/|/api/mal/callback\?)[^\s\"']+")
_BEARER = re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]+", re.I)


def redact(text: str) -> str:
    """``text`` with credential-shaped substrings replaced."""
    text = _SECRET_URL.sub(rf"\1{REDACTED}", text)
    text = _SECRET_QUERY.sub(rf"\1{REDACTED}", text)
    return _BEARER.sub(rf"\1{REDACTED}", text)


def format_record(record: logging.LogRecord) -> str:
    """One line: time, level, logger, message, extras — redacted and capped."""
    when = datetime.fromtimestamp(record.created, UTC).strftime("%H:%M:%S")
    try:
        message = record.getMessage()
    except Exception:  # pragma: no cover - a bad format string
        message = str(record.msg)
    parts = [f"{when} {record.levelname} {record.name}: {message}"]
    for key, value in record.__dict__.items():
        if key in _RESERVED:
            continue
        parts.append(f"{key}={REDACTED}" if _SECRET_KEY.search(key) else f"{key}={value!r}")
    if record.exc_info and record.exc_info[1] is not None:
        error = record.exc_info[1]
        parts.append(f"exception={type(error).__name__}: {error}")
    line = redact(" ".join(parts)).replace("\n", " ")
    if len(line) > MAX_LINE_CHARS:
        line = line[: MAX_LINE_CHARS - 1] + "…"
    return line


class JobLogTail(logging.Handler):
    """Keeps the last :data:`MAX_TAIL_LINES` lines per running job."""

    def __init__(self) -> None:
        super().__init__(level=logging.NOTSET)
        self._tails: dict[int, deque[str]] = {}

    def emit(self, record: logging.LogRecord) -> None:
        job_id = current_job_id.get()
        if job_id is None:
            return
        tail = self._tails.get(job_id)
        if tail is None:
            return
        try:
            tail.append(format_record(record))
        except Exception:  # pragma: no cover - logging must never raise
            self.handleError(record)

    def begin(self, job_id: int) -> None:
        self._tails[job_id] = deque(maxlen=MAX_TAIL_LINES)

    def text(self, job_id: int) -> str | None:
        """The job's tail as stored: newest lines kept, at most 4 KB of UTF-8."""
        tail = self._tails.get(job_id)
        if not tail:
            return None
        return cap("\n".join(tail))

    def end(self, job_id: int) -> None:
        self._tails.pop(job_id, None)


def cap(text: str, limit: int = MAX_TAIL_BYTES) -> str:
    """The end of ``text`` that fits in ``limit`` bytes of UTF-8, on a line boundary."""
    data = text.encode("utf-8")
    if len(data) <= limit:
        return text
    kept = data[-limit:].decode("utf-8", "ignore")
    newline = kept.find("\n")
    return kept[newline + 1 :] if 0 <= newline < len(kept) - 1 else kept


#: The process's one tail keeper.
TAIL: Final[JobLogTail] = JobLogTail()


def install() -> None:
    """Attach :data:`TAIL` to the root logger. Idempotent.

    Called by :func:`begin` so that whatever runs jobs captures their lines,
    including after :func:`arc.core.logging.setup_logging` has replaced the
    root handlers.
    """
    root = logging.getLogger()
    if TAIL not in root.handlers:
        root.addHandler(TAIL)


def begin(job_id: int) -> Token[int | None]:
    """Start capturing for ``job_id`` in the current task (and its children)."""
    install()
    TAIL.begin(job_id)
    return current_job_id.set(job_id)


def end(job_id: int, token: Token[int | None]) -> None:
    """Stop capturing and forget the lines."""
    TAIL.end(job_id)
    current_job_id.reset(token)


__all__ = [
    "MAX_LINE_CHARS",
    "MAX_TAIL_BYTES",
    "MAX_TAIL_LINES",
    "REDACTED",
    "TAIL",
    "JobLogTail",
    "begin",
    "cap",
    "current_job_id",
    "end",
    "format_record",
    "install",
    "redact",
]
