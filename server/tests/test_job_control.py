"""Full job control (M22 T4, spec FR-D6; architecture §2 "Job control").

Stop, release, run now, pause, the recurring panel, the enqueue allow-list,
the policy table and the log tail — each against the real test database, with
ffmpeg faked by the scripts in :mod:`tests.media_helpers` and qBittorrent and
Nyaa never reached.

``tests/test_jobs.py`` owns the queue mechanics and ``test_jobs_admin.py`` the
FR-D3 buttons; this file is only what M22 added on top.
"""

from __future__ import annotations

import asyncio
import importlib
import inspect
import logging
import os
import re
from collections.abc import AsyncIterator, Callable
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from httpx import AsyncClient
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncEngine

from arc import worker as worker_module
from arc.config import Settings
from arc.db import SessionFactory
from arc.main import create_app
from arc.models import (
    Episode,
    EpisodeState,
    Job,
    JobStatus,
    JobTypePause,
    MediaFile,
    OfflineCopy,
    OfflineCopyState,
    Rendition,
    ReviewState,
    Torrent,
    User,
    UserRole,
    Want,
)
from arc.services.acquisition import rules as acquisition_rules
from arc.services.acquisition.names import COMPUTE_WANTS, POLL_QBIT, SEARCH_RELEASE
from arc.services.jobs import enqueue
from arc.services.jobs import loop as loop_module
from arc.services.jobs import registry as job_registry
from arc.services.jobs.heartbeat import (
    HEARTBEAT_FILENAME,
    HEARTBEAT_STALE_AFTER,
    read_schedule,
    write_schedule,
)
from arc.services.jobs.logtail import (
    MAX_TAIL_BYTES,
    MAX_TAIL_LINES,
    REDACTED,
    TAIL,
    format_record,
)
from arc.services.jobs.logtail import begin as tail_begin
from arc.services.jobs.logtail import end as tail_end
from arc.services.jobs.policy import (
    DUPLICATE_RUN_WARNING,
    INTERRUPT,
    NEVER,
    NEVER_RELEASE_WARNING,
    POLICIES,
    policy_for,
    recurring_priority,
    recurring_types,
)
from arc.services.jobs.registry import JobContext, register, registered_types
from arc.services.jobs.runner import (
    StopRegistry,
    claim_one,
    clean_up_released,
    requeue_orphans,
    run_job,
    run_key,
)
from arc.services.media import live as live_module
from arc.services.media import offline as offline_module
from arc.services.media.jobs import STOPPED_REASON
from arc.services.media.live_serve import live_dir_for
from arc.services.media.names import (
    OFFLINE_ENCODE,
    REMUX_LIVE,
    STAGE_LIVE_REFUSED,
    enqueue_offline_encode,
    enqueue_transcode,
)
from arc.services.media.transcode import reset_semaphore
from tests.acquisition_helpers import (
    acquisition_settings,
    fake_free_space,
    make_anime,
    make_entry,
    make_episodes,
    make_user,
)
from tests.conftest import ADMIN_EMAIL, ADMIN_PASSWORD, add_user, api_transport, login
from tests.media_helpers import install_fake_ffmpeg

pytestmark = pytest.mark.pg

#: The module, not the function of the same name ``arc.services.media`` exports.
transcode_module = importlib.import_module("arc.services.media.transcode")
media_jobs_module = importlib.import_module("arc.services.media.jobs")

WORKER = "test-control:1"

#: An interruptible job type of the test's own: it waits until stopped.
STOPPABLE = "test_control_stoppable"
#: One that finishes at once.
QUICK = "test_control_quick"
#: One that logs a lot, for the log tail.
CHATTY = "test_control_chatty"
#: One that waits for the test to let it finish.
GATED = "test_control_gated"
#: One that swallows its stop and returns.
SWALLOWER = "test_control_swallower"

#: Per-test gate for :data:`GATED` (set by the test).
GATES: dict[str, asyncio.Event] = {}

#: What the stoppable type's cleanup saw, in order.
CLEANED: list[int] = []


async def _cleanup(ctx: JobContext) -> None:
    CLEANED.append(ctx.job.id)


@register(STOPPABLE, on_stop=_cleanup)
async def _stoppable(ctx: JobContext) -> None:
    await asyncio.sleep(30)


@register(QUICK)
async def _quick(ctx: JobContext) -> None:
    ctx.log.info("quick job ran", extra={"job_id": ctx.job.id})


@register(CHATTY)
async def _chatty(ctx: JobContext) -> None:
    for index in range(120):
        ctx.log.warning("chatty line %03d %s", index, "x" * 60)
    ctx.log.warning(
        "talking to a service",
        extra={
            "token": "tok-SECRET-1",
            "password": "pw-SECRET-2",
            "url": "https://api.test/v3/movie?api_key=key-SECRET-3&language=en",
        },
    )


@register(GATED)
async def _gated(ctx: JobContext) -> None:
    await GATES[GATED].wait()


@register(SWALLOWER)
async def _swallower(ctx: JobContext) -> None:
    try:
        await asyncio.sleep(30)
    except asyncio.CancelledError:
        ctx.log.info("swallowing a cancellation")
    # Must not be cancelled again by a stop that was already delivered.
    await asyncio.sleep(0.01)


@pytest.fixture(autouse=True)
def _test_policies(monkeypatch: pytest.MonkeyPatch) -> None:
    """The test types are interruptible like ``noop``; nothing else changes."""
    GATES[GATED] = asyncio.Event()
    for job_type in (STOPPABLE, QUICK, CHATTY, GATED, SWALLOWER):
        monkeypatch.setitem(POLICIES, job_type, replace(POLICIES["noop"], type=job_type))
    CLEANED.clear()
    reset_semaphore()


@pytest.fixture
def control_settings(settings: Settings, tmp_path: Path) -> Settings:
    """Settings with a ``DATA_DIR`` this test owns (heartbeat, schedule file)."""
    return settings.model_copy(update={"data_dir": tmp_path / "data"})


@pytest.fixture
def control_app(
    control_settings: Settings, pg_engine: AsyncEngine, api_factory: SessionFactory
) -> FastAPI:
    app = create_app(control_settings)
    app.state.engine = pg_engine
    app.state.session_factory = api_factory
    return app


@pytest.fixture
async def admin(control_app: FastAPI, api_factory: SessionFactory) -> AsyncIterator[AsyncClient]:
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    async with api_transport(control_app) as client:
        yield await login(client, ADMIN_EMAIL, ADMIN_PASSWORD)


def beat(settings: Settings, *, age_seconds: float = 0.0) -> None:
    path = settings.data_dir / HEARTBEAT_FILENAME
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("beat", encoding="utf-8")
    when = datetime.now(UTC).timestamp() - age_seconds
    os.utime(path, (when, when))


async def queued(
    factory: SessionFactory,
    job_type: str,
    payload: dict[str, Any] | None = None,
    *,
    priority: int = 100,
    run_after: datetime | None = None,
) -> int:
    async with factory() as session:
        job = await enqueue(session, job_type, payload, priority=priority, run_after=run_after)
        await session.commit()
        return job.id


async def claimed(factory: SessionFactory) -> Job:
    async with factory() as session:
        job = await claim_one(session, WORKER)
    assert job is not None, "nothing was claimable"
    return job


async def running_row(
    factory: SessionFactory,
    job_type: str,
    payload: dict[str, Any] | None = None,
    **values: Any,
) -> int:
    """A ``running`` row as a worker would have left it."""
    async with factory() as session:
        job = await enqueue(session, job_type, payload or {"episode_id": 1})
        now = datetime.now(UTC)
        job.status = JobStatus.RUNNING
        job.locked_by = WORKER
        job.locked_at = now
        job.started_at = now
        job.attempts = 1
        for name, value in values.items():
            setattr(job, name, value)
        await session.commit()
        return job.id


async def reload(factory: SessionFactory, job_id: int) -> Job:
    async with factory() as session:
        job = await session.get(Job, job_id)
        assert job is not None
        return job


async def wait_until(condition: Callable[[], Any], what: str, timeout: float = 10.0) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        result = condition()
        if inspect.isawaitable(result):
            result = await result
        if result:
            return
        await asyncio.sleep(0.02)
    raise AssertionError(f"timed out waiting for {what}")


