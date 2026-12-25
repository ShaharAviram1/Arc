"""Claiming a job, running it, and deciding what happens when it fails.

The claim is the whole reason Arc needs no Redis (architecture.md §1)::

    SELECT ... FROM jobs
     WHERE status = 'pending' AND run_after <= now()
     ORDER BY priority, run_after, id
     LIMIT 1
       FOR UPDATE SKIP LOCKED

``FOR UPDATE`` locks the row for the transaction; ``SKIP LOCKED`` makes a
second worker step over it instead of blocking on it. That is what lets the
worker be scaled to more than one process without a lock server, and it is
why the claim must be committed promptly — the lock lives only as long as the
transaction.

Sessions are deliberately short and separate:

* the claim runs in its own transaction and commits at once;
* the handler gets a fresh session, committed on success and rolled back on
  failure, so a half-done handler leaves nothing behind;
* the resulting status update is a third, short transaction — a job that
  fails must still be *recorded* as failed, which cannot happen inside the
  transaction that just blew up.

**Stopping a running job** (M22, FR-D6). An admin's stop is a row update
(``stop_requested_at``); the worker's ``loop._watch_stops`` notices it and asks
the :class:`StopRegistry` to cancel the job's task — but only while the
*handler* is running (:meth:`StopRegistry.enter` / :meth:`~StopRegistry.leave`
bracket exactly the handler's ``await``), so a stop can never interrupt the
handler's commit or the status update after it. :func:`run_job` tells the
stop's ``CancelledError`` from the shutdown drain's by the registry's
``stopping`` set: a stop is ``uncancel()``-ed once, the type's cleanup runs in
a fresh session, and the row ends ``cancelled``; anything else is re-raised, so
the drain still puts the job back to ``pending``.
"""

from __future__ import annotations

import asyncio
import logging
import traceback
from collections.abc import Collection
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any, Final, cast

from sqlalchemy import ColumnElement, CursorResult, Select, exists, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from arc.config import Settings
from arc.db import SessionFactory
from arc.models import Job, JobStatus, JobTypePause, User
from arc.services.jobs import logtail
from arc.services.jobs.queue import CLEANUP_PENDING, with_cleanup_pending
from arc.services.jobs.registry import (
    JobContext,
    UnknownJobType,
    get_handler,
    get_stop_handler,
)

log = logging.getLogger("arc.jobs")

#: Wait after the 1st, 2nd, 3rd failed attempt. Beyond that the delay keeps
#: growing (×5) until it hits :data:`MAX_BACKOFF`.
BACKOFF_SECONDS: tuple[int, ...] = (10, 60, 300)
MAX_BACKOFF = timedelta(hours=1)

#: How many ×5 steps are ever actually computed. The cap is reached after two
#: of them (300 × 5² = 7500s > 1h), so anything past this bound is
#: :data:`MAX_BACKOFF` by definition — and computing it anyway would overflow
#: ``timedelta`` for a job with a large ``max_attempts``, which is not allowed
#: to happen: :func:`backoff` feeds :func:`run_job`, which never raises.
MAX_BACKOFF_STEPS = 8

#: ``last_error`` is read by a human in the admin queue view, not parsed. The
#: repr plus the tail of the traceback is what identifies a failure; the rest
#: is framework frames.
MAX_ERROR_CHARS = 2000

#: ``locked_by`` is ``String(64)``.
WORKER_ID_MAX = 64

#: The message the stop's ``task.cancel()`` carries, for whoever reads a
#: traceback.
STOP_MESSAGE: Final[str] = "stopped by an admin"

#: ``last_error`` of a stopped job (FR-D6): who, and when (UTC, to the minute).
STOPPED_NOTE: Final[str] = "Stopped by an admin ({email}) at {when}"


def stopped_note(email: str | None, when: datetime) -> str:
    """The sentence a stopped job is left with."""
    return STOPPED_NOTE.format(
        email=email or "unknown", when=when.astimezone(UTC).strftime("%Y-%m-%d %H:%M UTC")
    )


