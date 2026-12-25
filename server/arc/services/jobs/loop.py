"""The worker's claim loop.

One coroutine claims jobs one at a time and hands each to a task; a semaphore
caps how many run at once. Claiming is deliberately serial — the claim is a
single short transaction, and running two of them concurrently would buy
nothing but contention.

**A job type whose in-process cap is full is not claimed at all.** Some work is
capped below ``WORKER_CONCURRENCY`` by something outside the queue — one
``MAX_TRANSCODES`` ffmpeg on a two-vCPU host — and a claim the executing side
cannot serve is worse than no claim: the job takes a concurrency slot, parks on
the media semaphore and holds the slot for the length of the encode ahead of
it. So the loop counts what it is running by type, adds those counts up per
capped *group* (``transcode`` and ``offline_encode`` share one), and asks
:func:`~arc.services.jobs.runner.claim_one` to skip the types that are at their
cap (:func:`process_caps`), which hands the free slot to the best *other* job.
Ordering is untouched: nothing is reprioritised, and a skipped type is claimed
in its usual place the moment a slot frees.

Shutdown is cooperative: setting ``stop`` stops the claiming, in-flight jobs
are given ``WORKER_DRAIN_TIMEOUT`` seconds to finish, and anything still
running after that is cancelled. A cancelled job is put straight back to
``pending`` on the way out, so it is picked up by the next worker rather than
waiting for a sweep.

That timeout is therefore a deployment figure as much as a runtime one: it
must fit inside the ``stop_grace_period`` Compose gives the container
(deploy/docker-compose.yml), or Docker's ``SIGKILL`` arrives first and none of
this runs. What covers the case none of it can cover — a worker killed
outright — is
:func:`arc.services.jobs.runner.requeue_orphans`, which the next worker runs
at start-up and which does not wait for a lock to age.

**An admin's stop** (M22, FR-D6) is the other way a running job ends early.
:func:`_watch_stops` runs beside the claim loop and, every
:data:`STOP_POLL_SECONDS` while anything is in flight, asks the table which of
this worker's jobs have a stop requested; each new one is handed to the
:class:`~arc.services.jobs.runner.StopRegistry`, which cancels its handler —
matched on the run (job id *and* claim time), so a stop meant for one run of a
row never reaches an older or newer run of it. The registry and the drain
never share a set: a stopped job ends ``cancelled``, a drained one goes back to
``pending`` — unless an admin had asked to stop it, in which case the drain
ends it ``cancelled`` too, and marks it for its cleanup.

The same watcher runs, every :data:`RELEASED_CLEANUP_SECONDS` and once at
start-up, :func:`~arc.services.jobs.runner.clean_up_released`: the stop
cleanup for rows an admin released with ``cancel``, whose own run never got to
clean up.
"""

from __future__ import annotations

import asyncio
import logging
from collections import Counter
from contextlib import suppress
from datetime import UTC, datetime
from time import monotonic
from typing import Final

from sqlalchemy import select, update

from arc.config import Settings
from arc.db import SessionFactory
from arc.models import Job, JobStatus
from arc.services.jobs.queue import with_cleanup_pending
from arc.services.jobs.runner import (
    StopRegistry,
    claim_one,
    clean_up_released,
    run_job,
)
from arc.services.media.names import ENCODE_TYPES, LIVE_TYPES, REMUX_TYPES

log = logging.getLogger("arc.worker")

#: How often the worker asks whether an admin has stopped one of its jobs
#: (FR-D6: "notices within a few seconds"). One indexed lookup by primary key,
#: and only while something is running.
STOP_POLL_SECONDS: Final[float] = 2.0

#: How often the worker runs the stop cleanup for released rows. A released
#: prepare job's episode stays ``preparing`` (Retry hidden) until it does.
RELEASED_CLEANUP_SECONDS: Final[float] = 30.0

#: What a drained job an admin had asked to stop is left saying.
DRAINED_STOP_NOTE: Final[str] = (
    "Stopped by an admin; the worker shut down before it could answer the stop"
)