async def wait_for_status(
    factory: SessionFactory, job_id: int, wanted: JobStatus, timeout: float = 10.0
) -> Job:
    async def reached() -> bool:
        return (await reload(factory, job_id)).status is wanted

    await wait_until(reached, f"job {job_id} to be {wanted.value}", timeout)
    return await reload(factory, job_id)


STOPPED_LINE = re.compile(
    r"^Stopped by an admin \(admin@arc\.test\) at \d{4}-\d\d-\d\d \d\d:\d\d UTC$"
)


# --- Stop ---------------------------------------------------------------------


async def test_stopping_a_running_interruptible_job_cancels_it_and_runs_its_cleanup(
    admin: AsyncClient,
    api_factory: SessionFactory,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The whole path: API → row → the worker's poll → cancel → cleanup → ``cancelled``."""
    monkeypatch.setattr(loop_module, "STOP_POLL_SECONDS", 0.05)
    job_id = await queued(api_factory, STOPPABLE)
    stop = asyncio.Event()
    worker = asyncio.create_task(
        loop_module.run_worker_loop(
            api_factory, settings, stop, worker_id=WORKER, concurrency=1, poll_interval=0.05
        )
    )
    try:
        await wait_for_status(api_factory, job_id, JobStatus.RUNNING)
        response = await admin.post(f"/api/jobs/{job_id}/stop")
        assert response.status_code == 202, response.text
        assert response.json()["stop_requested_at"] is not None

        job = await wait_for_status(api_factory, job_id, JobStatus.CANCELLED)
    finally:
        stop.set()
        await asyncio.wait_for(worker, timeout=5)

    assert job.last_error is not None and STOPPED_LINE.match(job.last_error), job.last_error
    assert CLEANED == [job_id]
    assert job.locked_by is None and job.finished_at is not None
    async with api_factory() as session:
        admin_id = await session.scalar(select(User.id).where(User.email == ADMIN_EMAIL))
    assert job.stop_requested_by == admin_id


def staging_dirs(root: Path, episode_id: int) -> list[Path]:
    return sorted(root.glob(f"{episode_id}.tmp-*"))


def encoding(marker: Path) -> bool:
    """Whether the fake ffmpeg's encode has started (it notes itself first).

    The staging directory is not that signal: ``transcode`` makes it before a
    progress write, the font and subtitle extractions and the libass check, so
    a stop that lands as soon as it appears can find no ffmpeg running at all.
    """
    return marker.exists() and "encode" in marker.read_text().split()


async def a_source_episode(
    factory: SessionFactory, settings: Settings, *, anilist_id: int, state: EpisodeState
) -> int:
    async with factory() as session:
        anime = await make_anime(session, anilist_id=anilist_id)
        episode = (await make_episodes(session, anime, 3))[-1]
        episode.state = state
        source = settings.downloads_dir / str(episode.id) / "[Group] Show - 03 [1080p].mkv"
        source.parent.mkdir(parents=True, exist_ok=True)
        source.write_bytes(b"not really a video")
        session.add(
            MediaFile(
                episode_id=episode.id,
                path=str(source),
                size=source.stat().st_size,
                review_state=ReviewState.AUTO,
            )
        )
        await session.commit()
        return episode.id


async def test_a_transcode_stopped_mid_encode_kills_ffmpeg_fails_the_episode_and_retries(
    admin: AsyncClient,
    api_factory: SessionFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = acquisition_settings(tmp_path)
    marker = tmp_path / "ffmpeg-calls"
    install_fake_ffmpeg(tmp_path / "slow", monkeypatch, segments=400, sleep=0.05, marker=marker)
    killed: list[int] = []
    kill_group = transcode_module._kill_group

    def spy(process: asyncio.subprocess.Process) -> None:
        killed.append(process.pid)
        kill_group(process)

    monkeypatch.setattr(transcode_module, "_kill_group", spy)
    episode_id = await a_source_episode(
        api_factory, settings, anilist_id=982001, state=EpisodeState.MATCHED
    )
    async with api_factory() as session:
        await enqueue_transcode(session, episode_id)
        await session.commit()

    job = await claimed(api_factory)
    stops = StopRegistry()
    running = asyncio.create_task(run_job(job, api_factory, settings, stops))
    await wait_until(lambda: encoding(marker), "the encode to start")

    response = await admin.post(f"/api/jobs/{job.id}/stop")
    assert response.status_code == 202, response.text
    assert stops.request(job.id, job.started_at), "the handler was interruptible"
    assert await asyncio.wait_for(running, timeout=10) is JobStatus.CANCELLED

    # ffmpeg's whole process group was killed, and the process is gone.
    assert len(killed) == 1
    with pytest.raises(ProcessLookupError):
        os.kill(killed[0], 0)
    assert staging_dirs(settings.renditions_dir, episode_id) == []
    row = await reload(api_factory, job.id)
    assert row.status is JobStatus.CANCELLED
    assert row.last_error is not None and STOPPED_LINE.match(row.last_error)
    assert row.payload["error_tail"] == STOPPED_REASON
    async with api_factory() as session:
        episode = await session.get(Episode, episode_id)
        assert episode is not None and episode.state is EpisodeState.FAILED

    # Retry runs it again from scratch, to a rendition.
    install_fake_ffmpeg(tmp_path / "fast", monkeypatch, segments=2)
    retried = await admin.post(f"/api/jobs/{job.id}/retry")
    assert retried.status_code == 200, retried.text
    again = await claimed(api_factory)
    assert again.id == job.id and again.stop_requested_at is None
    assert await run_job(again, api_factory, settings) is JobStatus.DONE
    async with api_factory() as session:
        episode = await session.get(Episode, episode_id)
        assert episode is not None and episode.state is EpisodeState.READY
        assert await session.scalar(select(Rendition).where(Rendition.episode_id == episode_id))


async def test_a_transcode_stopped_before_ffmpeg_starts_fails_the_episode_and_cleans_up(
    admin: AsyncClient,
    api_factory: SessionFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A stop between the staging directory and the encode: nothing to kill."""
    settings = acquisition_settings(tmp_path)
    marker = tmp_path / "ffmpeg-calls"
    install_fake_ffmpeg(tmp_path / "ffmpeg", monkeypatch, marker=marker)
    killed: list[int] = []
    kill_group = transcode_module._kill_group

    def spy(process: asyncio.subprocess.Process) -> None:
        killed.append(process.pid)
        kill_group(process)

    monkeypatch.setattr(transcode_module, "_kill_group", spy)
    # Held at the first step after the staging directory is made, before any
    # ffmpeg is started: the window a stop on a slow machine can land in.
    held = asyncio.Event()

    async def hold(*_: Any, **__: Any) -> int:
        held.set()
        await asyncio.Event().wait()
        raise AssertionError("never released")

    monkeypatch.setattr(transcode_module, "extract_fonts", hold)
    episode_id = await a_source_episode(
        api_factory, settings, anilist_id=982004, state=EpisodeState.MATCHED
    )
    async with api_factory() as session:
        await enqueue_transcode(session, episode_id)
        await session.commit()

    job = await claimed(api_factory)
    stops = StopRegistry()
    running = asyncio.create_task(run_job(job, api_factory, settings, stops))
    await asyncio.wait_for(held.wait(), timeout=10)
    assert staging_dirs(settings.renditions_dir, episode_id)

    assert (await admin.post(f"/api/jobs/{job.id}/stop")).status_code == 202
    assert stops.request(job.id, job.started_at)
    assert await asyncio.wait_for(running, timeout=10) is JobStatus.CANCELLED

    assert killed == []
    assert not marker.exists() or "encode" not in marker.read_text().split()
    assert staging_dirs(settings.renditions_dir, episode_id) == []
    row = await reload(api_factory, job.id)
    assert row.last_error is not None and STOPPED_LINE.match(row.last_error)
    assert row.payload["error_tail"] == STOPPED_REASON
    async with api_factory() as session:
        episode = await session.get(Episode, episode_id)
        assert episode is not None and episode.state is EpisodeState.FAILED


async def test_an_offline_encode_stop_marks_the_copy_failed_and_publishes_it(
    admin: AsyncClient,
    api_factory: SessionFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = acquisition_settings(tmp_path)
    marker = tmp_path / "ffmpeg-calls"
    install_fake_ffmpeg(tmp_path / "slow", monkeypatch, segments=400, sleep=0.05, marker=marker)
    published: list[OfflineCopyState] = []
    publish = offline_module.publish_copy

    def spy(session: Any, episode: Episode, copy: OfflineCopy) -> None:
        published.append(copy.state)
        publish(session, episode, copy)

    monkeypatch.setattr(offline_module, "publish_copy", spy)
    episode_id = await a_source_episode(
        api_factory, settings, anilist_id=982002, state=EpisodeState.READY
    )
    async with api_factory() as session:
        await enqueue_offline_encode(session, episode_id)
        await session.commit()

    job = await claimed(api_factory)
    assert job.type == OFFLINE_ENCODE
    stops = StopRegistry()
    running = asyncio.create_task(run_job(job, api_factory, settings, stops))
    await wait_until(lambda: encoding(marker), "the copy's encode to start")
    assert staging_dirs(settings.offline_dir, episode_id)

    assert (await admin.post(f"/api/jobs/{job.id}/stop")).status_code == 202
    assert stops.request(job.id, job.started_at)
    assert await asyncio.wait_for(running, timeout=10) is JobStatus.CANCELLED

    async with api_factory() as session:
        copy = await session.get(OfflineCopy, episode_id)
        assert copy is not None
        assert copy.state is OfflineCopyState.FAILED
        assert copy.error == STOPPED_REASON
    assert published[-1] is OfflineCopyState.FAILED, published
    assert staging_dirs(settings.offline_dir, episode_id) == []
    row = await reload(api_factory, job.id)
    assert row.last_error is not None and STOPPED_LINE.match(row.last_error)


async def test_a_stopped_live_remux_is_refused_and_its_directory_goes(
    api_factory: SessionFactory, tmp_path: Path
) -> None:
    """The cleanup on its own: the episode is left downloading."""
    settings = acquisition_settings(tmp_path)
    async with api_factory() as session:
        anime = await make_anime(session, anilist_id=982003)
        episode = (await make_episodes(session, anime, 1, state=EpisodeState.DOWNLOADING))[0]
        job = await enqueue(session, REMUX_LIVE, {"episode_id": episode.id, "stage": "remux"})
        await session.commit()
    directory = live_dir_for(settings, episode.id)
    directory.mkdir(parents=True)
    (directory / "video.m3u8").write_text("#EXTM3U\n")

    async with api_factory() as session:
        context = JobContext(
            job=job, session=session, settings=settings, log=logging.getLogger("t")
        )
        await live_module.on_live_stopped(context)
        await session.commit()

    assert not directory.exists()
    row = await reload(api_factory, job.id)
    assert row.payload["stage"] == STAGE_LIVE_REFUSED
    assert row.payload["reason"] == STOPPED_REASON
    async with api_factory() as session:
        reread = await session.get(Episode, episode.id)
        assert reread is not None and reread.state is EpisodeState.DOWNLOADING


@pytest.mark.parametrize("job_type", ["mal_push", SEARCH_RELEASE, "retention_sweep", POLL_QBIT])
async def test_stop_is_refused_for_a_type_that_is_never_interrupted_but_is_recorded(
    admin: AsyncClient, api_factory: SessionFactory, job_type: str
) -> None:
    """Refused (409, with the reason), never delivered — but kept, so the
    release clock starts."""
    job_id = await running_row(api_factory, job_type)

    response = await admin.post(f"/api/jobs/{job_id}/stop")

    assert response.status_code == 409, response.text
    assert response.json()["detail"] == (
        f"{POLICIES[job_type].stop_reason} You may release it if it has not finished in 60 s."
    )
    row = await reload(api_factory, job_id)
    assert row.status is JobStatus.RUNNING and row.stop_requested_at is not None


async def test_the_shutdown_drain_still_requeues_rather_than_cancels(
    api_factory: SessionFactory, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(loop_module, "STOP_POLL_SECONDS", 0.05)
    job_id = await queued(api_factory, STOPPABLE)
    stop = asyncio.Event()
    worker = asyncio.create_task(
        loop_module.run_worker_loop(
            api_factory,
            settings.model_copy(update={"worker_drain_timeout": 0.1}),
            stop,
            worker_id=WORKER,
            concurrency=1,
            poll_interval=0.05,
        )
    )
    await wait_for_status(api_factory, job_id, JobStatus.RUNNING)
    stop.set()
    await asyncio.wait_for(worker, timeout=5)

    row = await reload(api_factory, job_id)
    assert row.status is JobStatus.PENDING
    assert row.last_error == "worker shut down before this job finished"
    assert CLEANED == [], "a drain is not a stop: no stop cleanup"


async def test_stopping_a_pending_job_cancels_it(
    admin: AsyncClient, api_factory: SessionFactory
) -> None:
    job_id = await queued(api_factory, SEARCH_RELEASE, {"episode_id": 1})

    response = await admin.post(f"/api/jobs/{job_id}/stop")

    assert response.status_code == 200, response.text
    assert response.json()["status"] == "cancelled"
    assert (await reload(api_factory, job_id)).status is JobStatus.CANCELLED


async def test_a_stop_that_loses_the_race_to_completion_changes_nothing(
    admin: AsyncClient, api_factory: SessionFactory, settings: Settings
) -> None:
    """Finished first: the API refuses and the row stays ``done``; and a stop
    the worker would deliver after the handler returned is not delivered."""
    job_id = await queued(api_factory, QUICK)
    job = await claimed(api_factory)
    stops = StopRegistry()
    assert await run_job(job, api_factory, settings, stops) is JobStatus.DONE
    assert not stops.request(job_id, job.started_at), "the handler had already returned"

    response = await admin.post(f"/api/jobs/{job_id}/stop")

    assert response.status_code == 409, response.text
    row = await reload(api_factory, job_id)
    assert row.status is JobStatus.DONE
    assert row.stop_requested_at is None and row.last_error is None


async def test_an_outcome_is_not_written_over_a_released_row(
    api_factory: SessionFactory, settings: Settings
) -> None:
    """A run whose row was released (requeued) and claimed again by now must
    not record its outcome on the new run's row."""
    job_id = await queued(api_factory, QUICK)
    job = await claimed(api_factory)
    async with api_factory() as session:
        await session.execute(
            update(Job)
            .where(Job.id == job_id)
            .values(status=JobStatus.PENDING, locked_by=None, locked_at=None)
        )
        await session.commit()

    await run_job(job, api_factory, settings)

    assert (await reload(api_factory, job_id)).status is JobStatus.PENDING


# --- Release ------------------------------------------------------------------


async def test_release_is_refused_while_the_worker_is_alive_and_no_stop_is_overdue(
    admin: AsyncClient, api_factory: SessionFactory, control_settings: Settings
) -> None:
    beat(control_settings)
    fresh = await running_row(api_factory, "mal_push")
    asked_recently = await running_row(
        api_factory, QUICK, stop_requested_at=datetime.now(UTC) - timedelta(seconds=30)
    )

    for job_id in (fresh, asked_recently):
        response = await admin.post(f"/api/jobs/{job_id}/release", json={"then": "requeue"})
        assert response.status_code == 409, response.text
        assert (await reload(api_factory, job_id)).status is JobStatus.RUNNING


async def test_release_after_a_stop_unanswered_for_60_seconds_requeues(
    admin: AsyncClient, api_factory: SessionFactory, control_settings: Settings
) -> None:
    beat(control_settings)
    job_id = await running_row(
        api_factory, QUICK, stop_requested_at=datetime.now(UTC) - timedelta(seconds=61)
    )

    response = await admin.post(f"/api/jobs/{job_id}/release", json={"then": "requeue"})

    assert response.status_code == 200, response.text
    row = await reload(api_factory, job_id)
    assert row.status is JobStatus.PENDING
    assert row.locked_by is None and row.stop_requested_at is None
    assert row.last_error is not None and row.last_error.startswith(
        "Released by an admin (admin@arc.test)"
    )


async def test_release_with_a_stale_heartbeat_may_cancel_a_never_job(
    admin: AsyncClient, api_factory: SessionFactory, control_settings: Settings
) -> None:
    """The only way out for a stuck ``never`` job."""
    beat(control_settings, age_seconds=HEARTBEAT_STALE_AFTER + 30)
    job_id = await running_row(api_factory, SEARCH_RELEASE)

    response = await admin.post(f"/api/jobs/{job_id}/release", json={"then": "cancel"})

    assert response.status_code == 200, response.text
    row = await reload(api_factory, job_id)
    assert row.status is JobStatus.CANCELLED and row.finished_at is not None


def _listed(rows: list[dict[str, Any]], job_id: int) -> dict[str, Any]:
    return next(row for row in rows if row["id"] == job_id)


async def test_listed_rows_say_when_release_opens_by_the_release_rule(
    admin: AsyncClient, api_factory: SessionFactory, control_settings: Settings
) -> None:
    """``releasable`` flips 60 s after a stop, with the worker alive (M22 T12b)."""
    beat(control_settings)
    asked_at = datetime.now(UTC) - timedelta(seconds=30)
    young = await running_row(api_factory, QUICK, stop_requested_at=asked_at)
    old = await running_row(
        api_factory, QUICK, stop_requested_at=datetime.now(UTC) - timedelta(seconds=61)
    )
    unasked = await running_row(api_factory, QUICK)
    waiting = await queued(api_factory, QUICK)

    rows = (await admin.get("/api/jobs")).json()

    assert _listed(rows, young)["releasable"] is False
    opens = datetime.fromisoformat(_listed(rows, young)["release_opens_at"])
    assert abs((opens - (asked_at + timedelta(seconds=60))).total_seconds()) < 0.01
    assert _listed(rows, old)["releasable"] is True
    assert _listed(rows, unasked)["releasable"] is False
    assert _listed(rows, unasked)["release_opens_at"] is None
    assert _listed(rows, waiting)["releasable"] is False
    assert _listed(rows, waiting)["release_opens_at"] is None
    # The route agrees with the row it was shown.
    assert (
        await admin.post(f"/api/jobs/{young}/release", json={"then": "requeue"})
    ).status_code == 409
    assert (
        await admin.post(f"/api/jobs/{old}/release", json={"then": "requeue"})
    ).status_code == 200

    # The same row once its 60 s have passed.
    async with api_factory() as session:
        await session.execute(
            update(Job)
            .where(Job.id == young)
            .values(stop_requested_at=datetime.now(UTC) - timedelta(seconds=61))
        )
        await session.commit()
    detail = (await admin.get(f"/api/jobs/{young}")).json()
    assert detail["releasable"] is True


async def test_a_stale_heartbeat_makes_every_running_row_releasable(
    admin: AsyncClient, api_factory: SessionFactory, control_settings: Settings
) -> None:
    beat(control_settings, age_seconds=HEARTBEAT_STALE_AFTER + 30)
    running = await running_row(api_factory, SEARCH_RELEASE)
    waiting = await queued(api_factory, QUICK)

    rows = (await admin.get("/api/jobs")).json()

    assert _listed(rows, running)["releasable"] is True
    assert _listed(rows, running)["release_opens_at"] is None
    assert _listed(rows, waiting)["releasable"] is False

    beat(control_settings)
    rows = (await admin.get("/api/jobs")).json()
    assert _listed(rows, running)["releasable"] is False


async def test_a_stopped_row_names_the_admin_who_asked(
    admin: AsyncClient, api_factory: SessionFactory, control_settings: Settings
) -> None:
    beat(control_settings)
    job_id = await running_row(api_factory, QUICK)
    unasked = await running_row(api_factory, QUICK)

    response = await admin.post(f"/api/jobs/{job_id}/stop")

    assert response.status_code == 202, response.text
    assert response.json()["stop_requested_by_email"] == ADMIN_EMAIL
    assert response.json()["releasable"] is False
    rows = (await admin.get("/api/jobs")).json()
    assert _listed(rows, job_id)["stop_requested_by_email"] == ADMIN_EMAIL
    assert _listed(rows, unasked)["stop_requested_by_email"] is None
    assert (await admin.get(f"/api/jobs/{job_id}")).json()["stop_requested_by_email"] == (
        ADMIN_EMAIL
    )


async def test_every_type_carries_a_release_warning(admin: AsyncClient) -> None:
    rows = (await admin.get("/api/jobs/types")).json()

    assert rows, "the policy table is empty"
    for row in rows:
        assert row["release_warning"], row["type"]
        assert DUPLICATE_RUN_WARNING in row["release_warning"], row["type"]
        if row["stop"] == NEVER:
            assert row["release_warning"].startswith("The old run may still complete"), row["type"]
        else:
            assert row["release_warning"] == DUPLICATE_RUN_WARNING, row["type"]


async def test_release_takes_only_requeue_or_cancel(
    admin: AsyncClient, api_factory: SessionFactory
) -> None:
    job_id = await running_row(api_factory, QUICK)
    response = await admin.post(f"/api/jobs/{job_id}/release", json={"then": "delete"})
    assert response.status_code == 422


# --- Pause and run now --------------------------------------------------------


async def test_a_paused_type_is_not_claimed_while_others_are_and_a_running_one_finishes(
    admin: AsyncClient, api_factory: SessionFactory, settings: Settings
) -> None:
    assert (await admin.put(f"/api/jobs/types/{QUICK}/pause")).status_code == 204
    assert (await admin.put(f"/api/jobs/types/{QUICK}/pause")).status_code == 204, "idempotent"
    already_running = await claimed_after_enqueue_before_pause(api_factory)
    paused = await queued(api_factory, QUICK, priority=1)
    other = await queued(api_factory, "noop", priority=500)

    first = await claimed(api_factory)
    assert first.id == other, "the paused type is skipped, not waited for"
    async with api_factory() as session:
        assert await claim_one(session, WORKER) is None

    # A job of the type that was already running is not touched by the pause.
    assert await run_job(already_running, api_factory, settings) is JobStatus.DONE

    summary = await admin.get("/api/jobs/summary")
    assert summary.json()["paused_types"] == [QUICK]

    assert (await admin.delete(f"/api/jobs/types/{QUICK}/pause")).status_code == 204
    assert (await claimed(api_factory)).id == paused


async def claimed_after_enqueue_before_pause(factory: SessionFactory) -> Job:
    """A QUICK job that was claimed before the pause: insert it running directly."""
    job_id = await running_row(factory, QUICK)
    return await reload(factory, job_id)


async def test_pausing_refuses_a_type_that_may_not_be_paused_and_404s_an_unknown_one(
    admin: AsyncClient,
) -> None:
    refused = await admin.put("/api/jobs/types/qbit_cancel/pause")
    assert refused.status_code == 409
    assert refused.json()["detail"] == POLICIES["qbit_cancel"].pause_refusal
    assert (await admin.put("/api/jobs/types/no_such_type/pause")).status_code == 404
    assert (await admin.delete("/api/jobs/types/no_such_type/pause")).status_code == 404


async def test_run_now_makes_a_pending_job_due_at_the_front_and_refuses_a_paused_type(
    admin: AsyncClient, api_factory: SessionFactory
) -> None:
    later = datetime.now(UTC) + timedelta(hours=3)
    job_id = await queued(api_factory, "noop", priority=300, run_after=later)

    response = await admin.post(f"/api/jobs/{job_id}/run-now")

    assert response.status_code == 200, response.text
    row = await reload(api_factory, job_id)
    assert row.priority == 1 and row.run_after <= datetime.now(UTC)

    paused_id = await queued(api_factory, QUICK, run_after=later)
    assert (await admin.put(f"/api/jobs/types/{QUICK}/pause")).status_code == 204
    refused = await admin.post(f"/api/jobs/{paused_id}/run-now")
    assert refused.status_code == 409, refused.text
    assert (await reload(api_factory, paused_id)).run_after == later

    running = await running_row(api_factory, "noop")
    assert (await admin.post(f"/api/jobs/{running}/run-now")).status_code == 409


# --- Recurring tasks ----------------------------------------------------------


async def test_a_recurring_run_is_deduplicated_with_the_scheduled_one(
    admin: AsyncClient, api_factory: SessionFactory
) -> None:
    await worker_module._enqueue_sweep(
        api_factory, COMPUTE_WANTS, recurring_priority(COMPUTE_WANTS)
    )
    async with api_factory() as session:
        scheduled = await session.scalar(select(Job.id).where(Job.type == COMPUTE_WANTS))

    first = await admin.post(f"/api/jobs/recurring/{COMPUTE_WANTS}/run")
    second = await admin.post(f"/api/jobs/recurring/{COMPUTE_WANTS}/run")

    # Nothing new was queued: 200, and it says it was already waiting.
    assert first.status_code == second.status_code == 200, first.text
    assert first.json()["id"] == second.json()["id"] == scheduled
    assert first.json()["already_queued"] is True
    assert first.json()["already_running"] is False
    assert first.json()["priority"] == 1
    async with api_factory() as session:
        rows = (await session.scalars(select(Job).where(Job.type == COMPUTE_WANTS))).all()
    assert len(rows) == 1

    assert (await admin.post(f"/api/jobs/recurring/{SEARCH_RELEASE}/run")).status_code == 409
    assert (await admin.post("/api/jobs/recurring/no_such_type/run")).status_code == 404
    assert (await admin.put("/api/jobs/types/poll_qbit/pause")).status_code == 204
    assert (await admin.post("/api/jobs/recurring/poll_qbit/run")).status_code == 409


async def _wants_snapshot(factory: SessionFactory) -> tuple[Any, ...]:
    async with factory() as session:
        wants = (
            await session.execute(
                select(
                    Want.user_id, Want.episode_id, Want.drop_reason, Want.sample, Want.trip
                ).order_by(Want.user_id, Want.episode_id)
            )
        ).all()
        states = (
            await session.execute(select(Episode.id, Episode.state).order_by(Episode.id))
        ).all()
        searches = (
            await session.scalars(
                select(Job.payload["episode_id"].astext)
                .where(Job.type == SEARCH_RELEASE)
                .order_by(Job.id)
            )
        ).all()
    return tuple(map(tuple, wants)), tuple(map(tuple, states)), tuple(searches)


async def test_compute_wants_run_by_hand_computes_exactly_the_scheduled_rule(
    admin: AsyncClient,
    api_factory: SessionFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Run now changes when the sweep runs, never what it does (FR-D6 item 5)."""
    settings = acquisition_settings(tmp_path)
    fake_free_space(monkeypatch, acquisition_rules, 500 * 1024**3)
    async with api_factory() as session:
        anime = await make_anime(session, anilist_id=982010)
        await make_episodes(session, anime, 12, aired_through=12)
        user = await make_user(session, "wants-by-hand@arc.test")
        await make_entry(session, user, anime, progress=3)
        await session.commit()

    await worker_module._enqueue_sweep(
        api_factory, COMPUTE_WANTS, recurring_priority(COMPUTE_WANTS)
    )
    scheduled = await claimed(api_factory)
    assert await run_job(scheduled, api_factory, settings) is JobStatus.DONE
    by_schedule = await _wants_snapshot(api_factory)
    assert by_schedule[0], "the fixture produces wants"

    # Back to before: no wants, nothing searched, every episode unwanted.
    async with api_factory() as session:
        await session.execute(delete(Want))
        await session.execute(delete(Job).where(Job.type == SEARCH_RELEASE))
        await session.execute(update(Episode).values(state=EpisodeState.NOT_WANTED))
        await session.commit()

    response = await admin.post(f"/api/jobs/recurring/{COMPUTE_WANTS}/run")
    assert response.status_code == 202, response.text
    by_hand = await claimed(api_factory)
    assert by_hand.id == response.json()["id"] != scheduled.id
    assert by_hand.payload == scheduled.payload, "the same row the scheduler queues"
    assert await run_job(by_hand, api_factory, settings) is JobStatus.DONE

    assert await _wants_snapshot(api_factory) == by_schedule


async def test_a_release_search_run_by_hand_for_an_unwanted_episode_adds_nothing(
    admin: AsyncClient,
    api_factory: SessionFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Queueing one by hand is refused outright; running an existing one now
    re-checks the episode and touches neither Nyaa nor qBittorrent."""
    settings = acquisition_settings(tmp_path)
    fake_free_space(monkeypatch, acquisition_rules, 500 * 1024**3)
    async with api_factory() as session:
        anime = await make_anime(session, anilist_id=982011)
        episode = (await make_episodes(session, anime, 1))[0]
        await session.commit()
    assert episode.state is EpisodeState.NOT_WANTED

    by_hand = await admin.post(
        "/api/jobs", json={"type": SEARCH_RELEASE, "payload": {"episode_id": episode.id}}
    )
    assert by_hand.status_code == 422

    job_id = await queued(api_factory, SEARCH_RELEASE, {"episode_id": episode.id}, priority=150)
    assert (await admin.post(f"/api/jobs/{job_id}/run-now")).status_code == 200

    async def no_network(*args: Any, **kwargs: Any) -> httpx.Response:
        raise AssertionError("a search for an unwanted episode reached the network")

    monkeypatch.setattr(httpx.AsyncClient, "send", no_network)
    job = await claimed(api_factory)
    assert job.id == job_id
    assert await run_job(job, api_factory, settings) is JobStatus.DONE

    async with api_factory() as session:
        reread = await session.get(Episode, episode.id)
        assert reread is not None and reread.state is EpisodeState.NOT_WANTED
        assert (await session.scalars(select(Torrent))).all() == []
        assert (await session.scalars(select(Want))).all() == []


# --- Queueing by hand ----------------------------------------------------------


@pytest.mark.parametrize(
    "job_type",
    ["delete_episode_files", "mal_push", SEARCH_RELEASE, "match_file", "transcode", "nonsense"],
)
async def test_queueing_by_hand_refuses_a_type_not_on_the_allow_list(
    admin: AsyncClient, api_factory: SessionFactory, job_type: str
) -> None:
    response = await admin.post("/api/jobs", json={"type": job_type, "payload": {}})

    assert response.status_code == 422, response.text
    assert response.json()["detail"] == "not a job that can be queued by hand"
    async with api_factory() as session:
        assert (await session.scalars(select(Job))).all() == []


async def test_every_allow_listed_type_may_be_queued_by_hand(admin: AsyncClient) -> None:
    allowed = sorted(job_type for job_type, p in POLICIES.items() if p.manual_enqueue)
    test_types = {STOPPABLE, QUICK, CHATTY, GATED, SWALLOWER}
    assert set(allowed) == recurring_types() | {"noop", "fail_once"} | test_types
    for job_type in allowed:
        response = await admin.post("/api/jobs", json={"type": job_type})
        assert response.status_code in (200, 201), (job_type, response.text)


# --- The policy table -----------------------------------------------------------


def test_every_registered_type_has_a_policy_and_no_policy_names_an_unknown_type() -> None:
    import arc.worker  # noqa: F401  (registers every handler)

    registered = {t for t in registered_types() if not t.startswith("test_")}
    known = {t for t in POLICIES if not t.startswith("test_")}
    assert registered == known


def test_the_policy_table_says_what_the_spec_says() -> None:
    never = {t for t, p in POLICIES.items() if p.stop == NEVER}
    assert {
        "mal_push",
        "mal_push_all",
        SEARCH_RELEASE,
        "qbit_cancel",
        "qbit_reselect",
        "qbit_forget_pack",
        "qbit_top_prio",
        "qbit_sequential",
        "qbit_apply_policy",
        POLL_QBIT,
        "delete_episode_files",
        "retention_sweep",
        "trip_release",
        "offline_settle",
    } <= never
    for job_type in ("transcode", "remux", "offline_encode", "remux_live", COMPUTE_WANTS):
        assert POLICIES[job_type].stop == INTERRUPT
    for policy in POLICIES.values():
        assert (policy.stop_reason is not None) == (policy.stop == NEVER), policy.type
        assert (policy.stop_cleanup is not None) == (policy.stop == INTERRUPT), policy.type
        assert (policy.pause_refusal is not None) == (not policy.pausable), policy.type
        if policy.recurring is not None:
            assert policy.manual_enqueue, policy.type
    # Pausable, both (the owner asked for full control), with honest warnings.
    assert POLICIES[POLL_QBIT].pausable and POLICIES[COMPUTE_WANTS].pausable
    assert POLICIES[POLL_QBIT].pause_warning == (
        "finished downloads are not picked up, stalled torrents are not given up, "
        "and finished torrents may keep seeding"
    )
    assert POLICIES[COMPUTE_WANTS].pause_warning == (
        "downloads nobody wants any more keep downloading, and nothing new is asked for"
    )
    assert "pressing play on an episode not yet downloaded" in str(
        POLICIES[SEARCH_RELEASE].pause_warning
    )
    assert POLICIES[REMUX_LIVE].stop_cleanup is not None
    assert POLICIES[REMUX_LIVE].stop_cleanup.endswith("until someone presses play again.")
    for policy in POLICIES.values():
        assert policy.release_warning == (
            NEVER_RELEASE_WARNING if policy.stop == NEVER else DUPLICATE_RUN_WARNING
        ), policy.type
    assert POLICIES["mal_push"].pause_warning == "MyAnimeList writes wait"
    for job_type in ("transcode", "remux", "remux_live"):
        assert POLICIES[job_type].pause_warning == "nothing new becomes playable"
    # An unknown type is never stopped, paused or queued by hand.
    unknown = policy_for("no_such_type")
    assert (unknown.stop, unknown.pausable, unknown.manual_enqueue) == (NEVER, False, False)


def test_every_media_type_that_is_interrupted_has_its_cleanup() -> None:
    import arc.worker  # noqa: F401  (registers every handler)

    for job_type in ("transcode", "remux", OFFLINE_ENCODE, REMUX_LIVE):
        assert job_registry.get_stop_handler(job_type) is not None, job_type


# --- The types panel and the schedule file ---------------------------------------


async def test_the_types_panel_reports_policy_pause_counts_last_and_next_run(
    admin: AsyncClient, api_factory: SessionFactory, control_settings: Settings
) -> None:
    next_run = datetime.now(UTC).replace(microsecond=0) + timedelta(minutes=7)
    write_schedule(control_settings, {COMPUTE_WANTS: next_run, "heartbeat": None})
    assert read_schedule(control_settings) == {COMPUTE_WANTS: next_run}
    await queued(api_factory, COMPUTE_WANTS)
    async with api_factory() as session:
        done = await enqueue(session, COMPUTE_WANTS, {"n": 1})
        done.status = JobStatus.DONE
        done.finished_at = datetime.now(UTC)
        await session.commit()
    assert (await admin.put("/api/jobs/types/mal_push/pause")).status_code == 204

    response = await admin.get("/api/jobs/types")

    assert response.status_code == 200, response.text
    by_type = {row["type"]: row for row in response.json()}
    assert set(by_type) == set(POLICIES)
    wants = by_type[COMPUTE_WANTS]
    assert wants["pending"] == 1 and wants["running"] == 0
    assert wants["last_run"]["status"] == "done"
    assert datetime.fromisoformat(wants["next_run_at"]) == next_run
    assert wants["recurring"]["priority"] == recurring_priority(COMPUTE_WANTS)
    assert by_type["mal_push"]["paused"] is True
    assert by_type["mal_push"]["stop"] == "never"
    assert by_type["transcode"]["next_run_at"] is None
    async with api_factory() as session:
        assert await session.get(JobTypePause, "mal_push") is not None


def test_a_missing_or_broken_schedule_file_is_an_empty_schedule(
    control_settings: Settings,
) -> None:
    assert read_schedule(control_settings) == {}
    path = control_settings.data_dir / "worker.schedule.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not json", encoding="utf-8")
    assert read_schedule(control_settings) == {}


async def test_the_stuck_filter_lists_running_jobs_with_a_stop_or_an_old_lock_and_dead_worker(
    admin: AsyncClient, api_factory: SessionFactory, control_settings: Settings
) -> None:
    asked = await running_row(api_factory, QUICK, stop_requested_at=datetime.now(UTC))
    old = await running_row(
        api_factory, "mal_push", locked_at=datetime.now(UTC) - timedelta(minutes=45)
    )
    await running_row(api_factory, "noop")

    beat(control_settings)
    alive = await admin.get("/api/jobs", params={"stuck": 1})
    assert [row["id"] for row in alive.json()] == [asked]

    beat(control_settings, age_seconds=HEARTBEAT_STALE_AFTER + 30)
    dead = await admin.get("/api/jobs", params={"stuck": 1})
    assert [row["id"] for row in dead.json()] == [old, asked]


# --- The log tail ----------------------------------------------------------------


def test_the_log_tail_is_capped_at_50_lines_and_4_kb_and_redacts_credentials() -> None:
    log = logging.getLogger("arc.jobs.tailtest")
    log.setLevel(logging.INFO)
    token = tail_begin(987654)
    try:
        for index in range(200):
            log.info("line %03d %s", index, "y" * 90)
        log.info(
            "calling out",
            extra={
                "access_token": "tok-SECRET-1",
                "password": "pw-SECRET-2",
                "url": "https://api.test/x?api_key=key-SECRET-3&q=1",
                "invite": "https://arc.test/api/invites/inv-SECRET-4",
            },
        )
        text = TAIL.text(987654)
    finally:
        tail_end(987654, token)

    assert text is not None
    assert len(text.encode("utf-8")) <= MAX_TAIL_BYTES
    lines = text.splitlines()
    assert len(lines) <= MAX_TAIL_LINES
    assert "calling out" in lines[-1], "the newest line is kept"
    assert "SECRET" not in text
    assert REDACTED in lines[-1]
    assert TAIL.text(987654) is None, "forgotten once the job ends"


async def test_a_finished_job_keeps_its_last_lines_and_no_secrets(
    api_factory: SessionFactory, settings: Settings
) -> None:
    await queued(api_factory, CHATTY)
    job = await claimed(api_factory)

    assert await run_job(job, api_factory, settings) is JobStatus.DONE

    row = await reload(api_factory, job.id)
    assert row.log_tail is not None
    assert len(row.log_tail.encode("utf-8")) <= MAX_TAIL_BYTES
    assert len(row.log_tail.splitlines()) <= MAX_TAIL_LINES
    assert "talking to a service" in row.log_tail
    assert "SECRET" not in row.log_tail
    assert "chatty line 000" not in row.log_tail, "only the tail is kept"


async def test_the_worker_publishes_its_scheduler_next_runs(control_settings: Settings) -> None:
    """``worker._write_schedule`` → ``worker.schedule.json`` → the types panel."""
    from apscheduler.schedulers.asyncio import AsyncIOScheduler

    async def nothing() -> None:
        return None

    scheduler = AsyncIOScheduler(timezone="UTC")
    scheduler.add_job(nothing, "interval", minutes=15, id=COMPUTE_WANTS)
    scheduler.start()
    try:
        worker_module._write_schedule(control_settings, scheduler)
    finally:
        scheduler.shutdown(wait=False)

    schedule = read_schedule(control_settings)
    assert set(schedule) == {COMPUTE_WANTS}
    assert datetime.now(UTC) < schedule[COMPUTE_WANTS] <= datetime.now(UTC) + timedelta(minutes=16)


# --- Fix round 1: one run, one identity (S1, N5) ----------------------------------


async def test_a_released_and_reclaimed_rows_two_runs_never_touch_each_other(
    api_factory: SessionFactory, settings: Settings
) -> None:
    """The old run's stop neither cleans up nor ends the new run's row, nor
    drops the new run's registry entry or log tail; the new run's stop does."""
    job_id = await queued(api_factory, STOPPABLE)
    first = await claimed(api_factory)
    stops = StopRegistry()
    run_a = asyncio.create_task(run_job(first, api_factory, settings, stops))
    await wait_until(lambda: run_key(first) in stops.handling, "the first run's handler")

    # Released with requeue, and claimed again: a second run of the same row.
    async with api_factory() as session:
        await session.execute(
            update(Job)
            .where(Job.id == job_id)
            .values(status=JobStatus.PENDING, locked_by=None, locked_at=None)
        )
        await session.commit()
    second = await claimed(api_factory)
    assert second.id == job_id and second.started_at != first.started_at
    run_b = asyncio.create_task(run_job(second, api_factory, settings, stops))
    await wait_until(lambda: run_key(second) in stops.handling, "the second run's handler")

    assert stops.request(first.id, first.started_at)
    assert await asyncio.wait_for(run_a, timeout=5) is JobStatus.CANCELLED
    assert CLEANED == [], "the old run's cleanup must not touch the new run's row"
    assert run_key(second) in stops.handling, "the old run removed the new run's entry"
    row = await reload(api_factory, job_id)
    assert row.status is JobStatus.RUNNING and row.started_at == second.started_at

    async with api_factory() as session:
        await session.execute(
            update(Job).where(Job.id == job_id).values(stop_requested_at=datetime.now(UTC))
        )
        await session.commit()
    assert await loop_module.deliver_stops(api_factory, stops) == 1
    assert await asyncio.wait_for(run_b, timeout=5) is JobStatus.CANCELLED
    assert CLEANED == [job_id]
    row = await reload(api_factory, job_id)
    assert row.status is JobStatus.CANCELLED
    assert row.log_tail is not None and "job stopped by an admin" in row.log_tail


async def test_a_stop_is_delivered_only_to_the_run_its_row_belongs_to(
    api_factory: SessionFactory,
) -> None:
    earlier = datetime.now(UTC) - timedelta(minutes=5)
    job_id = await running_row(api_factory, STOPPABLE, stop_requested_at=datetime.now(UTC))
    row = await reload(api_factory, job_id)
    stops = StopRegistry()
    old_run = asyncio.create_task(asyncio.sleep(30))
    stops.handling[(job_id, earlier)] = old_run
    try:
        assert await loop_module.deliver_stops(api_factory, stops) == 0
        assert not old_run.cancelled() and not old_run.done()

        this_run = asyncio.create_task(asyncio.sleep(30))
        stops.handling[(job_id, row.started_at)] = this_run
        assert await loop_module.deliver_stops(api_factory, stops) == 1
        await asyncio.sleep(0)
        assert this_run.cancelled() and not old_run.done()
    finally:
        old_run.cancel()


# --- S3: a stop is never swallowed --------------------------------------------------


async def test_stopping_the_warm_task_never_swallows_the_callers_own_cancellation() -> None:
    wound_down = asyncio.Event()

    async def slow_to_stop() -> None:
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            await asyncio.sleep(0.1)
            wound_down.set()
            raise

    inner = asyncio.create_task(slow_to_stop())
    await asyncio.sleep(0)

    async def caller() -> str:
        await media_jobs_module._stop(inner)
        return "returned as if nothing happened"

    outer = asyncio.create_task(caller())
    await asyncio.sleep(0.02)
    outer.cancel()

    with pytest.raises(asyncio.CancelledError):
        await outer
    assert inner.done() and wound_down.is_set(), "the warm task was still waited for"


async def test_a_stop_the_handler_swallows_is_logged_and_taken_back(
    api_factory: SessionFactory, settings: Settings, caplog: pytest.LogCaptureFixture
) -> None:
    await queued(api_factory, SWALLOWER)
    job = await claimed(api_factory)
    stops = StopRegistry()

    async def run_and_report() -> tuple[JobStatus, int]:
        status = await run_job(job, api_factory, settings, stops)
        task = asyncio.current_task()
        assert task is not None
        return status, task.cancelling()

    running = asyncio.create_task(run_and_report())
    await wait_until(lambda: run_key(job) in stops.handling, "the handler")
    assert stops.request(job.id, job.started_at)

    with caplog.at_level(logging.WARNING, logger="arc.jobs"):
        status, cancelling = await asyncio.wait_for(running, timeout=5)

    assert status is JobStatus.DONE, "the handler finished its work; it stands"
    assert cancelling == 0, "the swallowed stop's cancel was taken back"
    assert "a stop reached the job but its handler finished anyway" in caplog.text


# --- S4: a cleanup merges into the payload the run wrote ---------------------------


async def test_a_stop_cleanup_merges_into_the_payload_and_only_for_its_own_run(
    api_factory: SessionFactory, tmp_path: Path
) -> None:
    settings = acquisition_settings(tmp_path)
    episode_id = await a_source_episode(
        api_factory, settings, anilist_id=982020, state=EpisodeState.PREPARING
    )
    job_id = await running_row(api_factory, "transcode", {"episode_id": episode_id})
    job = await reload(api_factory, job_id)
    # The run wrote progress to the row after it was claimed.
    async with api_factory() as session:
        await session.execute(
            update(Job)
            .where(Job.id == job_id)
            .values(payload={"episode_id": episode_id, "stage": "encode", "progress": 0.5})
        )
        await session.commit()

    async def clean_up(as_run: Job) -> None:
        async with api_factory() as session:
            context = JobContext(
                job=as_run, session=session, settings=settings, log=logging.getLogger("t")
            )
            await media_jobs_module.on_prepare_stopped(context)
            await session.commit()

    # Another run's cleanup (a different claim time) changes nothing at all.
    other = await reload(api_factory, job_id)
    other.started_at = datetime.now(UTC) - timedelta(hours=1)
    await clean_up(other)
    assert "error_tail" not in (await reload(api_factory, job_id)).payload
    async with api_factory() as session:
        episode = await session.get(Episode, episode_id)
        assert episode is not None and episode.state is EpisodeState.PREPARING

    await clean_up(job)
    payload = (await reload(api_factory, job_id)).payload
    assert payload == {
        "episode_id": episode_id,
        "stage": "encode",
        "progress": 0.5,
        "error_tail": STOPPED_REASON,
    }
    async with api_factory() as session:
        episode = await session.get(Episode, episode_id)
        assert episode is not None and episode.state is EpisodeState.FAILED


# --- S5 and N6: a cleanup that never ran is run by the worker ------------------------


async def test_a_released_prepare_jobs_episode_becomes_retryable_without_a_restart(
    admin: AsyncClient,
    api_factory: SessionFactory,
    control_settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(loop_module, "STOP_POLL_SECONDS", 0.05)
    monkeypatch.setattr(loop_module, "RELEASED_CLEANUP_SECONDS", 0.05)
    episode_id = await a_source_episode(
        api_factory, control_settings, anilist_id=982021, state=EpisodeState.PREPARING
    )
    beat(control_settings)
    job_id = await running_row(
        api_factory,
        "transcode",
        {"episode_id": episode_id},
        locked_by="another-worker:1",
        stop_requested_at=datetime.now(UTC) - timedelta(seconds=61),
    )
    stop = asyncio.Event()
    worker = asyncio.create_task(
        loop_module.run_worker_loop(
            api_factory, control_settings, stop, worker_id=WORKER, concurrency=1, poll_interval=0.05
        )
    )
    try:
        response = await admin.post(f"/api/jobs/{job_id}/release", json={"then": "cancel"})
        assert response.status_code == 200, response.text

        async def retryable() -> bool:
            async with api_factory() as session:
                episode = await session.get(Episode, episode_id)
                return episode is not None and episode.state is EpisodeState.FAILED

        await wait_until(retryable, "the released job's episode to be retryable")
    finally:
        stop.set()
        await asyncio.wait_for(worker, timeout=5)

    row = await reload(api_factory, job_id)
    assert row.status is JobStatus.CANCELLED
    assert row.payload["error_tail"] == STOPPED_REASON
    assert "stop_cleanup_pending" not in row.payload


async def test_a_restart_ends_a_stopped_row_cancelled_and_cleans_up_after_it_once(
    api_factory: SessionFactory, settings: Settings
) -> None:
    job_id = await running_row(
        api_factory, STOPPABLE, locked_by="dead-worker:1", stop_requested_at=datetime.now(UTC)
    )
    untouched = await running_row(api_factory, QUICK, locked_by="dead-worker:1")

    async with api_factory() as session:
        assert await requeue_orphans(session, WORKER) == 2

    row = await reload(api_factory, job_id)
    assert row.status is JobStatus.CANCELLED, "a stop is never undone by a dead worker"
    assert row.last_error is not None and row.last_error.startswith("Stopped by an admin")
    assert row.payload.get("stop_cleanup_pending") is True
    assert (await reload(api_factory, untouched)).status is JobStatus.PENDING

    assert await clean_up_released(api_factory, settings) == 1
    assert CLEANED == [job_id]
    assert "stop_cleanup_pending" not in (await reload(api_factory, job_id)).payload
    assert await clean_up_released(api_factory, settings) == 0
    assert CLEANED == [job_id], "idempotent: the cleanup runs once"


async def test_the_drain_ends_a_job_an_admin_asked_to_stop_cancelled(
    api_factory: SessionFactory, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The stop is not delivered before shutdown; the drain still honours it."""
    monkeypatch.setattr(loop_module, "STOP_POLL_SECONDS", 30.0)
    job_id = await queued(api_factory, STOPPABLE)
    stop = asyncio.Event()
    worker = asyncio.create_task(
        loop_module.run_worker_loop(
            api_factory,
            settings.model_copy(update={"worker_drain_timeout": 0.1}),
            stop,
            worker_id=WORKER,
            concurrency=1,
            poll_interval=0.05,
        )
    )
    await wait_for_status(api_factory, job_id, JobStatus.RUNNING)
    async with api_factory() as session:
        await session.execute(
            update(Job).where(Job.id == job_id).values(stop_requested_at=datetime.now(UTC))
        )
        await session.commit()
    stop.set()
    await asyncio.wait_for(worker, timeout=5)

    row = await reload(api_factory, job_id)
    assert row.status is JobStatus.CANCELLED
    assert row.last_error == loop_module.DRAINED_STOP_NOTE
    assert row.payload.get("stop_cleanup_pending") is True


async def test_the_stop_watcher_never_outlives_the_worker_loop(
    api_factory: SessionFactory, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def broken(*args: Any, **kwargs: Any) -> bool:
        raise RuntimeError("the loop broke")

    monkeypatch.setattr(loop_module, "_acquire_unless_stopped", broken)

    with pytest.raises(RuntimeError):
        await loop_module.run_worker_loop(
            api_factory, settings, asyncio.Event(), worker_id=WORKER, concurrency=1
        )

    leaked = [
        task for task in asyncio.all_tasks() if task.get_name() == "watch-stops" and not task.done()
    ]
    assert leaked == []


# --- (a): a stop on a never job is recorded, and opens release ------------------------


async def test_a_refused_stop_on_a_never_job_opens_release_after_60_seconds(
    admin: AsyncClient, api_factory: SessionFactory, control_settings: Settings
) -> None:
    beat(control_settings)
    job_id = await running_row(api_factory, SEARCH_RELEASE)
    assert (await admin.post(f"/api/jobs/{job_id}/stop")).status_code == 409
    assert (
        await admin.post(f"/api/jobs/{job_id}/release", json={"then": "cancel"})
    ).status_code == 409, "not before 60 s"

    async with api_factory() as session:
        await session.execute(
            update(Job)
            .where(Job.id == job_id)
            .values(stop_requested_at=Job.stop_requested_at - timedelta(seconds=61))
        )
        await session.commit()
    response = await admin.post(f"/api/jobs/{job_id}/release", json={"then": "cancel"})

    assert response.status_code == 200, response.text
    assert (await reload(api_factory, job_id)).status is JobStatus.CANCELLED
    by_type = {row["type"]: row for row in (await admin.get("/api/jobs/types")).json()}
    assert by_type[SEARCH_RELEASE]["release_warning"] == (
        "The old run may still complete its step outside Arc; Cancel is the safe choice. "
        "If the worker is in fact still running it, the job may run twice "
        "(its handler is safe to run again)."
    )
    assert by_type["transcode"]["release_warning"] == (
        "If the worker is in fact still running it, the job may run twice "
        "(its handler is safe to run again)."
    )


# --- Validator's two --------------------------------------------------------------------


async def test_run_now_on_a_running_job_of_a_paused_type_says_only_a_pending_one_can(
    admin: AsyncClient, api_factory: SessionFactory
) -> None:
    job_id = await running_row(api_factory, QUICK)
    assert (await admin.put(f"/api/jobs/types/{QUICK}/pause")).status_code == 204

    response = await admin.post(f"/api/jobs/{job_id}/run-now")

    assert response.status_code == 409
    assert response.json()["detail"] == ("a running job cannot be run now; only a pending one can.")


async def test_a_stop_asked_while_running_that_the_handler_outruns_changes_nothing(
    admin: AsyncClient, api_factory: SessionFactory, settings: Settings
) -> None:
    """Asked while running; the handler returns before the watcher's poll."""
    job_id = await queued(api_factory, GATED)
    job = await claimed(api_factory)
    stops = StopRegistry()
    running = asyncio.create_task(run_job(job, api_factory, settings, stops))
    await wait_until(lambda: run_key(job) in stops.handling, "the handler")

    assert (await admin.post(f"/api/jobs/{job_id}/stop")).status_code == 202
    GATES[GATED].set()
    assert await asyncio.wait_for(running, timeout=5) is JobStatus.DONE
    assert await loop_module.deliver_stops(api_factory, stops) == 0

    row = await reload(api_factory, job_id)
    assert row.status is JobStatus.DONE and row.last_error is None


# --- S7: the log tail -------------------------------------------------------------------


async def test_an_ordinary_success_keeps_no_log_tail_but_a_failure_does(
    api_factory: SessionFactory, settings: Settings, caplog: pytest.LogCaptureFixture
) -> None:
    await queued(api_factory, QUICK)
    quick = await claimed(api_factory)
    with caplog.at_level(logging.INFO):
        # It does log (at INFO), so there is a tail to keep or drop.
        assert await run_job(quick, api_factory, settings) is JobStatus.DONE
    assert "quick job ran" in caplog.text
    assert (await reload(api_factory, quick.id)).log_tail is None

    await queued(api_factory, "fail_once")
    failing = await claimed(api_factory)
    assert await run_job(failing, api_factory, settings) is JobStatus.PENDING
    tail = (await reload(api_factory, failing.id)).log_tail
    assert tail is not None and "job failed, retrying" in tail


async def test_the_log_tail_is_in_a_jobs_detail_and_never_in_the_list(
    admin: AsyncClient, api_factory: SessionFactory, settings: Settings
) -> None:
    await queued(api_factory, CHATTY)
    job = await claimed(api_factory)
    assert await run_job(job, api_factory, settings) is JobStatus.DONE

    listed = (await admin.get("/api/jobs")).json()
    assert listed and all("log_tail" not in row for row in listed)
    detail = (await admin.get(f"/api/jobs/{job.id}")).json()
    assert "talking to a service" in detail["log_tail"]


# --- S8: redaction ----------------------------------------------------------------------


def test_redaction_covers_query_names_json_pairs_nested_extras_and_reset_links() -> None:
    record = logging.LogRecord("arc.jobs", logging.WARNING, __file__, 1, "%s", None, None)
    record.msg = (
        "GET https://s3.test/o?X-Amz-Signature=SIG-SECRET-1&X-Amz-Credential=CRED-SECRET-2"
        '&client_secret=CS-SECRET-3&page=2 body={"refresh_token": "RT-SECRET-4"} '
        "link https://arc.test/reset-password/RESET-SECRET-5"
    )
    record.args = ("ignored",)
    record.msg = record.msg.replace("%", "%%")
    record.response = {"data": [{"access_token": "AT-SECRET-6", "name": "kept"}], "n": 1}
    record.headers = [("Authorization", "Bearer BEARER-SECRET-7")]

    line = format_record(record)

    assert "SECRET" not in line, line
    assert "page=2" in line and "'kept'" in line
    assert line.count(REDACTED) >= 6

    # Unquoted values under a credential key, nested: only the walk through
    # the extras catches these, not the text patterns.
    nested = logging.LogRecord("arc.jobs", logging.WARNING, __file__, 1, "login", None, None)
    nested.login = {"credentials": {"user": "u", "pin": 8675309}, "otp_secret": 4242, "n": 7}
    short = format_record(nested)
    assert len(short) < 300, "not cut by the line cap"
    assert "8675309" not in short and "4242" not in short and "'n': 7" in short


# --- N1, N2: recurring types dedupe, and say whether they queued ----------------------


async def test_queueing_a_recurring_type_by_hand_twice_is_one_row(
    admin: AsyncClient, api_factory: SessionFactory
) -> None:
    first = await admin.post("/api/jobs", json={"type": "catalog_refresh_all"})
    second = await admin.post("/api/jobs", json={"type": "catalog_refresh_all"})

    assert (first.status_code, second.status_code) == (201, 200)
    assert first.json()["id"] == second.json()["id"]


async def test_a_recurring_run_answers_202_only_when_it_queued_a_new_row(
    admin: AsyncClient, api_factory: SessionFactory
) -> None:
    fresh = await admin.post(f"/api/jobs/recurring/{COMPUTE_WANTS}/run")
    assert fresh.status_code == 202, fresh.text
    assert (fresh.json()["already_queued"], fresh.json()["already_running"]) == (False, False)

    async with api_factory() as session:
        await session.execute(
            update(Job)
            .where(Job.id == fresh.json()["id"])
            .values(status=JobStatus.RUNNING, priority=120)
        )
        await session.commit()
    busy = await admin.post(f"/api/jobs/recurring/{COMPUTE_WANTS}/run")

    assert busy.status_code == 200, busy.text
    assert busy.json()["id"] == fresh.json()["id"]
    assert (busy.json()["already_queued"], busy.json()["already_running"]) == (False, True)
    assert (await reload(api_factory, fresh.json()["id"])).priority == 120, "left alone"