#: One run of one job row: its id and the ``started_at`` its claim stamped.
#: A row released and claimed again is a *second* run with the same id, and
#: everything kept per run — the stop registry, the log tail — is keyed by
#: this pair so the two never touch each other's entries.
type RunKey = tuple[int, datetime | None]


def run_key(job: Job) -> RunKey:
    """The :data:`RunKey` of the run ``job`` was claimed for."""
    return (job.id, job.started_at)


@dataclass(slots=True)
class StopRegistry:
    """Which runs this worker may interrupt right now, and which it is stopping.

    One per worker loop (:func:`arc.services.jobs.loop.run_worker_loop`).
    ``handling`` maps a :data:`RunKey` to its task for exactly as long as the
    run's handler is being awaited; ``stopping`` is every run a stop has been
    delivered to and not yet finished. Keyed by run, not by job id: a run
    whose row was released and claimed again must neither remove the new
    run's entries nor be stopped by a request meant for it. The drain never
    touches either, which is what keeps "stopped by an admin" and "worker
    shutting down" apart.
    """

    handling: dict[RunKey, asyncio.Task[Any]] = field(default_factory=dict)
    stopping: set[RunKey] = field(default_factory=set)

    def enter(self, key: RunKey) -> None:
        task = asyncio.current_task()
        if task is not None:
            self.handling[key] = task

    def leave(self, key: RunKey) -> None:
        self.handling.pop(key, None)

    def request(self, job_id: int, started_at: datetime | None) -> bool:
        """Interrupt the run of ``job_id`` claimed at ``started_at``, once.

        True when a cancel was sent. Nothing happens for a run whose handler is
        not running here (finished, not started, another worker's, an older or
        newer run of the same row) or that is already being stopped: the
        cancel is sent exactly once, so :func:`run_job` uncancels exactly once.
        """
        key: RunKey = (job_id, started_at)
        task = self.handling.get(key)
        if task is None or key in self.stopping or task.done():
            return False
        self.stopping.add(key)
        task.cancel(STOP_MESSAGE)
        return True


def claim_statement(exclude_types: Collection[str] = ()) -> Select[tuple[Job]]:
    """The claim SELECT, exactly as run by :func:`claim_one`.

    Exposed so that tests can prove the ``SKIP LOCKED`` behaviour on raw
    connections against the same statement the worker uses.

    ``exclude_types`` leaves out job types the calling process cannot run at
    this moment — a type whose per-process cap is already full
    (:func:`arc.services.jobs.loop.process_caps`). It adds one ``NOT IN`` and
    nothing else: the ordering, the ``LIMIT 1`` and the ``SKIP LOCKED`` are
    untouched, so an excluded type keeps its place in the queue and is claimed
    in the usual order as soon as the cap frees up. Empty by default, and the
    statement is then exactly the one it has always been.

    **A paused type is never claimed** (M22, FR-D6): ``job_type_pauses`` is
    read inside this same statement (``NOT EXISTS``), so a pause is as fresh
    as the claim and costs no round trip of its own. ``NOT EXISTS`` rather
    than ``NOT IN (SELECT …)``: the same rows, and it leaves the ``NOT IN``
    above meaning only the per-process cap.
    """
    where: list[ColumnElement[bool]] = [
        Job.status == JobStatus.PENDING,
        Job.run_after <= func.now(),
        ~exists().where(JobTypePause.type == Job.type),
    ]
    if exclude_types:
        where.append(Job.type.not_in(tuple(exclude_types)))
    return (
        select(Job)
        .where(*where)
        .order_by(Job.priority, Job.run_after, Job.id)
        .limit(1)
        .with_for_update(skip_locked=True)
    )


def backoff(attempts: int) -> timedelta:
    """How long to wait before retrying a job that has failed ``attempts`` times.

    Never raises, for any ``attempts``. The growth factor is clamped *before*
    it is exponentiated rather than after: ``5 ** n`` overflows ``timedelta``
    long before ``min(..., MAX_BACKOFF)`` gets a chance to apply it, and a job
    row with a big ``max_attempts`` would then strand itself in ``running``.
    """
    index = max(attempts, 1) - 1
    if index < len(BACKOFF_SECONDS):
        return timedelta(seconds=BACKOFF_SECONDS[index])
    steps = index - len(BACKOFF_SECONDS) + 1
    if steps > MAX_BACKOFF_STEPS:
        return MAX_BACKOFF
    return min(timedelta(seconds=BACKOFF_SECONDS[-1] * 5**steps), MAX_BACKOFF)


