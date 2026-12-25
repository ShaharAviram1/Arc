"""Job queue endpoints.

Enough to enqueue work and look at what happened to it — the M1 definition of
done ("a job enqueued from the API is executed by the worker") and the seed of
the admin queue view (FR-D3). The router is thin on purpose: everything it
does lives in :mod:`arc.services.jobs`.

Since M22 (FR-D6) it is full job control: stop, release and run now per job;
the per-type table (policy, pause, counts, last and next run); running a
recurring sweep by hand; and a stuck filter. What each type allows is
:mod:`arc.services.jobs.policy`, which this process can import (the handler
registry it cannot).
"""

from __future__ import annotations

import logging
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import ColumnElement, String, and_, column, delete, func, or_, select, true, values
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import defer

from arc.api.deps import AdminUser, JobId, SessionDep, SettingsDep, get_admin_user
from arc.models import (
    DEFAULT_MAX_ATTEMPTS,
    DEFAULT_PRIORITY,
    Job,
    JobStatus,
    JobTypePause,
    User,
)
from arc.services.jobs import (
    JobTransition,
    cancel_job,
    check_heartbeat,
    enqueue,
    find_active,
    heartbeat_at,
    retry_job,
)
from arc.services.jobs.heartbeat import read_schedule
from arc.services.jobs.policy import POLICIES, JobPolicy, policy_for
from arc.services.jobs.queue import (
    RELEASE_LATER,
    is_type_paused,
    releasable,
    release_job,
    release_opens_at,
    run_now,
    stop_job,
)

# Admin only, at the router: the queue is operational surface (FR-D3), and a
# route added here later must not be able to forget the check. Anonymous
# callers get 401, signed-in non-admins 403.
router = APIRouter(tags=["jobs"], dependencies=[Depends(get_admin_user)])

log = logging.getLogger(__name__)

MAX_LIMIT = 200

JOB_NOT_FOUND = "job not found"
TYPE_NOT_FOUND = "job type not found"
NOT_BY_HAND = "not a job that can be queued by hand"
NOT_RECURRING = "{type} is not a recurring task"
NOT_PAUSABLE = "{type} cannot be paused"

#: A running job holding its lock this long while the worker's heartbeat is
#: stale is "stuck" for the filter (FR-D6 item 8).
STUCK_LOCK_AGE = timedelta(minutes=30)

#: A job type in a path: the column is ``String(64)``.
JobType = Annotated[str, Path(min_length=1, max_length=64, description="A job type.")]


#: Bounds on what a caller may ask for. They are about keeping nonsense out of
#: the table, not about policy: an unbounded ``max_attempts`` makes a poison
#: job retry for years, and an unbounded ``priority`` is an integer-overflow
#: 500 rather than a 422.
MAX_ATTEMPTS_LIMIT = 20
MAX_PRIORITY = 1000

#: Job types whose *work* is the whole queue's, not one row's, are exactly the
#: recurring sweeps (:mod:`arc.services.jobs.policy`): a second one queued
#: beside the first would walk the same rows and find nothing, and two of them
#: running at once is two storms. The scheduler already dedupes them on the
#: type (``arc/worker.py``); a caller that omits ``dedupe_key`` gets the same
#: key here, so "press the button twice" and "the timer fired while a scan was
#: pending" behave identically. An explicit ``dedupe_key`` is left alone — a
#: caller that names one means it.


class JobCreate(BaseModel):
    """What a caller may set when queueing work."""

    #: A field the API does not know is a mistake worth reporting, not one to
    #: drop silently — a payload belongs under ``payload``.
    model_config = ConfigDict(extra="forbid")

    # Since M22 ``type`` must be one the policy table allows by hand (the
    # recurring sweeps, ``noop``, ``fail_once``; decision 14): anything else —
    # a deletion, a MyAnimeList write, a typo — is a 422 from the route.
    type: str = Field(min_length=1, max_length=64)
    payload: dict[str, Any] | None = None
    priority: int = Field(default=DEFAULT_PRIORITY, ge=0, le=MAX_PRIORITY)
    run_after: datetime | None = None
    max_attempts: int = Field(default=DEFAULT_MAX_ATTEMPTS, ge=1, le=MAX_ATTEMPTS_LIMIT)
    #: When set, a pending/running job of the same type with the same key is
    #: returned instead of a second row being created.
    dedupe_key: str | None = None


