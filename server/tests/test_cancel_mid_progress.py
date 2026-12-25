"""A stop or a drain that lands while ffmpeg's progress is being committed.

ffmpeg's progress is read, and written to the job row, by a reader task that
:func:`~arc.services.media.transcode.run_ffmpeg` runs beside the handler. When
the handler is cancelled — an admin's stop, the worker's drain — that reader
may be in the middle of ``session.commit()`` on the handler's session. The
handler must not leave ``run_ffmpeg`` (and go on to roll back and close that
session) until the reader has really finished: otherwise the runner's rollback
and the session's close meet a commit still in progress and raise
``IllegalStateChangeError`` instead of ending the run as a stop or a drain
(CI run 51744539192).

These tests hold the reader's commit open at the driver, deterministically,
and cancel exactly there.
"""

from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import text
from sqlalchemy.dialects.postgresql.asyncpg import AsyncAdapt_asyncpg_connection
from sqlalchemy.ext.asyncio import AsyncSession

from arc.config import Settings
from arc.db import SessionFactory
from arc.models import Episode, EpisodeState, Job, JobStatus, OfflineCopy, OfflineCopyState
from arc.services.jobs.runner import StopRegistry, run_job
from arc.services.media.jobs import STOPPED_REASON
from arc.services.media.names import enqueue_offline_encode, enqueue_transcode
from arc.services.media.transcode import reset_semaphore
from tests.acquisition_helpers import acquisition_settings
from tests.media_helpers import install_fake_ffmpeg
from tests.test_job_control import a_source_episode, claimed, reload, staging_dirs

pytestmark = pytest.mark.pg

#: How long the held commit takes to unwind once cancelled.
UNWIND_SECONDS = 0.5

#: No admin is named: the stop is sent to the registry directly.
STOPPED_LINE = re.compile(r"^Stopped by an admin \(unknown\) at \d{4}-\d\d-\d\d \d\d:\d\d UTC$")


@pytest.fixture(autouse=True)
def _fresh_semaphore() -> None:
    reset_semaphore()


@pytest.fixture
def held_commit(monkeypatch: pytest.MonkeyPatch) -> asyncio.Event:
    """Hold the first commit made by ffmpeg's progress reader, forever.

    Patched at the driver adapter, under SQLAlchemy: the session's ``commit()``
    is genuinely in progress (its greenlet waiting on the database) when the
    cancellation arrives — the state the CI failure caught. A cancelled
    commit then takes a moment to unwind, as a real one does (the driver
    gives up on the round trip, SQLAlchemy invalidates and closes the
    connection): long enough that whoever does not wait for it loses.
    """
    held = asyncio.Event()
    original: Callable[[Any], Awaitable[None]] = AsyncAdapt_asyncpg_connection._commit_and_discard

    async def commit(self: Any) -> None:
        task = asyncio.current_task()
        name = task.get_coro().__qualname__ if task is not None else ""  # type: ignore[union-attr]
        if not held.is_set() and name == "_read_progress":
            held.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                await asyncio.sleep(UNWIND_SECONDS)
                raise
        await original(self)

    monkeypatch.setattr(AsyncAdapt_asyncpg_connection, "_commit_and_discard", commit)
    return held


@pytest.fixture
def session_errors(monkeypatch: pytest.MonkeyPatch) -> list[BaseException]:
    """Every error a session's ``rollback()`` or ``close()`` raised.

    The runner turns such an error after a stop into ``cancelled`` anyway, so
    the outcome alone does not show that the handler's session was torn down
    while a commit was still running on it; this does.
    """
    errors: list[BaseException] = []

    def recording(name: str) -> Callable[..., Awaitable[None]]:
        original: Callable[..., Awaitable[None]] = getattr(AsyncSession, name)

        async def method(self: AsyncSession) -> None:
            try:
                await original(self)
            except Exception as exc:
                errors.append(exc)
                raise

        return method

    for name in ("rollback", "close"):
        monkeypatch.setattr(AsyncSession, name, recording(name))
    return errors