def format_error(exc: BaseException) -> str:
    """``repr`` of the exception plus the tail of its traceback, capped."""
    head = repr(exc)[:MAX_ERROR_CHARS]
    room = MAX_ERROR_CHARS - len(head) - 1
    if room <= 0:
        return head
    tail = "".join(traceback.format_exception(exc)).strip()
    return f"{head}\n{tail[-room:]}"


async def claim_one(
    session: AsyncSession, worker_id: str, *, exclude_types: Collection[str] = ()
) -> Job | None:
    """Take the next due job, or return ``None`` if there is nothing to do.

    Commits before returning: the row lock is only held for the length of the
    claim, and the job is marked ``running`` so that no one else picks it up.
    ``attempts`` is incremented here rather than on failure, so a worker that
    dies mid-job still burns an attempt and a poison job cannot loop forever.

    ``exclude_types`` is passed straight to :func:`claim_statement`: the caller
    is saying which types it cannot serve right now, not which ones are
    unimportant.
    """
    job = await session.scalar(claim_statement(exclude_types))
    if job is None:
        # Release the (empty) read transaction rather than leaving it idle.
        await session.rollback()
        return None

    now = datetime.now(UTC)
    job.status = JobStatus.RUNNING
    job.locked_by = worker_id[:WORKER_ID_MAX]
    job.locked_at = now
    job.started_at = now
    job.attempts += 1
    # A stop asked of an earlier run of this row (it finished first, or was
    # released) is not a stop of this one.
    job.stop_requested_at = None
    job.stop_requested_by = None
    await session.commit()
    return job


async def run_job(
    job: Job,
    factory: SessionFactory,
    settings: Settings,
    stops: StopRegistry | None = None,
) -> JobStatus:
    """Run a claimed job and write down how it went. Never raises.

    Returns the status the job ended in: ``done``, ``pending`` (a retry is
    scheduled), ``failed``, or ``cancelled`` (an admin stopped it). Raises
    ``CancelledError`` only for a cancellation that is not a stop — the
    worker's drain — so the drain's requeue is untouched.

    ``stops`` is the worker loop's :class:`StopRegistry`; without one (a test,
    a script) the job simply cannot be stopped.
    """
    registry = StopRegistry() if stops is None else stops
    key = run_key(job)
    token = logtail.begin(key)
    try:
        return await _run(job, factory, settings, registry)
    finally:
        # Only this run's entries: a later run of the same row is not ours.
        registry.leave(key)
        registry.stopping.discard(key)
        logtail.end(key, token)


