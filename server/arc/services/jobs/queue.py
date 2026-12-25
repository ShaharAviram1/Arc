"""Putting work on the queue, and the two buttons above it.

Enqueuing is a plain insert into ``jobs``; the worker finds the row on its
next poll. :func:`enqueue` *flushes* but does not commit, so that a job can
be enqueued in the same transaction as the change that caused it — a want is
written and its ``search_release`` job appears together, or neither does.
The caller commits.

:func:`retry_job` and :func:`cancel_job` are the admin queue view's two
controls (FR-D3). Both are state transitions on a row rather than anything the
worker has to be told about, which is why they live here and not in the runner:
the worker's next poll picks up whatever the table now says.

M22 (FR-D6) adds three more, the same way: :func:`stop_job` (a pending job is
cancelled; a running one gets a stop request the worker polls for),
:func:`release_job` (a stuck running job is put back or cancelled by hand) and
:func:`run_now` (a pending job is made due at once, never past a pause).
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any, Final, Literal, cast

from sqlalchemy import ColumnElement, CursorResult, exists, func, literal, select, update
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncSession

from arc.models import DEFAULT_MAX_ATTEMPTS, DEFAULT_PRIORITY, Job, JobStatus, JobTypePause, User

#: Statuses that still count as "this work is already queued" for dedupe.
ACTIVE_STATUSES = (JobStatus.PENDING, JobStatus.RUNNING)

#: Where the dedupe key is kept. It lives inside the payload rather than in a
#: column of its own: it is only ever read by this function, and a column
#: would mean a migration and an index for something a JSONB expression index
#: can do later if the queue ever gets big enough to need one.
DEDUPE_FIELD = "dedupe_key"


#: Statuses a job may be sent back to the queue from. ``cancelled`` is in the
#: list for the same reason ``failed`` is: both mean the row has stopped and
#: nothing is holding it, so "actually, run it" is a decision an admin is
#: allowed to change their mind about.
RETRYABLE: Final[tuple[JobStatus, ...]] = (JobStatus.FAILED, JobStatus.CANCELLED)

#: And the one status a job may be cancelled from. Not ``running``: the handler
#: is executing inside a worker right now, and there is no safe way to stop it
#: from a different process — an ffmpeg encode or a torrent add would be left
#: half-done with a row saying it never happened.
CANCELLABLE: Final[tuple[JobStatus, ...]] = (JobStatus.PENDING,)

NOT_RETRYABLE = (
    "a {status} job cannot be retried; only a failed or cancelled one can. "
    "Queue the work again instead."
)
NOT_CANCELLABLE = "a {status} job cannot be cancelled; only a pending one can."
RUNNING_NOT_CANCELLABLE = (
    "this job is running: a worker is executing it right now, and Arc cannot "
    "stop it safely mid-flight. Wait for it to finish or fail."
)


#: How long a stop may go unanswered before the job may be released (FR-D6).
STOP_UNANSWERED_AFTER: Final[timedelta] = timedelta(seconds=60)

#: Run now never puts a job behind this priority number (lower runs first).
RUN_NOW_PRIORITY: Final[int] = 1

NOT_RUNNING_TO_STOP = "a {status} job cannot be stopped; it is not running."
NOT_RELEASABLE_STATUS = "a {status} job cannot be released; only a running one can."
NOT_RELEASABLE_YET = (
    "this job cannot be released yet: the worker is alive and no stop has gone "
    "unanswered for 60 seconds. Stop it first, or wait."
)
NOT_RUNNABLE_NOW = "a {status} job cannot be run now; only a pending one can."
TYPE_PAUSED = "{type} is paused; unpause it to run this job."
RELEASED_NOTE = "Released by an admin ({email}) at {when}: {outcome}"
#: Added to a refused stop of a running ``never`` job: the request is kept,
#: and it is what starts the release clock.
RELEASE_LATER = " You may release it if it has not finished in 60 s."

#: Set in the payload of a row that ended ``cancelled`` without its run's stop
#: cleanup having run — released with ``cancel``, or a stopped row a drain or
#: a restart took off a worker. The worker runs the type's cleanup for such
#: rows and clears the flag (``runner.clean_up_released``).
CLEANUP_PENDING: Final[str] = "stop_cleanup_pending"


def with_cleanup_pending() -> ColumnElement[Any]:
    """``payload || {"stop_cleanup_pending": true}``, for an UPDATE's values."""
    return Job.payload.op("||", return_type=JSONB)(literal({CLEANUP_PENDING: True}, JSONB))


type ReleaseThen = Literal["requeue", "cancel"]


class JobTransition(RuntimeError):
    """A job is not in a status the requested transition is allowed from.

    Carries the sentence a person should read; the router turns it into a 409.
    """