class JobOut(BaseModel):
    """A job row as the API renders it."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    type: str
    payload: dict[str, Any]
    status: JobStatus
    priority: int
    attempts: int
    max_attempts: int
    run_after: datetime
    locked_by: str | None
    locked_at: datetime | None
    last_error: str | None
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None
    #: M22 (FR-D6): a pending stop, and who asked.
    stop_requested_at: datetime | None
    stop_requested_by: int | None
    #: M22 T12b: the asking admin's address, so the page needs no user lookup;
    #: null when nobody asked or the account is gone.
    stop_requested_by_email: str | None = None
    #: M22 T12b: whether ``POST /api/jobs/{id}/release`` would accept it now —
    #: the same :func:`~arc.services.jobs.queue.releasable` the route checks.
    releasable: bool = False
    #: When an unanswered stop opens Release (stop + 60 s); null when no stop
    #: is pending on a running job.
    release_opens_at: datetime | None = None


class JobDetailOut(JobOut):
    """``GET /api/jobs/{id}``: a job row with its run's last log lines.

    Only here, never in a list: up to 4 KB a row is too much to page through.
    Kept for a run that did not end ``done`` or that logged a warning.
    """

    log_tail: str | None


class RecurringRunOut(JobOut):
    """``POST /api/jobs/recurring/{type}/run``: the row, and whether it is new.

    202 when a new row was queued; 200 with one of the flags when the sweep
    was already waiting (made due now) or already running (left alone).
    """

    already_queued: bool = False
    already_running: bool = False


class WorkerOut(BaseModel):
    """Whether anything is actually running the queue.

    A queue view without this is misleading in the one case that matters: a
    hundred pending jobs and a dead worker look exactly like a hundred pending
    jobs and a busy one. ``alive`` is the same decision the container
    healthcheck makes (``python -m arc.worker --check``), taken from the same
    file, so the page and Docker cannot disagree.
    """

    #: When the worker last beat, from the file's mtime. Null when it has
    #: never run, or when the API cannot see ``DATA_DIR``.
    heartbeat_at: datetime | None
    #: The beat is younger than three ticks (90 s).
    alive: bool


class JobSummaryOut(BaseModel):
    """``GET /api/jobs/summary`` — queue depths at a glance (FR-D3)."""

    #: Every ``JobStatus``, always present, zero where there is nothing.
    by_status: dict[str, int]
    #: Pending work by job type; the types with nothing waiting are absent,
    #: because the set of registered types lives in the worker process.
    by_type_pending: dict[str, int]
    worker: WorkerOut
    #: M22 (FR-D6): every paused job type, for the header chip.
    paused_types: list[str] = []


class RecurringOut(BaseModel):
    """When a recurring sweep runs and at what priority."""

    priority: int
    schedule: str


class LastRunOut(BaseModel):
    """The newest finished (``done`` or ``failed``) row of a type."""

    status: JobStatus
    finished_at: datetime | None


class JobTypeOut(BaseModel):
    """``GET /api/jobs/types`` — one job type's policy and state (FR-D6)."""

    type: str
    label: str
    group: str
    stop: Literal["interrupt", "never"]
    stop_reason: str | None
    stop_cleanup: str | None
    pausable: bool
    pause_warning: str | None
    pause_refusal: str | None
    recurring: RecurringOut | None
    manual_enqueue: bool
    #: The release dialog's warning: the duplicate-run risk for every type,
    #: and for a ``never`` type first that the old run may finish outside Arc.
    release_warning: str
    paused: bool
    paused_at: datetime | None
    pending: int
    running: int
    last_run: LastRunOut | None
    #: From the worker's ``worker.schedule.json``; null when unknown.
    next_run_at: datetime | None