async def _run(
    job: Job, factory: SessionFactory, settings: Settings, stops: StopRegistry
) -> JobStatus:
    try:
        handler = get_handler(job.type)
    except UnknownJobType as exc:
        # Not transient: no retry, however many attempts are left.
        log.error("job type unknown", extra={"job_id": job.id, "type": job.type})
        await _finish(job, factory, JobStatus.FAILED, last_error=format_error(exc))
        return JobStatus.FAILED

    # Imported here, not at the top: the policy reads every feature's
    # ``names`` module, several of which import this package to enqueue, and a
    # module-level import would be a cycle.
    from arc.services.jobs.policy import interruptible

    key = run_key(job)
    started = datetime.now(UTC)
    try:
        async with factory() as session:
            context = JobContext(job=job, session=session, settings=settings, log=log)
            # Interruptible for exactly the length of the handler: not the
            # commit below, not the status update after it. Only a type whose
            # policy allows it is ever registered.
            if interruptible(job.type):
                stops.enter(key)
            try:
                await handler(context)
            except BaseException:
                stops.leave(key)
                await session.rollback()
                raise
            stops.leave(key)
            if key in stops.stopping:
                # The stop was delivered but the handler swallowed it and
                # returned. Its work stands; say so, and take the cancel back
                # so nothing later in this task is cancelled by it.
                task = asyncio.current_task()
                if task is not None and task.cancelling():
                    task.uncancel()
                log.warning(
                    "a stop reached the job but its handler finished anyway",
                    extra={"job_id": job.id, "type": job.type},
                )
            await session.commit()
    except asyncio.CancelledError:
        if key not in stops.stopping:
            raise
        task = asyncio.current_task()
        if task is not None:
            # Exactly once, for the one cancel the registry sent.
            task.uncancel()
        return await _stopped(job, factory, settings)
    except Exception as exc:
        if key in stops.stopping:
            # The handler turned the stop's cancellation into an error of its
            # own; it is still a stop, not a failure to retry.
            task = asyncio.current_task()
            if task is not None and task.cancelling():
                task.uncancel()
            return await _stopped(job, factory, settings)
        return await _handle_failure(job, factory, exc)

    log.info(
        "job done",
        extra={
            "job_id": job.id,
            "type": job.type,
            "attempts": job.attempts,
            "ms": round((datetime.now(UTC) - started).total_seconds() * 1000),
        },
    )
    await _finish(job, factory, JobStatus.DONE, last_error=None)
    return JobStatus.DONE


async def _stopped(job: Job, factory: SessionFactory, settings: Settings) -> JobStatus:
    """Clean up after an admin's stop and end the row ``cancelled`` (FR-D6).

    The cleanup (``register(..., on_stop=...)``) gets a fresh session — the
    handler's was rolled back — and is committed here. It runs only while the
    row is still **this run's**: the row is locked (``FOR UPDATE``) in the
    cleanup's own session and must still be ``running`` with this run's
    ``started_at``. A row an admin released meanwhile (and perhaps another run
    claimed) is left alone — its episode is the new run's business now. A
    cleanup that fails is logged and the row is still ended: the stop happened
    either way, and Retry starts the work again from what is on disk and in
    the rows.
    """
    cleanup = get_stop_handler(job.type)
    if cleanup is not None:
        try:
            async with factory() as session:
                claimed = (
                    await session.execute(
                        select(Job.status, Job.started_at).where(Job.id == job.id).with_for_update()
                    )
                ).first()
                if (
                    claimed is not None
                    and claimed[0] is JobStatus.RUNNING
                    and claimed[1] == job.started_at
                ):
                    await cleanup(JobContext(job=job, session=session, settings=settings, log=log))
                    await session.commit()
                else:
                    log.warning(
                        "stop cleanup skipped: the row is no longer this run's",
                        extra={"job_id": job.id, "type": job.type},
                    )
        except Exception:
            log.exception("cleanup after a stop failed", extra={"job_id": job.id, "type": job.type})

    email: str | None = None
    asked_at: datetime | None = None
    try:
        async with factory() as session:
            row = (
                await session.execute(
                    select(Job.stop_requested_at, User.email)
                    .outerjoin(User, User.id == Job.stop_requested_by)
                    .where(Job.id == job.id)
                )
            ).first()
        if row is not None:
            asked_at, email = row
    except Exception:  # pragma: no cover - the note is best effort
        log.exception("could not read who stopped a job", extra={"job_id": job.id})
    note = stopped_note(email, asked_at or datetime.now(UTC))
    log.warning(
        "job stopped by an admin",
        extra={"job_id": job.id, "type": job.type, "by": email},
    )
    await _finish(job, factory, JobStatus.CANCELLED, last_error=note)
    return JobStatus.CANCELLED


