"""The last log lines of each running job, for the admin job detail (FR-D6).

:func:`arc.services.jobs.runner.run_job` marks the run it is running in a
``contextvars`` variable; every task the handler starts inherits it. One
logging handler on the root logger (:class:`JobLogTail`, installed once per
process by :func:`install`) files every record emitted under that mark into a
50-line deque for the run, and the runner's ``_finish`` writes the deque's
text to ``jobs.log_tail`` — at most :data:`MAX_TAIL_BYTES`, keeping the end —
when the run did not end ``done`` or logged a warning or worse on the way.

The mark is the runner's *run key* (job id and claim time), not the job id
alone: a row released and claimed again runs twice, and the first run ending
must not throw away the second's lines.

**What goes in.** The same records the worker's own log already carries, so
nothing here is new information about the deployment. Even so, the column is
read through an API, so each line is cleaned on the way in: extras whose name
says credential (``password``, ``token``, ``secret``, ``cookie``, ``api_key``,
``authorization``) are replaced — inside nested dicts and lists too — query
parameters whose name says key, token, secret, password, code, state or
signature are cut, JSON-shaped ``"token": "…"`` pairs are cut, and the
credential URL shapes (an invite link and its page, the MyAnimeList callback,
a password reset link and its API path) are redacted.
"""

from __future__ import annotations

import logging
import re
from collections import deque
from collections.abc import Hashable
from contextvars import ContextVar, Token
from datetime import UTC, datetime
from typing import Final

from arc.core.logging import SECRET_URL

#: Lines kept per job, and the cap on what is stored.
MAX_TAIL_LINES: Final[int] = 50
MAX_TAIL_BYTES: Final[int] = 4096
#: One line's cap, so one huge record cannot push every other line out of
#: the 4 KB.
MAX_LINE_CHARS: Final[int] = 400

REDACTED: Final[str] = "[redacted]"

#: The run the current task belongs to, if any (the runner's run key).
current_job_id: ContextVar[Hashable | None] = ContextVar("arc_job_id", default=None)

#: Attribute names a ``LogRecord`` always has: everything else is an extra.
_RESERVED: Final[frozenset[str]] = frozenset(
    logging.LogRecord("", 0, "", 0, "", None, None).__dict__
) | {"message", "asctime", "taskName", "color_message"}

_SECRET_KEY = re.compile(
    r"pass|token|secret|cookie|api_?key|authori[sz]ation|credential|sig(?:nature)?$", re.I
)
#: A query parameter (or form field) whose *name* says credential, wherever
#: the word sits in it: ``api_key``, ``X-Amz-Signature``, ``client_secret``…
_SECRET_QUERY = re.compile(
    r"([?&;](?:[^=&\s\"']*?)(?:key|token|secret|pass(?:word)?|code|state|sig(?:nature)?|credential)"
    r"(?:[^=&\s\"']*)=)[^&\s\"']+",
    re.I,
)
#: A JSON- or repr-shaped pair whose key says credential: ``"token": "…"``.
_SECRET_PAIR = re.compile(
    r"""(["'][^"']*(?:pass|token|secret|cookie|api_?key|authori[sz]ation|credential)"""
    r"""[^"']*["']\s*:\s*)(["'])(?:\\.|(?!\2).)*\2""",
    re.I,
)
#: Shared with the api's access-line filter (:data:`arc.core.logging.SECRET_URL`).
_SECRET_URL = SECRET_URL
_BEARER = re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]+", re.I)

#: How deep :func:`scrub` walks nested extras before giving up on a value.
_MAX_DEPTH: Final[int] = 6


def redact(text: str) -> str:
    """``text`` with credential-shaped substrings replaced."""
    text = _SECRET_URL.sub(rf"\1{REDACTED}", text)
    text = _SECRET_QUERY.sub(rf"\1{REDACTED}", text)
    text = _SECRET_PAIR.sub(rf"\1\2{REDACTED}\2", text)
    return _BEARER.sub(rf"\1{REDACTED}", text)


def scrub(value: object, depth: int = 0) -> object:
    """``value`` with every dict entry whose key says credential replaced, recursively."""
    if depth >= _MAX_DEPTH:
        return REDACTED
    if isinstance(value, dict):
        return {
            key: REDACTED
            if isinstance(key, str) and _SECRET_KEY.search(key)
            else scrub(item, depth + 1)
            for key, item in value.items()
        }
    if isinstance(value, (list, tuple, set, frozenset)):
        return [scrub(item, depth + 1) for item in value]
    return value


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
        parts.append(f"{key}={REDACTED}" if _SECRET_KEY.search(key) else f"{key}={scrub(value)!r}")
    if record.exc_info and record.exc_info[1] is not None:
        error = record.exc_info[1]
        parts.append(f"exception={type(error).__name__}: {error}")
    line = redact(" ".join(parts)).replace("\n", " ")
    if len(line) > MAX_LINE_CHARS:
        line = line[: MAX_LINE_CHARS - 1] + "…"
    return line


class JobLogTail(logging.Handler):
    """Keeps the last :data:`MAX_TAIL_LINES` lines per running job run."""

    def __init__(self) -> None:
        super().__init__(level=logging.NOTSET)
        self._tails: dict[Hashable, deque[str]] = {}
        self._levels: dict[Hashable, int] = {}

    def emit(self, record: logging.LogRecord) -> None:
        key = current_job_id.get()
        if key is None:
            return
        tail = self._tails.get(key)
        if tail is None:
            return
        try:
            tail.append(format_record(record))
            self._levels[key] = max(self._levels.get(key, logging.NOTSET), record.levelno)
        except Exception:  # pragma: no cover - logging must never raise
            self.handleError(record)

    def begin(self, key: Hashable) -> None:
        self._tails[key] = deque(maxlen=MAX_TAIL_LINES)
        self._levels[key] = logging.NOTSET

    def text(self, key: Hashable) -> str | None:
        """The run's tail as stored: newest lines kept, at most 4 KB of UTF-8."""
        tail = self._tails.get(key)
        if not tail:
            return None
        return cap("\n".join(tail))

    def max_level(self, key: Hashable) -> int:
        """The most severe level the run has logged (``NOTSET`` if none)."""
        return self._levels.get(key, logging.NOTSET)

    def end(self, key: Hashable) -> None:
        self._tails.pop(key, None)
        self._levels.pop(key, None)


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


def begin(key: Hashable) -> Token[Hashable | None]:
    """Start capturing for the run ``key`` in the current task (and its children)."""
    install()
    TAIL.begin(key)
    return current_job_id.set(key)


def end(key: Hashable, token: Token[Hashable | None]) -> None:
    """Stop capturing for ``key`` and forget its lines; no other run's."""
    TAIL.end(key)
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
    "scrub",
]
