"""Job type → handler registry.

A job row carries a ``type`` string and a small JSONB payload; this module is
what turns that string into something to run. Handlers are registered by
decorating an async function::

    @register("search_release")
    async def search_release(ctx: JobContext) -> None:
        ...

Every handler must be **idempotent and safe to retry** (CLAUDE.md): the same
row may be run twice after a worker crash, and the runner retries failures
with backoff.

A handler is given a :class:`JobContext`, not loose arguments, so that adding
something the handlers need later (a metrics sink, a clock) does not mean
editing every signature.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable, Collection
from dataclasses import dataclass
from typing import Any, cast

from sqlalchemy import ColumnElement, CursorResult, Text, literal, update
from sqlalchemy import cast as cast_
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.ext.asyncio import AsyncSession

from arc.config import Settings
from arc.models import Job


class UnknownJobType(LookupError):
    """Raised when a job row names a type nothing has registered.

    This is not a transient failure: the row is failed immediately rather
    than retried, because no amount of waiting will produce a handler.
    """


@dataclass(slots=True)
class JobContext:
    """Everything a handler is given.

    ``session`` is the handler's own session. The runner commits it when the
    handler returns and rolls it back when it raises, so a handler that fails
    half-way leaves nothing behind; the job's own status update is written
    separately, in a short transaction of its own.
    """

    #: The claimed row, **detached**: the claim session is closed by the time a
    #: handler runs, and it is created with ``expire_on_commit=False``, so the
    #: attributes stay readable but belong to no session. Read them freely;
    #: never ``session.refresh()`` or ``session.merge()`` this object (it would
    #: attach the row to the handler's session and write it back on commit),
    #: and treat writes to it as local — the runner owns the job row.
    job: Job
    session: AsyncSession
    settings: Settings
    log: logging.Logger

    @property
    def payload(self) -> dict[str, Any]:
        """Shorthand for ``ctx.job.payload``."""
        return self.job.payload


async def merge_payload(ctx: JobContext, values: dict[str, Any]) -> bool:
    """Merge ``values`` into the job row's payload, in SQL (``payload || …``).

    For a stop cleanup (:data:`StopHandler`). In SQL rather than from
    ``ctx.job.payload``, which is the claim's copy: a handler may have written
    progress to the row since, and rewriting the payload from the old copy
    would throw that away. Only while the row is still the one ``ctx.job``
    describes — the same ``status`` and ``started_at`` — so a cleanup never
    writes into a later run of the same row. Returns whether the row matched;
    a cleanup that gets ``False`` should leave the domain rows alone.
    """
    started = ctx.job.started_at
    guard: list[ColumnElement[bool]] = [
        Job.id == ctx.job.id,
        Job.status == ctx.job.status,
        Job.started_at.is_(None) if started is None else Job.started_at == started,
    ]
    result = cast(
        CursorResult[Any],
        await ctx.session.execute(
            update(Job)
            .where(*guard)
            .values(payload=Job.payload.op("||", return_type=JSONB)(literal(values, JSONB)))
            .execution_options(synchronize_session=False)
        ),
    )
    return bool(result.rowcount)


async def drop_payload_keys(ctx: JobContext, keys: Collection[str]) -> bool:
    """Remove ``keys`` from the job row's payload, in SQL (``payload - keys``).

    For a handler that must not leave something in its row once it has used
    it — the address a "forgot password" request asked about (M22, FR-E2).
    Guarded like :func:`merge_payload`: only while the row is still this run.
    Not committed; the handler commits it with whatever it decided.
    """
    started = ctx.job.started_at
    guard: list[ColumnElement[bool]] = [
        Job.id == ctx.job.id,
        Job.status == ctx.job.status,
        Job.started_at.is_(None) if started is None else Job.started_at == started,
    ]
    result = cast(
        CursorResult[Any],
        await ctx.session.execute(
            update(Job)
            .where(*guard)
            .values(
                payload=Job.payload.op("-", return_type=JSONB)(
                    cast_(literal(sorted(keys)), ARRAY(Text))
                )
            )
            .execution_options(synchronize_session=False)
        ),
    )
    return bool(result.rowcount)


type JobHandler = Callable[[JobContext], Awaitable[None]]

#: What runs after an admin has stopped a running job of a type (M22, FR-D6).
#: Given a :class:`JobContext` whose ``session`` is a **fresh** one — the
#: handler's own was rolled back by the interruption — and committed by the
#: runner when the hook returns. It puts the domain rows back into a state the
#: next run (Retry) can start from: an episode ``preparing`` becomes
#: ``failed``, a small copy becomes ``failed``, a live directory goes. It must
#: be idempotent and quick; it is never itself interrupted by a stop. It
#: writes the job's payload only through :func:`merge_payload`. It also runs
#: for a row an admin *released* with ``cancel`` (``ctx.job.status`` is then
#: ``cancelled``), from the worker's cleanup pass.
type StopHandler = Callable[[JobContext], Awaitable[None]]

_HANDLERS: dict[str, JobHandler] = {}
_STOP_HANDLERS: dict[str, StopHandler] = {}


def register(
    job_type: str, *, on_stop: StopHandler | None = None
) -> Callable[[JobHandler], JobHandler]:
    """Decorator registering ``job_type`` against the decorated coroutine.

    Registering the same type twice is a programming error (two handlers
    silently shadowing each other is the kind of bug that only shows up in
    production), so it raises rather than overwriting. Re-registering the
    *same* function is allowed: module reimport under pytest is harmless.

    ``on_stop`` is the type's cleanup after an admin's stop
    (:data:`StopHandler`); a type without one is simply rolled back. Whether a
    type may be stopped at all is not decided here but in
    :mod:`arc.services.jobs.policy`, which the API can read too.
    """
    if not job_type:
        raise ValueError("job type must not be empty")

    def decorator(handler: JobHandler) -> JobHandler:
        existing = _HANDLERS.get(job_type)
        if existing is not None and existing is not handler:
            raise ValueError(f"job type {job_type!r} is already registered to {existing!r}")
        _HANDLERS[job_type] = handler
        if on_stop is not None:
            _STOP_HANDLERS[job_type] = on_stop
        return handler

    return decorator


def get_stop_handler(job_type: str) -> StopHandler | None:
    """The cleanup registered for ``job_type``'s stop, or ``None``."""
    return _STOP_HANDLERS.get(job_type)


def get_handler(job_type: str) -> JobHandler:
    """Return the handler for ``job_type`` or raise :class:`UnknownJobType`."""
    handler = _HANDLERS.get(job_type)
    if handler is None:
        known = ", ".join(sorted(_HANDLERS)) or "(none)"
        raise UnknownJobType(
            f"no handler registered for job type {job_type!r}; known types: {known}"
        )
    return handler


def registered_types() -> frozenset[str]:
    """Every registered job type. Used by the admin queue view and tests."""
    return frozenset(_HANDLERS)


__all__ = [
    "JobContext",
    "JobHandler",
    "StopHandler",
    "UnknownJobType",
    "drop_payload_keys",
    "get_handler",
    "get_stop_handler",
    "merge_payload",
    "register",
    "registered_types",
]