async def _handle_failure(job: Job, factory: SessionFactory, exc: Exception) -> JobStatus:
    """Retry with backoff while attempts remain; otherwise fail the row."""
    error = format_error(exc)
    if job.attempts < job.max_attempts:
        try:
            delay = backoff(job.attempts)
        except Exception:
            # Belt and braces around the arithmetic. Whatever the delay turns
            # out to be, the status update below must still happen: an
            # exception escaping here would break run_job's promise never to
            # raise and leave the row locked in ``running`` until the sweep.
            log.exception("backoff computation failed", extra={"job_id": job.id})
            delay = MAX_BACKOFF
        run_after = datetime.now(UTC) + delay
        log.warning(
            "job failed, retrying",
            extra={
                "job_id": job.id,
                "type": job.type,
                "attempts": job.attempts,
                "max_attempts": job.max_attempts,
                "retry_in_s": int(delay.total_seconds()),
                "error": repr(exc),
            },
        )
        await _finish(job, factory, JobStatus.PENDING, last_error=error, run_after=run_after)
        return JobStatus.PENDING

    log.error(
        "job failed permanently",
        extra={
            "job_id": job.id,
            "type": job.type,
            "attempts": job.attempts,
            "error": repr(exc),
        },
    )
    await _finish(job, factory, JobStatus.FAILED, last_error=error)
    return JobStatus.FAILED


def _tail_to_keep(job: Job, status: JobStatus) -> str | None:
    """The run's log tail, if it is worth a row: kept for a run that did not
    end ``done``, or that logged a warning or worse on the way; ``None`` for
    an ordinary success, which is most of the queue and says nothing new."""
    key = run_key(job)
    if status is JobStatus.DONE and logtail.TAIL.max_level(key) < logging.WARNING:
        return None
    return logtail.TAIL.text(key)


async def _finish(
    job: Job,
    factory: SessionFactory,
    status: JobStatus,
    *,
    last_error: str | None,
    run_after: datetime | None = None,
) -> None:
    """Write the outcome in a transaction of its own and clear the lock.

    Written as an UPDATE by id rather than through the ORM object: ``job``
    was loaded by the claim session, which is long closed, and the row must
    be updated even when the handler's session is in an unusable state.

    **Only while the row is still this run's** (M22): ``status = 'running'``
    and, when the claim stamped one, the same ``started_at``. An admin who
    released the row (FR-D6) has already decided what became of it — back on
    the queue, perhaps claimed again by now — and this run's outcome must not
    overwrite that. The run's log tail (≤ 4 KB) is written with the outcome
    when it is worth reading (:func:`_tail_to_keep`).
    """
    now = datetime.now(UTC)
    values: dict[str, Any] = {
        "status": status,
        "locked_by": None,
        "locked_at": None,
        "last_error": last_error,
        "finished_at": None if status is JobStatus.PENDING else now,
        "log_tail": _tail_to_keep(job, status),
    }
    if run_after is not None:
        values["run_after"] = run_after

    guard: list[ColumnElement[bool]] = [Job.id == job.id, Job.status == JobStatus.RUNNING]
    if job.started_at is not None:
        guard.append(Job.started_at == job.started_at)
    async with factory() as session:
        result = cast(
            CursorResult[Any],
            await session.execute(update(Job).where(*guard).values(**values)),
        )
        await session.commit()
    if not result.rowcount:
        log.warning(
            "job outcome not recorded: the row is no longer this run's",
            extra={"job_id": job.id, "type": job.type, "outcome": status.value},
        )
        return

    # Keep the in-memory row in step, so callers (and tests) can read the
    # outcome off the object they passed in.
    for name, value in values.items():
        setattr(job, name, value)


#: What a job reclaimed by :func:`requeue_orphans` is left saying. Read by a
#: human in the admin queue view, so it names the cause rather than the rule.
ORPHAN_NOTE = "worker restarted while the job was running"


#: What a stopped row a restart or the stale sweep took off its worker is left
#: saying: the stop stands, even though the worker never answered it.
STOP_STANDS_NOTE = "Stopped by an admin; {note}"