async def find_active(
    session: AsyncSession,
    type: str,
    dedupe_key: str,
    *,
    exclude_job_id: int | None = None,
) -> Job | None:
    """The pending/running job for ``type`` carrying ``dedupe_key``, if any.

    ``exclude_job_id`` is for a handler that requeues **itself** — the retry
    schedule in :mod:`arc.services.acquisition.jobs` is the case. Such a job is
    ``running`` under the very key it is about to queue under, so without this
    the dedupe finds the caller and the retry is silently dropped.
    """
    key_expr = cast(ColumnElement[str], Job.payload[DEDUPE_FIELD].astext)
    statement = (
        select(Job)
        .where(
            Job.type == type,
            Job.status.in_(ACTIVE_STATUSES),
            key_expr == dedupe_key,
        )
        .order_by(Job.id)
        .limit(1)
    )
    if exclude_job_id is not None:
        statement = statement.where(Job.id != exclude_job_id)
    existing: Job | None = await session.scalar(statement)
    return existing


async def enqueue(
    session: AsyncSession,
    type: str,
    payload: dict[str, Any] | None = None,
    *,
    priority: int = DEFAULT_PRIORITY,
    run_after: datetime | None = None,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    dedupe_key: str | None = None,
    exclude_job_id: int | None = None,
) -> Job:
    """Insert a job row and return it (flushed, not committed).

    ``priority`` is claimed lowest-first; ``run_after`` delays a job (leave it
    ``None`` for "as soon as a worker is free"). A *naive* ``run_after`` is
    read as UTC, not as the host's local time: Arc works in UTC throughout,
    and silently shifting a delay by the server's offset is the kind of bug
    that only appears once the host is moved.

    ``dedupe_key`` makes the call idempotent: if a job of the same type with
    the same key is already pending or running, that job is returned and
    nothing is inserted. Use it for work that is pointless to queue twice —
    "recompute wants for user 3", "poll qBittorrent". On such a hit the
    existing row is returned **as it stands**: this call's ``priority``,
    ``run_after`` and ``max_attempts`` are ignored, not merged in. It is a
    best-effort check, not a unique constraint: two workers racing on the same
    key can still produce two rows, which is why handlers are idempotent
    anyway.
    """
    body: dict[str, Any] = dict(payload or {})
    if dedupe_key is not None:
        existing = await find_active(session, type, dedupe_key, exclude_job_id=exclude_job_id)
        if existing is not None:
            return existing
        body[DEDUPE_FIELD] = dedupe_key

    if run_after is not None and run_after.tzinfo is None:
        run_after = run_after.replace(tzinfo=UTC)

    job = Job(
        type=type,
        payload=body,
        status=JobStatus.PENDING,
        priority=priority,
        attempts=0,
        max_attempts=max_attempts,
        # Set explicitly rather than leaning on the column's server default,
        # so the returned object is complete without a second round trip.
        run_after=run_after or datetime.now(UTC),
    )
    session.add(job)
    await session.flush()
    return job


async def _guarded(
    session: AsyncSession, job: Job, allowed: tuple[JobStatus, ...], values: dict[str, Any]
) -> bool:
    """Apply ``values`` to ``job`` only while its status is still in ``allowed``.

    The status goes in the ``WHERE`` clause rather than being read into Python
    first, because between a ``SELECT`` and an ``UPDATE`` a worker can claim the
    very row being cancelled: the read says ``pending``, the write lands on a
    job that is now ``running``, and Arc has marked work cancelled that is
    executing. Postgres closes that on its own — the ``UPDATE`` takes a row
    lock, so it either wins (and the claim's ``FOR UPDATE SKIP LOCKED`` steps
    over the row) or waits for the claim to commit and then re-checks the
    qualification against the new status and matches nothing.

    ``job`` is refreshed either way, so the caller's error message names the
    status the row *actually* holds rather than the one it held a moment ago.
    Returns whether the update applied.
    """
    result = cast(
        CursorResult[Any],
        await session.execute(
            update(Job)
            .where(Job.id == job.id, Job.status.in_(allowed))
            .values(**values)
            .execution_options(synchronize_session=False)
        ),
    )
    await session.refresh(job)
    return bool(result.rowcount)


async def retry_job(session: AsyncSession, job: Job) -> Job:
    """Put a stopped job back on the queue, due now (flushed, not committed).

    ``attempts`` goes back to zero, so a job that exhausted its budget gets a
    full one rather than failing again on the first exception; ``last_error``
    is **kept**, because it is the reason somebody is pressing retry and
    clearing it would erase the diagnosis the moment the fix is tried. The
    lock and the finish timestamps are cleared: the row is pending, and a
    pending row that claims to have started an hour ago is a lie the queue view
    would show.

    Raises :class:`JobTransition` for a job that is not failed or cancelled.
    """
    applied = await _guarded(
        session,
        job,
        RETRYABLE,
        {
            "status": JobStatus.PENDING,
            "attempts": 0,
            "run_after": datetime.now(UTC),
            "locked_by": None,
            "locked_at": None,
            "started_at": None,
            "finished_at": None,
        },
    )
    if not applied:
        raise JobTransition(NOT_RETRYABLE.format(status=job.status.value))
    return job