async def other_connections(factory: SessionFactory) -> int:
    """Backends on this database besides the one asking: a leaked session's."""
    async with factory() as session:
        count = await session.scalar(
            text(
                "select count(*) from pg_stat_activity"
                " where datname = current_database() and pid <> pg_backend_pid()"
            )
        )
    return int(count or 0)


async def started(
    factory: SessionFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
    anilist_id: int,
) -> tuple[Settings, int, Job]:
    """A claimed transcode or offline-encode job, its encode slow enough to
    still be reporting progress when the test cancels it."""
    settings = acquisition_settings(tmp_path)
    install_fake_ffmpeg(tmp_path / "slow", monkeypatch, segments=400, sleep=0.05)
    state = EpisodeState.READY if kind == "offline" else EpisodeState.MATCHED
    episode_id = await a_source_episode(factory, settings, anilist_id=anilist_id, state=state)
    async with factory() as session:
        if kind == "offline":
            await enqueue_offline_encode(session, episode_id)
        else:
            await enqueue_transcode(session, episode_id)
        await session.commit()
    return settings, episode_id, await claimed(factory)


@pytest.mark.parametrize("kind", ["transcode", "offline"])
async def test_a_stop_landing_mid_progress_commit_ends_the_job_cancelled(
    api_factory: SessionFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    held_commit: asyncio.Event,
    session_errors: list[BaseException],
    kind: str,
) -> None:
    settings, episode_id, job = await started(
        api_factory, tmp_path, monkeypatch, kind, 983001 if kind == "transcode" else 983002
    )
    stops = StopRegistry()
    running = asyncio.create_task(run_job(job, api_factory, settings, stops))
    await asyncio.wait_for(held_commit.wait(), timeout=10)

    assert stops.request(job.id, job.started_at)
    assert await asyncio.wait_for(running, timeout=10) is JobStatus.CANCELLED

    row = await reload(api_factory, job.id)
    assert row.status is JobStatus.CANCELLED
    assert row.last_error is not None and STOPPED_LINE.match(row.last_error), row.last_error
    assert row.payload["error_tail"] == STOPPED_REASON, row.payload
    root = settings.offline_dir if kind == "offline" else settings.renditions_dir
    assert staging_dirs(root, episode_id) == []
    async with api_factory() as session:
        if kind == "offline":
            copy = await session.get(OfflineCopy, episode_id)
            assert copy is not None and copy.state is OfflineCopyState.FAILED
            assert copy.error == STOPPED_REASON
        else:
            episode = await session.get(Episode, episode_id)
            assert episode is not None and episode.state is EpisodeState.FAILED
    assert session_errors == []
    assert await other_connections(api_factory) == 0, "a session's connection was left open"


@pytest.mark.parametrize("kind", ["transcode", "offline"])
async def test_a_drain_landing_mid_progress_commit_still_raises_cancelled(
    api_factory: SessionFactory,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    held_commit: asyncio.Event,
    session_errors: list[BaseException],
    kind: str,
) -> None:
    """Not a stop: ``run_job`` re-raises, the row stays ``running`` for the
    drain's requeue, and nothing is counted as a failure."""
    settings, episode_id, job = await started(
        api_factory, tmp_path, monkeypatch, kind, 983003 if kind == "transcode" else 983004
    )
    running = asyncio.create_task(run_job(job, api_factory, settings, StopRegistry()))
    await asyncio.wait_for(held_commit.wait(), timeout=10)

    running.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(running, timeout=10)

    row = await reload(api_factory, job.id)
    assert row.status is JobStatus.RUNNING and row.last_error is None, (row.status, row.last_error)
    root = settings.offline_dir if kind == "offline" else settings.renditions_dir
    assert staging_dirs(root, episode_id) == []
    if kind == "offline":
        async with api_factory() as session:
            copy = await session.get(OfflineCopy, episode_id)
            assert copy is not None and copy.state is OfflineCopyState.PREPARING
    assert session_errors == []
    assert await other_connections(api_factory) == 0, "a session's connection was left open"