async def _reclaim(
    session: AsyncSession, predicate: tuple[Any, ...], note: str
) -> tuple[list[int], list[int], list[int]]:
    """Take ``running`` rows matching ``predicate`` off their lock.

    Returns ``(requeued ids, failed ids, cancelled ids)``. A row an admin had
    asked to stop ends ``cancelled`` — a stop is never silently undone by a
    dead worker — and is marked for its type's stop cleanup
    (:func:`clean_up_released`). Otherwise a job with attempts left goes back
    to ``pending`` and is due at once; one whose attempts are already spent is
    failed instead, so that a job which kills its worker every time cannot
    cycle for ever. The attempt the interrupted run burned is not given back —
    the same bargain the drain makes in :mod:`arc.services.jobs.loop`.

    ``RETURNING id`` rather than a row count, because both callers log *which*
    jobs they moved: a count alone is no help to whoever is reading the log
    after a deploy wondering what happened to an episode.
    """
    now = datetime.now(UTC)
    stopped = await session.scalars(
        update(Job)
        .where(*predicate, Job.stop_requested_at.is_not(None))
        .values(
            status=JobStatus.CANCELLED,
            locked_by=None,
            locked_at=None,
            finished_at=now,
            last_error=STOP_STANDS_NOTE.format(note=note),
            payload=with_cleanup_pending(),
        )
        .returning(Job.id)
        .execution_options(synchronize_session=False)
    )
    cancelled_ids = sorted(stopped.all())
    failed = await session.scalars(
        update(Job)
        .where(*predicate, Job.attempts >= Job.max_attempts)
        .values(
            status=JobStatus.FAILED,
            locked_by=None,
            locked_at=None,
            finished_at=now,
            last_error=note,
        )
        .returning(Job.id)
        .execution_options(synchronize_session=False)
    )
    failed_ids = sorted(failed.all())
    requeued = await session.scalars(
        update(Job)
        .where(*predicate, Job.attempts < Job.max_attempts)
        .values(
            status=JobStatus.PENDING,
            locked_by=None,
            locked_at=None,
            run_after=now,
            last_error=note,
        )
        .returning(Job.id)
        .execution_options(synchronize_session=False)
    )
    requeued_ids = sorted(requeued.all())
    await session.commit()
    return requeued_ids, failed_ids, cancelled_ids


async def requeue_orphans(session: AsyncSession, identity: str) -> int:
    """Reclaim ``running`` jobs whose lock belongs to another worker identity.

    Run once at worker start-up, **before the first claim**, and the reason it
    ignores ``locked_at`` entirely: Arc runs exactly one worker per deployment
    (architecture.md §8), so a ``running`` row locked by anything other than
    this process is a job whose worker no longer exists. Age says nothing about
    that. A container replaced by a deploy takes its ffmpeg with it and leaves
    a lock seconds old held by nobody, which is how a transcode came to sit in
    ``preparing`` for the two hours of ``WORKER_STALE_AFTER`` (2026-09-13).

    This is therefore the one place in the queue that is *not* safe with two
    workers: a second live worker's in-flight jobs would be requeued underneath
    it. :func:`requeue_stale` stays the age-based backstop, and it is the one
    that covers a crash of *this* worker's own in-process task.

    A ``running`` row with no ``locked_by`` at all is reclaimed too. It should
    not exist, and nothing else would ever pick it up: :func:`requeue_stale`
    requires a ``locked_at`` to compare.
    """
    mine = identity[:WORKER_ID_MAX]
    orphaned = (
        Job.status == JobStatus.RUNNING,
        or_(Job.locked_by.is_(None), Job.locked_by != mine),
    )

    requeued, failed, cancelled = await _reclaim(session, orphaned, ORPHAN_NOTE)
    total = len(requeued) + len(failed) + len(cancelled)
    if total:
        log.warning(
            "reclaimed jobs orphaned by a previous worker",
            extra={
                "count": total,
                "worker_id": mine,
                "requeued": requeued,
                "failed": failed,
                "stopped": cancelled,
            },
        )
    return total