def process_caps(settings: Settings) -> dict[frozenset[str], int]:
    """Groups of job types capped *together* inside one worker process.

    ``WORKER_CONCURRENCY`` is how many jobs the queue side runs at once;
    ``MAX_TRANSCODES`` is how many ffmpegs the host's cores can stand, and it is
    normally the smaller number. On 2026-09-18 production had them at 2 and 1:
    the two lowest priorities in the queue were both transcodes, both were
    claimed, one encoded and the other sat in the second slot for 25 minutes
    parked on the media semaphore — so ``compute_wants``, ``mal_push``,
    ``poll_qbit`` and ``search_release`` waited out an encode. The queue was
    behaving exactly as designed; the mistake was claiming work the encoder
    could not start.

    A **group** rather than a type since M19 (2026-10-05): the small offline
    copy (``offline_encode``) is a whole-episode ffmpeg too, and two caps of
    ``MAX_TRANSCODES`` each would put twice the encoders on the host's cores.
    So ``transcode`` and ``offline_encode`` count against one number between
    them, and take the same semaphore (:func:`~arc.services.media.transcode.
    transcode_semaphore`). Which of the two goes first is the queue's ordinary
    priority order: every transcode sorts in front of every copy
    (:mod:`arc.services.media.names`).

    And the **remux** has a group of its own since M20 (``MAX_REMUXES``): it
    copies the video and is seconds of one core, so it must neither count
    against the encoders nor wait behind them. A remux is claimed while the
    encode group is full; that is what lets an episode become playable in
    under a minute on a host that is busy making trip copies.

    The **live remux** (M20 T6) has a third group, ``MAX_LIVE_REMUXES``: it
    runs for as long as its download, and in either of the other groups it
    would hold a slot for half an hour.
    """
    return {
        ENCODE_TYPES: settings.max_transcodes,
        REMUX_TYPES: settings.max_remuxes,
        LIVE_TYPES: settings.max_live_remuxes,
    }


def full_types(caps: dict[frozenset[str], int], running: Counter[str]) -> frozenset[str]:
    """Every job type whose group is at its cap, given what is running."""
    full: set[str] = set()
    for group, cap in caps.items():
        if sum(running[job_type] for job_type in group) >= cap:
            full |= group
    return frozenset(full)


async def _sleep_unless_stopped(stop: asyncio.Event, seconds: float) -> None:
    """Wait ``seconds``, returning early if ``stop`` is set meanwhile."""
    try:
        await asyncio.wait_for(stop.wait(), timeout=seconds)
    except TimeoutError:
        pass


async def _acquire_unless_stopped(
    semaphore: asyncio.Semaphore, stop: asyncio.Event, timeout: float
) -> bool:
    """Take a slot, giving up after ``timeout`` so ``stop`` is rechecked."""
    if stop.is_set():
        return False
    try:
        await asyncio.wait_for(semaphore.acquire(), timeout=timeout)
    except TimeoutError:
        return False
    return True


async def _run_one(
    job: Job,
    factory: SessionFactory,
    settings: Settings,
    semaphore: asyncio.Semaphore,
    running: Counter[str],
    stops: StopRegistry,
) -> None:
    """Run one job and give the slot — and its type's cap — back, whatever happens."""
    try:
        await run_job(job, factory, settings, stops)
    except Exception:  # pragma: no cover - run_job is written not to raise
        log.exception("job runner crashed", extra={"job_id": job.id, "type": job.type})
    finally:
        # Before the release, so that the next claim — which cannot run until
        # it has a slot — reads a count this job is no longer in.
        running[job.type] -= 1
        semaphore.release()


def _log_gate(full: frozenset[str], caps: dict[frozenset[str], int]) -> None:
    """Say once that a type has stopped being claimable, and once when it is again.

    Called only when the set changes, not on every poll: the gate can hold for
    the length of an encode, and a line a second for twenty minutes would bury
    everything else the worker has to say.
    """
    if full:
        log.info(
            "at the per-process cap; claiming other work until a slot frees",
            extra={
                "types": sorted(full),
                "caps": {
                    "+".join(sorted(group)): cap for group, cap in caps.items() if group & full
                },
            },
        )
    else:
        log.info("below the per-process cap; every job type is claimable again")