async def cancel_job(session: AsyncSession, job: Job) -> Job:
    """Take a pending job off the queue (flushed, not committed).

    ``cancelled`` is a terminal status the claim never selects, so this is the
    whole of the operation — there is nobody to notify.

    Raises :class:`JobTransition` for anything that is not pending, with a
    different sentence for ``running`` because that is the case an admin will
    actually hit and "only a pending one can" does not explain why. That case
    includes losing the race to a worker by a millisecond, which is why the
    status is re-read from the row rather than trusted from before the write.
    """
    applied = await _guarded(
        session,
        job,
        CANCELLABLE,
        {"status": JobStatus.CANCELLED, "finished_at": datetime.now(UTC)},
    )
    if not applied:
        if job.status is JobStatus.RUNNING:
            raise JobTransition(RUNNING_NOT_CANCELLABLE)
        raise JobTransition(NOT_CANCELLABLE.format(status=job.status.value))
    return job


#: What :func:`stop_job` did: cancelled a pending job, asked a running one,
#: or — a running ``never`` job — kept the request without interrupting it.
type StopOutcome = Literal["cancelled", "requested", "recorded"]


async def stop_job(
    session: AsyncSession, job: Job, *, by: User, refusal: str | None
) -> StopOutcome:
    """Stop ``job`` (flushed, not committed), and say which way.

    A pending job is simply cancelled (:func:`cancel_job`'s guarded update) —
    whatever its type, since nothing is executing. A running one is asked to
    stop: ``stop_requested_at``/``stop_requested_by`` in a guarded UPDATE that
    holds only while the row is still ``running``, so a stop that races the
    job's own finish changes nothing and the 409 names the status the job
    actually ended in. Asking twice keeps the first request (its clock is the
    one release counts from).

    ``refusal`` is the type's policy (:mod:`arc.services.jobs.policy`): the
    sentence a ``never`` type is refused with, ``None`` for an interruptible
    one. Passed in rather than looked up, because this module is imported by
    the names modules the policy reads. A running job of a ``never`` type is
    never interrupted, but the request **is** recorded (``"recorded"``; the
    caller commits and answers 409 with the refusal): it is what lets the job
    be released once it has gone unanswered for :data:`STOP_UNANSWERED_AFTER`.
    """
    now = datetime.now(UTC)
    if await _guarded(
        session, job, CANCELLABLE, {"status": JobStatus.CANCELLED, "finished_at": now}
    ):
        return "cancelled"
    if job.status is not JobStatus.RUNNING:
        raise JobTransition(NOT_RUNNING_TO_STOP.format(status=job.status.value))
    result = cast(
        CursorResult[Any],
        await session.execute(
            update(Job)
            .where(
                Job.id == job.id,
                Job.status == JobStatus.RUNNING,
                Job.stop_requested_at.is_(None),
            )
            .values(stop_requested_at=now, stop_requested_by=by.id)
            .execution_options(synchronize_session=False)
        ),
    )
    await session.refresh(job)
    if not result.rowcount and job.status is not JobStatus.RUNNING:
        raise JobTransition(NOT_RUNNING_TO_STOP.format(status=job.status.value))
    return "requested" if refusal is None else "recorded"


def release_opens_at(job: Job) -> datetime | None:
    """When an unanswered stop opens Release for a running job, or ``None``.

    ``None`` for a job that is not running or that nobody asked to stop. A
    stale heartbeat opens Release whatever this says (:func:`releasable`).
    """
    if job.status is not JobStatus.RUNNING or job.stop_requested_at is None:
        return None
    return job.stop_requested_at + STOP_UNANSWERED_AFTER


def releasable(job: Job, *, heartbeat_stale: bool, now: datetime | None = None) -> bool:
    """Whether a running job may be released (FR-D6 item 4).

    The one copy of the rule: :func:`release_job` refuses with it and the job
    listing reports it per row (``JobOut.releasable``).
    """
    if job.status is not JobStatus.RUNNING:
        return False
    if heartbeat_stale:
        return True
    opens = release_opens_at(job)
    return opens is not None and opens <= (now or datetime.now(UTC))