async def _render[Out: JobOut](
    session: SessionDep,
    settings: SettingsDep,
    jobs: Sequence[Job],
    model: type[Out],
) -> list[Out]:
    """The rows as the API sends them, with the per-row fields the table needs.

    ``releasable`` is :func:`releasable` itself against the heartbeat as this
    request sees it, so the page and the release route cannot disagree except
    across the time between the two requests (the route checks again). One
    lookup answers every stopping admin's address.
    """
    stale = not check_heartbeat(settings)
    now = datetime.now(UTC)
    asked_by = {job.stop_requested_by for job in jobs if job.stop_requested_by is not None}
    emails: dict[int, str] = {}
    if asked_by:
        rows = await session.execute(select(User.id, User.email).where(User.id.in_(asked_by)))
        emails = {user_id: email for user_id, email in rows.tuples().all()}
    return [
        model.model_validate(job).model_copy(
            update={
                "stop_requested_by_email": (
                    None if job.stop_requested_by is None else emails.get(job.stop_requested_by)
                ),
                "releasable": releasable(job, heartbeat_stale=stale, now=now),
                "release_opens_at": release_opens_at(job),
            }
        )
        for job in jobs
    ]


async def _one(session: SessionDep, settings: SettingsDep, job: Job) -> JobOut:
    return (await _render(session, settings, [job], JobOut))[0]


class ReleaseIn(BaseModel):
    """``POST /api/jobs/{id}/release``: what becomes of the job."""

    model_config = ConfigDict(extra="forbid")

    then: Literal["requeue", "cancel"]


@router.post(
    "/api/jobs",
    response_model=JobOut,
    status_code=status.HTTP_201_CREATED,
    summary="Enqueue a job (201, or 200 for a dedupe hit)",
)
async def create_job(
    body: JobCreate, session: SessionDep, settings: SettingsDep, response: Response
) -> JobOut:
    policy = policy_for(body.type)
    if not policy.manual_enqueue:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=NOT_BY_HAND)
    body = body.model_copy(
        update={
            "dedupe_key": body.dedupe_key or (body.type if policy.recurring is not None else None)
        }
    )
    if body.dedupe_key is not None:
        # Look first, so a dedupe hit can answer 200: nothing was created, and
        # 201 would tell the caller a row exists that it did not cause. The
        # extra SELECT costs one indexed lookup, only on the dedupe path.
        existing = await find_active(session, body.type, body.dedupe_key)
        if existing is not None:
            response.status_code = status.HTTP_200_OK
            return await _one(session, settings, existing)

    job = await enqueue(
        session,
        body.type,
        body.payload,
        priority=body.priority,
        run_after=body.run_after,
        max_attempts=body.max_attempts,
        dedupe_key=body.dedupe_key,
    )
    await session.commit()
    return await _one(session, settings, job)