async def run_worker_loop(
    factory: SessionFactory,
    settings: Settings,
    stop: asyncio.Event,
    *,
    worker_id: str,
    concurrency: int,
    poll_interval: float = 1.0,
) -> None:
    """Claim and run jobs until ``stop`` is set, then drain and return."""
    semaphore = asyncio.Semaphore(concurrency)
    # Task → job id, so that the drain can name (and requeue) whatever it has
    # to cancel; a task alone does not say which row it was holding.
    in_flight: dict[asyncio.Task[None], int] = {}
    caps = process_caps(settings)
    # What this process is running, by type, and which types that already puts
    # at their cap. ``at_cap`` is remembered only so the gate is logged when it
    # closes and when it opens, rather than on every poll.
    running: Counter[str] = Counter()
    at_cap: frozenset[str] = frozenset()
    stops = StopRegistry()
    watcher = asyncio.create_task(_watch_stops(factory, settings, stops), name="watch-stops")
    try:
        while not stop.is_set():
            if not await _acquire_unless_stopped(semaphore, stop, poll_interval):
                continue

            # Asked again with the slot in hand: SIGTERM may have arrived while
            # this was waiting for one, and claiming a job after the signal
            # means starting work the drain is about to requeue. The shutdown
            # budget is small (``WORKER_DRAIN_TIMEOUT``, and Compose's
            # `stop_grace_period` behind it), so every job not started is one
            # the deploy need not interrupt.
            if stop.is_set():
                semaphore.release()
                break

            full = full_types(caps, running)
            if full != at_cap:
                _log_gate(full, caps)
                at_cap = full

            try:
                async with factory() as session:
                    job = await claim_one(session, worker_id, exclude_types=full)
            except Exception:  # pragma: no cover - transient database trouble
                semaphore.release()
                log.exception("claim failed", extra={"worker_id": worker_id})
                await _sleep_unless_stopped(stop, poll_interval)
                continue

            if job is None:
                semaphore.release()
                await _sleep_unless_stopped(stop, poll_interval)
                continue

            log.info(
                "job claimed",
                extra={"job_id": job.id, "type": job.type, "attempt": job.attempts},
            )

            running[job.type] += 1
            task = asyncio.create_task(
                _run_one(job, factory, settings, semaphore, running, stops),
                name=f"job-{job.id}",
            )
            in_flight[task] = job.id
            task.add_done_callback(lambda finished: in_flight.pop(finished, None))

        await _drain(in_flight, factory, settings.worker_drain_timeout)
    finally:
        # Whatever ended the loop — the drain, or an error escaping it — the
        # watcher ends with it rather than polling on behind a dead worker.
        watcher.cancel()
        with suppress(asyncio.CancelledError):
            await watcher


async def _watch_stops(factory: SessionFactory, settings: Settings, stops: StopRegistry) -> None:
    """Deliver admins' stops to this worker's running handlers (FR-D6).

    Runs until the worker loop ends (it keeps going through the drain, so a
    stop asked while the worker shuts down still ends ``cancelled``). Every
    :data:`STOP_POLL_SECONDS` it delivers stops (:func:`deliver_stops`); every
    :data:`RELEASED_CLEANUP_SECONDS`, and first thing, it runs the cleanup for
    released rows (:func:`~arc.services.jobs.runner.clean_up_released`).
    Database trouble is logged and the next poll tries again.
    """
    next_cleanup = 0.0
    while True:
        if monotonic() >= next_cleanup:
            try:
                await clean_up_released(factory, settings)
            except Exception:  # pragma: no cover - transient database trouble
                log.exception("could not clean up released jobs")
            next_cleanup = monotonic() + RELEASED_CLEANUP_SECONDS
        await asyncio.sleep(STOP_POLL_SECONDS)
        try:
            await deliver_stops(factory, stops)
        except Exception:  # pragma: no cover - transient database trouble
            log.exception("could not check for stop requests")