async def requeue_stale(
    session: AsyncSession, older_than: timedelta = timedelta(minutes=10)
) -> int:
    """Recover jobs left ``running`` by a worker that died. Returns the count.

    A crashed worker leaves its rows locked by a process that no longer
    exists; nothing else will ever touch them. Anything claimed longer ago
    than ``older_than`` goes back to ``pending`` — unless its attempts are
    already spent, in which case it is failed, so that a job which kills the
    worker every time cannot cycle forever.

    ``older_than`` must comfortably exceed the longest a real job takes, or a
    slow transcode will be requeued underneath itself. Handlers are
    idempotent, so the worst case is duplicated work, not corruption.

    This is the periodic backstop. The case it exists for is the *current*
    worker's in-process task dying without the loop noticing; a worker that has
    been restarted no longer waits for it, because
    :func:`requeue_orphans` runs at start-up and does not consult the clock.
    """
    cutoff = datetime.now(UTC) - older_than
    stale = (Job.status == JobStatus.RUNNING, Job.locked_at.is_not(None), Job.locked_at < cutoff)
    note = f"worker lock expired: no result within {older_than}"

    requeued, failed, cancelled = await _reclaim(session, stale, note)
    total = len(requeued) + len(failed) + len(cancelled)
    if total:
        log.warning(
            "requeued stale jobs",
            extra={"requeued": requeued, "failed": failed, "stopped": cancelled},
        )
    return total


async def clean_up_released(factory: SessionFactory, settings: Settings) -> int:
    """Run the stop cleanup for rows that ended ``cancelled`` without it.

    A row released with ``cancel``, or a stopped row a drain or a restart took
    off its worker, carries :data:`~arc.services.jobs.queue.CLEANUP_PENDING`:
    its run never got to clean up, so an episode may still say ``preparing``
    or a small copy ``queued``. The worker's stop watcher calls this every
    ``loop.RELEASED_CLEANUP_SECONDS`` (and at start-up). Each row is locked
    (``SKIP LOCKED``), still ``cancelled`` and still flagged, the type's cleanup
    runs with ``ctx.job.status`` ``cancelled``, and the flag is cleared in the
    same transaction — so it is idempotent, and two passes never run one
    cleanup twice. A cleanup that fails is logged and the flag cleared anyway:
    a broken cleanup retried every half-minute helps nobody, and the start-up
    sweeps still repair what is left. Returns how many rows were handled.
    """
    flagged = cast(ColumnElement[bool], Job.payload.has_key(CLEANUP_PENDING))
    async with factory() as session:
        ids = (
            await session.scalars(
                select(Job.id).where(Job.status == JobStatus.CANCELLED, flagged).order_by(Job.id)
            )
        ).all()
    clear = Job.payload.op("-", return_type=Job.payload.type)(CLEANUP_PENDING)
    handled = 0
    for job_id in ids:
        try:
            async with factory() as session:
                job = await session.scalar(
                    select(Job)
                    .where(Job.id == job_id, Job.status == JobStatus.CANCELLED, flagged)
                    .with_for_update(skip_locked=True)
                )
                if job is None:
                    continue
                # Detached, like every handler's ``ctx.job``; the row lock
                # stays with the transaction.
                session.expunge(job)
                cleanup = get_stop_handler(job.type)
                if cleanup is not None:
                    try:
                        async with session.begin_nested():
                            await cleanup(
                                JobContext(job=job, session=session, settings=settings, log=log)
                            )
                    except Exception:
                        log.exception(
                            "cleanup of a released job failed",
                            extra={"job_id": job.id, "type": job.type},
                        )
                await session.execute(update(Job).where(Job.id == job_id).values(payload=clear))
                await session.commit()
                handled += 1
                log.info(
                    "cleaned up after a released job",
                    extra={"job_id": job.id, "type": job.type},
                )
        except Exception:  # pragma: no cover - transient database trouble
            log.exception("could not clean up a released job", extra={"job_id": job_id})
    return handled


__all__ = [
    "BACKOFF_SECONDS",
    "MAX_BACKOFF",
    "MAX_BACKOFF_STEPS",
    "MAX_ERROR_CHARS",
    "ORPHAN_NOTE",
    "STOPPED_NOTE",
    "STOP_MESSAGE",
    "STOP_STANDS_NOTE",
    "RunKey",
    "StopRegistry",
    "backoff",
    "claim_one",
    "clean_up_released",
    "claim_statement",
    "format_error",
    "requeue_orphans",
    "requeue_stale",
    "run_job",
    "run_key",
    "stopped_note",
]