async def release_job(
    session: AsyncSession,
    job: Job,
    then: ReleaseThen,
    *,
    by: User,
    heartbeat_stale: bool,
) -> Job:
    """Take a stuck running job off its worker (flushed, not committed).

    Allowed only when the worker's heartbeat is stale or a stop has gone
    unanswered for :data:`STOP_UNANSWERED_AFTER` — and the condition is in the
    UPDATE's ``WHERE`` as well as checked first, so a job that finished (or
    was released by someone else) in between is not touched. ``then`` is
    ``requeue`` (back to ``pending``, due now, attempts as they are) or
    ``cancel``. The runner's ``_finish`` only writes a row that is still its
    own run's, so a worker that was in fact alive cannot overwrite this; it
    may still repeat work, which handlers are written to survive.

    A ``cancel`` marks the row :data:`CLEANUP_PENDING`: the run's stop cleanup
    never ran, so its domain rows may be left mid-way (an episode
    ``preparing``), and the worker runs that cleanup for it.
    """
    now = datetime.now(UTC)
    if job.status is not JobStatus.RUNNING:
        raise JobTransition(NOT_RELEASABLE_STATUS.format(status=job.status.value))
    if not releasable(job, heartbeat_stale=heartbeat_stale, now=now):
        raise JobTransition(NOT_RELEASABLE_YET)
    note = RELEASED_NOTE.format(
        email=by.email,
        when=now.strftime("%Y-%m-%d %H:%M UTC"),
        outcome="put back on the queue" if then == "requeue" else "cancelled",
    )
    values: dict[str, Any] = {
        "locked_by": None,
        "locked_at": None,
        "last_error": note,
    }
    if then == "requeue":
        values |= {
            "status": JobStatus.PENDING,
            "run_after": now,
            "stop_requested_at": None,
            "stop_requested_by": None,
        }
    else:
        values |= {
            "status": JobStatus.CANCELLED,
            "finished_at": now,
            "payload": with_cleanup_pending(),
        }
    condition: list[ColumnElement[bool]] = [Job.id == job.id, Job.status == JobStatus.RUNNING]
    if not heartbeat_stale:
        condition.append(Job.stop_requested_at <= now - STOP_UNANSWERED_AFTER)
    result = cast(
        CursorResult[Any],
        await session.execute(
            update(Job)
            .where(*condition)
            .values(**values)
            .execution_options(synchronize_session=False)
        ),
    )
    await session.refresh(job)
    if not result.rowcount:
        raise JobTransition(NOT_RELEASABLE_STATUS.format(status=job.status.value))
    return job


async def is_type_paused(session: AsyncSession, job_type: str) -> bool:
    """Whether new jobs of ``job_type`` are held back (``job_type_pauses``)."""
    found = await session.scalar(select(JobTypePause.type).where(JobTypePause.type == job_type))
    return found is not None


async def run_now(session: AsyncSession, job: Job) -> Job:
    """Make a pending job due now, at priority ≤ 1 (flushed, not committed).

    It changes *when* a row runs, never what it does (FR-D6 item 5): the
    handler re-checks everything it always did. Never past a pause — refused
    when the type is paused, and the pause is in the UPDATE's ``WHERE`` too,
    so a pause that lands between the check and the write still wins.
    """
    if job.status is not JobStatus.PENDING:
        raise JobTransition(NOT_RUNNABLE_NOW.format(status=job.status.value))
    if await is_type_paused(session, job.type):
        raise JobTransition(TYPE_PAUSED.format(type=job.type))
    result = cast(
        CursorResult[Any],
        await session.execute(
            update(Job)
            .where(
                Job.id == job.id,
                Job.status == JobStatus.PENDING,
                ~exists().where(JobTypePause.type == Job.type),
            )
            .values(
                run_after=datetime.now(UTC),
                priority=func.least(Job.priority, RUN_NOW_PRIORITY),
            )
            .execution_options(synchronize_session=False)
        ),
    )
    await session.refresh(job)
    if not result.rowcount:
        if job.status is JobStatus.PENDING:
            raise JobTransition(TYPE_PAUSED.format(type=job.type))
        raise JobTransition(NOT_RUNNABLE_NOW.format(status=job.status.value))
    return job


__all__ = [
    "ACTIVE_STATUSES",
    "CANCELLABLE",
    "CLEANUP_PENDING",
    "DEDUPE_FIELD",
    "NOT_CANCELLABLE",
    "NOT_RETRYABLE",
    "RETRYABLE",
    "RUNNING_NOT_CANCELLABLE",
    "RUN_NOW_PRIORITY",
    "STOP_UNANSWERED_AFTER",
    "JobTransition",
    "ReleaseThen",
    "StopOutcome",
    "cancel_job",
    "enqueue",
    "find_active",
    "is_type_paused",
    "releasable",
    "release_job",
    "release_opens_at",
    "retry_job",
    "run_now",
    "stop_job",
    "with_cleanup_pending",
]