async def deliver_stops(factory: SessionFactory, stops: StopRegistry) -> int:
    """One poll: cancel each handler here whose row has a stop. Returns how many.

    Asks only about runs whose handler is running here and interruptible —
    the registry's ``handling`` — so a ``never`` type is never cancelled even
    though its row carries a request. The row's ``started_at`` must be the
    run's own: a row that was released and claimed again is a different run,
    and a stop asked of it is not delivered to the old one.
    """
    candidates = {key[0] for key in stops.handling if key not in stops.stopping}
    if not candidates:
        return 0
    async with factory() as session:
        asked = (
            await session.execute(
                select(Job.id, Job.started_at).where(
                    Job.id.in_(candidates),
                    Job.status == JobStatus.RUNNING,
                    Job.stop_requested_at.is_not(None),
                )
            )
        ).all()
    delivered = 0
    for job_id, started_at in asked:
        if stops.request(job_id, started_at):
            delivered += 1
            log.info("stopping a job at an admin's request", extra={"job_id": job_id})
    return delivered


async def _drain(
    in_flight: dict[asyncio.Task[None], int], factory: SessionFactory, timeout: float
) -> None:
    """Let running jobs finish, then cancel and requeue whatever is left."""
    pending = {task: job_id for task, job_id in in_flight.items() if not task.done()}
    if not pending:
        log.info("worker loop stopped", extra={"drained": 0})
        return

    log.info("draining jobs", extra={"in_flight": len(pending), "timeout_s": timeout})
    _, still_running = await asyncio.wait(set(pending), timeout=timeout)
    if still_running:
        cancelled = sorted(pending[task] for task in still_running)
        log.warning(
            "drain timed out, cancelling jobs",
            extra={"cancelled": len(still_running), "job_ids": cancelled},
        )
        for task in still_running:
            task.cancel()
        await asyncio.gather(*still_running, return_exceptions=True)
        await _requeue_cancelled(factory, cancelled)
    log.info("worker loop stopped", extra={"drained": len(pending)})


async def _requeue_cancelled(factory: SessionFactory, job_ids: list[int]) -> None:
    """Put jobs the drain had to cancel back on the queue, now rather than later.

    A cancelled handler never reaches the runner's status update, so its row
    would otherwise stay ``running``, locked by a process that has exited,
    until the stale sweep notices — ``WORKER_STALE_AFTER`` seconds of a job
    nobody is working on. Only rows still ``running`` are touched: one that
    finished between the ``cancel()`` and this update has already recorded its
    own outcome and must not be resurrected.

    The attempt spent on the interrupted run is not given back; that is the
    same bargain :func:`~arc.services.jobs.runner.requeue_stale` makes, and it
    is what stops a job that kills its worker from cycling forever.

    A row an admin had asked to stop is **not** requeued: it ends ``cancelled``
    and is marked for its stop cleanup, so a stop is never silently undone by a
    deploy.

    A short transaction of its own, and never fatal: the worker is on its way
    out, and the sweep remains the backstop if this cannot be written.
    """
    try:
        async with factory() as session:
            await session.execute(
                update(Job)
                .where(
                    Job.id.in_(job_ids),
                    Job.status == JobStatus.RUNNING,
                    Job.stop_requested_at.is_not(None),
                )
                .values(
                    status=JobStatus.CANCELLED,
                    locked_by=None,
                    locked_at=None,
                    finished_at=datetime.now(UTC),
                    last_error=DRAINED_STOP_NOTE,
                    payload=with_cleanup_pending(),
                )
            )
            await session.execute(
                update(Job)
                .where(Job.id.in_(job_ids), Job.status == JobStatus.RUNNING)
                .values(
                    status=JobStatus.PENDING,
                    locked_by=None,
                    locked_at=None,
                    run_after=datetime.now(UTC),
                    last_error="worker shut down before this job finished",
                )
            )
            await session.commit()
    except Exception:  # pragma: no cover - database trouble during shutdown
        log.exception("could not requeue cancelled jobs", extra={"job_ids": job_ids})
        return
    log.info("cancelled jobs returned to the queue", extra={"job_ids": job_ids})


__all__ = [
    "DRAINED_STOP_NOTE",
    "RELEASED_CLEANUP_SECONDS",
    "STOP_POLL_SECONDS",
    "deliver_stops",
    "full_types",
    "process_caps",
    "run_worker_loop",
]