@router.get("/api/jobs", response_model=list[JobOut], summary="List jobs, newest first")
async def list_jobs(
    session: SessionDep,
    settings: SettingsDep,
    job_status: Annotated[JobStatus | None, Query(alias="status")] = None,
    type: Annotated[str | None, Query(max_length=64)] = None,
    limit: Annotated[int, Query(ge=1, le=MAX_LIMIT)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
    stuck: bool = False,
) -> list[JobOut]:
    """Newest first, filtered and paged for the admin queue view (FR-D3).

    ``id`` descending is the order, not ``created_at``: the ids are a sequence,
    so it is the same order without a second index, and it is *total* — two
    jobs enqueued in one transaction share a timestamp and would page
    unstably under it, which is how a row appears twice in an offset listing.

    ``stuck=1`` (M22, FR-D6): running with a stop pending, or holding its lock
    for over 30 minutes while the worker's heartbeat is stale.
    """
    statement = (
        select(Job).options(defer(Job.log_tail)).order_by(Job.id.desc()).limit(limit).offset(offset)
    )
    if job_status is not None:
        statement = statement.where(Job.status == job_status)
    if type is not None:
        statement = statement.where(Job.type == type)
    if stuck:
        reasons: list[ColumnElement[bool]] = [Job.stop_requested_at.is_not(None)]
        if not check_heartbeat(settings):
            reasons.append(
                and_(
                    Job.locked_at.is_not(None),
                    Job.locked_at < datetime.now(UTC) - STUCK_LOCK_AGE,
                )
            )
        statement = statement.where(Job.status == JobStatus.RUNNING, or_(*reasons))
    return await _render(session, settings, (await session.scalars(statement)).all(), JobOut)


@router.get(
    "/api/jobs/summary",
    response_model=JobSummaryOut,
    summary="Queue depths and whether a worker is alive (admin, FR-D3)",
)
async def summary(session: SessionDep, settings: SettingsDep) -> JobSummaryOut:
    """Two ``GROUP BY``s and one ``stat``.

    Declared before ``/api/jobs/{job_id}`` on purpose: routes match in order,
    and after it ``summary`` would be an id that fails to parse.
    """
    status_rows = await session.execute(select(Job.status, func.count()).group_by(Job.status))
    counted = {row_status: count for row_status, count in status_rows.all()}
    type_rows = await session.execute(
        select(Job.type, func.count()).where(Job.status == JobStatus.PENDING).group_by(Job.type)
    )
    beat = heartbeat_at(settings)
    paused = (await session.scalars(select(JobTypePause.type).order_by(JobTypePause.type))).all()
    return JobSummaryOut(
        # Every status, always, so the client renders five figures rather than
        # however many happen to be non-zero this minute.
        by_status={member.value: counted.get(member, 0) for member in JobStatus},
        by_type_pending={job_type: count for job_type, count in sorted(type_rows.all())},
        worker=WorkerOut(heartbeat_at=beat, alive=check_heartbeat(settings)),
        paused_types=list(paused),
    )


def _type_out(
    policy: JobPolicy,
    *,
    paused_at: datetime | None,
    counts: dict[tuple[str, JobStatus], int],
    last: dict[str, LastRunOut],
    schedule: dict[str, datetime],
) -> JobTypeOut:
    recurring = policy.recurring
    return JobTypeOut(
        type=policy.type,
        label=policy.label,
        group=policy.group,
        stop=policy.stop,
        stop_reason=policy.stop_reason,
        stop_cleanup=policy.stop_cleanup,
        pausable=policy.pausable,
        pause_warning=policy.pause_warning,
        pause_refusal=policy.pause_refusal,
        recurring=(
            RecurringOut(priority=recurring.priority, schedule=recurring.schedule)
            if recurring is not None
            else None
        ),
        manual_enqueue=policy.manual_enqueue,
        release_warning=policy.release_warning,
        paused=paused_at is not None,
        paused_at=paused_at,
        pending=counts.get((policy.type, JobStatus.PENDING), 0),
        running=counts.get((policy.type, JobStatus.RUNNING), 0),
        last_run=last.get(policy.type),
        next_run_at=schedule.get(policy.type) if recurring is not None else None,
    )


@router.get(
    "/api/jobs/types",
    response_model=list[JobTypeOut],
    summary="Every job type: its policy, pause, counts, last and next run (admin, FR-D6)",
)
async def job_types(session: SessionDep, settings: SettingsDep) -> list[JobTypeOut]:
    """Two small reads, one probe per type, and one file.

    The last run is a ``LATERAL … LIMIT 1`` per known type, which
    ``ix_jobs_type_last_run`` answers with one index probe each however long
    the queue's history grows. Declared before ``/api/jobs/{job_id}``, like
    the summary.
    """
    pauses = {
        row.type: row.paused_at for row in (await session.scalars(select(JobTypePause))).all()
    }
    count_rows = await session.execute(
        select(Job.type, Job.status, func.count())
        .where(Job.status.in_((JobStatus.PENDING, JobStatus.RUNNING)))
        .group_by(Job.type, Job.status)
    )
    counts = {(job_type, row_status): n for job_type, row_status, n in count_rows.all()}
    known = values(column("type", String(64)), name="known").data(
        [(job_type,) for job_type in POLICIES]
    )
    latest = (
        select(Job.status, Job.finished_at)
        .where(Job.type == known.c.type, Job.status.in_((JobStatus.DONE, JobStatus.FAILED)))
        .order_by(Job.finished_at.desc().nulls_last(), Job.id.desc())
        .limit(1)
        .lateral("latest")
    )
    last_rows = await session.execute(
        select(known.c.type, latest.c.status, latest.c.finished_at).select_from(
            known.join(latest, true())
        )
    )
    last = {
        job_type: LastRunOut(status=row_status, finished_at=finished)
        for job_type, row_status, finished in last_rows.all()
    }
    schedule = read_schedule(settings)
    return [
        _type_out(
            policy, paused_at=pauses.get(policy.type), counts=counts, last=last, schedule=schedule
        )
        for policy in POLICIES.values()
    ]


def _known_policy(job_type: str) -> JobPolicy:
    policy = POLICIES.get(job_type)
    if policy is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=TYPE_NOT_FOUND)
    return policy


@router.put(
    "/api/jobs/types/{job_type}/pause",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Pause a job type: no new job of it starts (admin, FR-D6)",
    responses={404: {"description": TYPE_NOT_FOUND}, 409: {"description": "not pausable"}},
)
async def pause_type(job_type: JobType, session: SessionDep, admin: AdminUser) -> None:
    """Idempotent: pausing a paused type keeps the first pause's time and author."""
    policy = _known_policy(job_type)
    if not policy.pausable:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=policy.pause_refusal or NOT_PAUSABLE.format(type=job_type),
        )
    await session.execute(
        insert(JobTypePause)
        .values(type=job_type, paused_at=datetime.now(UTC), paused_by=admin.id)
        .on_conflict_do_nothing(index_elements=[JobTypePause.type])
    )
    await session.commit()
    log.warning("job type paused by an admin", extra={"type": job_type, "by": admin.id})


@router.delete(
    "/api/jobs/types/{job_type}/pause",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Unpause a job type (admin, FR-D6)",
    responses={404: {"description": TYPE_NOT_FOUND}},
)
async def unpause_type(job_type: JobType, session: SessionDep, admin: AdminUser) -> None:
    """Idempotent: unpausing a type that is not paused changes nothing."""
    _known_policy(job_type)
    await session.execute(delete(JobTypePause).where(JobTypePause.type == job_type))
    await session.commit()
    log.info("job type unpaused by an admin", extra={"type": job_type, "by": admin.id})


@router.post(
    "/api/jobs/recurring/{job_type}/run",
    response_model=RecurringRunOut,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Run a recurring task now, deduplicated with a waiting one (admin, FR-D6)",
    responses={
        200: {"description": "already queued (made due now) or already running"},
        404: {"description": TYPE_NOT_FOUND},
        409: {"description": "not runnable"},
    },
)
async def run_recurring(
    job_type: JobType,
    session: SessionDep,
    settings: SettingsDep,
    admin: AdminUser,
    response: Response,
) -> RecurringRunOut:
    """Exactly the row the scheduler queues — same type, priority and dedupe key —
    made due now. It changes when the sweep runs, never what it does.

    202 only when a new row was queued. One already waiting is made due now
    and answered 200 with ``already_queued``; one already running is left
    alone and answered 200 with ``already_running``.
    """
    policy = _known_policy(job_type)
    if policy.recurring is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=NOT_RECURRING.format(type=job_type)
        )
    if await is_type_paused(session, job_type):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"{job_type} is paused; unpause it to run this task.",
        )
    existing = await find_active(session, job_type, job_type)
    job = existing or await enqueue(
        session, job_type, priority=policy.recurring.priority, dedupe_key=job_type
    )
    if job.status is JobStatus.PENDING:
        try:
            await run_now(session, job)
        except JobTransition as exc:
            await session.rollback()
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    await session.commit()
    if existing is not None:
        response.status_code = status.HTTP_200_OK
    log.info(
        "recurring task run by an admin",
        extra={"type": job_type, "job_id": job.id, "by": admin.id, "new": existing is None},
    )
    out = (await _render(session, settings, [job], RecurringRunOut))[0]
    return out.model_copy(
        update={
            "already_queued": existing is not None and job.status is JobStatus.PENDING,
            "already_running": existing is not None and job.status is JobStatus.RUNNING,
        }
    )


@router.get(
    "/api/jobs/{job_id}", response_model=JobDetailOut, summary="One job, with its last log lines"
)
async def get_job(job_id: JobId, session: SessionDep, settings: SettingsDep) -> JobDetailOut:
    job = await session.get(Job, job_id)
    if job is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=JOB_NOT_FOUND)
    return (await _render(session, settings, [job], JobDetailOut))[0]


async def _transition(
    job_id: int, session: SessionDep, settings: SettingsDep, retry: bool
) -> JobOut:
    """Shared body of the two buttons: load, transition, commit, or 409."""
    job = await session.get(Job, job_id)
    if job is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=JOB_NOT_FOUND)
    was = job.status
    try:
        await (retry_job(session, job) if retry else cancel_job(session, job))
    except JobTransition as exc:
        await session.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    await session.commit()
    log.info(
        "job retried by an admin" if retry else "job cancelled by an admin",
        extra={"job_id": job.id, "type": job.type, "was": was.value},
    )
    return await _one(session, settings, job)


@router.post(
    "/api/jobs/{job_id}/retry",
    response_model=JobOut,
    summary="Queue a failed or cancelled job again (admin, FR-D3)",
    responses={404: {"description": JOB_NOT_FOUND}, 409: {"description": "wrong status"}},
)
async def retry(job_id: JobId, session: SessionDep, settings: SettingsDep) -> JobOut:
    """200, not 202: nothing was enqueued — an existing row is due again."""
    return await _transition(job_id, session, settings, retry=True)


async def _load(job_id: int, session: SessionDep) -> Job:
    job = await session.get(Job, job_id)
    if job is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=JOB_NOT_FOUND)
    return job


@router.post(
    "/api/jobs/{job_id}/stop",
    response_model=JobOut,
    summary="Stop a job: cancel a pending one, interrupt a running one (admin, FR-D6)",
    responses={
        202: {"description": "the worker was asked to stop it", "model": JobOut},
        404: {"description": JOB_NOT_FOUND},
        409: {
            "description": "not running, or its type is never interrupted "
            "(the request is then kept, for release)"
        },
    },
)
async def stop(
    job_id: JobId,
    session: SessionDep,
    settings: SettingsDep,
    admin: AdminUser,
    response: Response,
) -> JobOut:
    """200 for a pending job (cancelled now), 202 for a running one (asked).

    A running job of a ``never`` type is not interrupted: 409 with the reason —
    but the request is kept, so the job may be released once it has gone
    unanswered for 60 s.
    """
    job = await _load(job_id, session)
    policy = policy_for(job.type)
    refusal = policy.stop_reason if policy.stop == "never" else None
    try:
        outcome = await stop_job(session, job, by=admin, refusal=refusal)
    except JobTransition as exc:
        await session.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    await session.commit()
    if outcome == "recorded":
        log.warning(
            "job stop recorded but not delivered: its type is never interrupted",
            extra={"job_id": job.id, "type": job.type, "by": admin.id},
        )
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=f"{refusal}{RELEASE_LATER}"
        )
    if outcome == "requested":
        response.status_code = status.HTTP_202_ACCEPTED
    log.warning(
        "job stop requested by an admin" if outcome == "requested" else "job cancelled by an admin",
        extra={"job_id": job.id, "type": job.type, "by": admin.id},
    )
    return await _one(session, settings, job)


@router.post(
    "/api/jobs/{job_id}/release",
    response_model=JobOut,
    summary="Release a stuck running job: requeue or cancel it (admin, FR-D6)",
    responses={404: {"description": JOB_NOT_FOUND}, 409: {"description": "not releasable"}},
)
async def release(
    job_id: JobId, body: ReleaseIn, session: SessionDep, settings: SettingsDep, admin: AdminUser
) -> JobOut:
    """Only once the worker's heartbeat is stale or a stop has gone unanswered 60 s."""
    job = await _load(job_id, session)
    try:
        await release_job(
            session,
            job,
            body.then,
            by=admin,
            heartbeat_stale=not check_heartbeat(settings),
        )
    except JobTransition as exc:
        await session.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    await session.commit()
    log.warning(
        "job released by an admin",
        extra={"job_id": job.id, "type": job.type, "then": body.then, "by": admin.id},
    )
    return await _one(session, settings, job)


@router.post(
    "/api/jobs/{job_id}/run-now",
    response_model=JobOut,
    summary="Make a pending job due now, at the front of its priority (admin, FR-D6)",
    responses={404: {"description": JOB_NOT_FOUND}, 409: {"description": "not pending, or paused"}},
)
async def run_now_route(
    job_id: JobId, session: SessionDep, settings: SettingsDep, admin: AdminUser
) -> JobOut:
    job = await _load(job_id, session)
    try:
        await run_now(session, job)
    except JobTransition as exc:
        await session.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    await session.commit()
    log.info("job run now by an admin", extra={"job_id": job.id, "type": job.type, "by": admin.id})
    return await _one(session, settings, job)


@router.post(
    "/api/jobs/{job_id}/cancel",
    response_model=JobOut,
    summary="Take a pending job off the queue (admin, FR-D3)",
    responses={404: {"description": JOB_NOT_FOUND}, 409: {"description": "wrong status"}},
)
async def cancel(job_id: JobId, session: SessionDep, settings: SettingsDep) -> JobOut:
    return await _transition(job_id, session, settings, retry=False)
