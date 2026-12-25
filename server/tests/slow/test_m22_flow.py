"""M22 end to end: keep one episode, stop a real transcode, forgot password (T16).

Three flows, each through the real API (a signed-in ``httpx`` client on the
real app) and the real job runner, with only the outermost boundary faked:

1. **Keep one episode** (FR-A17). A user presses Keep on an aired episode of a
   show on nobody's list: 202 ``fetching`` → ``search_release`` (Nyaa stubbed
   at its HTTP boundary) adds one single → the download completes →
   ``poll_qbit`` → the real matcher (AniList and MAL fakes) → the prepare job
   with **real ffmpeg** on a sample made at test time → ``ready`` → ``GET
   …/keep`` says ready → ``POST …/offline`` → the small copy, real ffmpeg
   again → the device reports holding it → ``compute_wants`` shelves the want
   ``kept_on_device``. Along the way: one episode searched and fetched, and no
   other (no neighbour, no look-ahead); no list entry created; nothing for
   MyAnimeList; and ``POST …/offline`` on a second, not-ready episode is 404
   and writes nothing (the installed app re-sends it by itself).
2. **Stop a real transcode** (FR-D6). A real libx264 encode of a sample run by
   the real worker loop (``run_worker_loop``, its stop watcher polling fast);
   once ffmpeg is really running — its process seen, not slept for — an admin
   stops the job through ``POST /api/jobs/{id}/stop``. Asserted: ffmpeg's
   process group is gone, the job ``cancelled``, the episode ``failed`` with
   "Stopped by an admin" (architecture §2 "Job control": no rendition was on
   disk), no staging directory left, no ``IllegalStateChangeError`` logged;
   then ``POST /api/jobs/{id}/retry`` and the same loop takes it to ``ready``.
3. **Forgot password** (FR-E2, FR-E3). A tiny SMTP server written here on
   ``asyncio.start_server`` (no dependency) receives what the app's own
   ``smtplib`` sends over a real socket, ``SMTP_TLS=none``. Forgot → the email
   job → the captured message's link → the reset page's API → a new password:
   the old session cookie is refused, the new password signs in, and an
   unknown address gets the same answer and no mail. No log record carries
   the token.

**qBittorrent is stubbed, never real.** CLAUDE.md lets ``slow`` tests use the
real one, and the M22 plan says "real qBittorrent in slow mode", but the M20
and M21 flows (:mod:`tests.slow.test_m20_flow`, :mod:`tests.slow.test_m21_flow`)
both fake it at its HTTP boundary (``QbitStub``) and play the finished download
with a file on disk; this file follows that precedent, so it needs no
container and no network.

**ffmpeg is real, the media is not a library file.** The samples are made at
test time with ``lavfi`` (H.264 + AAC, no subtitles, so a Homebrew ffmpeg
without libass runs all of it). Skipped without ``ffmpeg``/``ffprobe``; CI
deselects ``slow`` altogether.
"""

from __future__ import annotations

import asyncio
import email
import email.policy
import logging
import os
import re
import shutil
import signal
import subprocess
from collections.abc import AsyncIterator, Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email.message import EmailMessage
from pathlib import Path
from time import monotonic
from typing import Any

import pytest
from fastapi import FastAPI
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncEngine

import arc.worker  # noqa: F401  (registers every handler, as the worker process does)
from arc.config import Settings
from arc.db import SessionFactory
from arc.main import create_app
from arc.models import (
    Anime,
    EpisodeState,
    Job,
    JobStatus,
    ListEntry,
    MediaFile,
    OfflineCopy,
    Rendition,
    ReviewState,
    Torrent,
    UserRole,
    Want,
)
from arc.services.acquisition import jobs as acquisition_jobs  # noqa: F401  (handlers)
from arc.services.acquisition import nyaa as nyaa_module
from arc.services.acquisition import qbit as qbit_module
from arc.services.acquisition import rules as acquisition_rules
from arc.services.acquisition.names import COMPUTE_WANTS, POLL_QBIT, SEARCH_RELEASE
from arc.services.acquisition.wants import REASON_KEPT_ON_DEVICE
from arc.services.catalog import Breaker, CatalogService
from arc.services.jobs import claim_one, run_job
from arc.services.jobs import loop as loop_module
from arc.services.library import jobs as library_jobs
from arc.services.library import prematch as prematch_module
from arc.services.library.names import MATCH_FILE
from arc.services.media.jobs import STOPPED_REASON
from arc.services.media.names import OFFLINE_ENCODE, enqueue_transcode, output_dir_for
from arc.services.media.transcode import reset_semaphore
from arc.services.retention import floor as retention_floor
from tests.acquisition_helpers import (
    NyaaStub,
    QbitStub,
    acquisition_settings,
    fake_free_space,
    force_transport,
    make_anime,
    make_episodes,
    set_setting,
)
from tests.anilist_mock import FRIEREN_ID, FakeAniList, frieren_fake
from tests.conftest import (
    ADMIN_EMAIL,
    ADMIN_PASSWORD,
    TEST_FERNET_KEY,
    add_user,
    api_transport,
    login,
)
from tests.mal_helpers import link_user
from tests.mal_mock import frieren_fake as mal_frieren_fake
from tests.slow.test_m20_flow import (
    FEED,
    FILE_NAME,
    SUBSPLEASE_1080,
    enqueue_one,
    episode_row,
    mal_trace,
    run_next,
)

pytestmark = [pytest.mark.slow, pytest.mark.pg]

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")

EMAIL = "m22-flow@arc.test"
PASSWORD = "m22-flow-password"
NEW_PASSWORD = "m22-flow-new-password"
GB = 1024**3
#: A device's own id, a canonical UUIDv4.
DEVICE = "3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b"

#: Flow 1's sample: short, so the prepare and the small copy are quick.
KEEP_SAMPLE_SECONDS = 8
#: Flow 2's: long enough that the encode is still running when the stop
#: lands (the stop needs well under a second; the encode takes several).
STOP_SAMPLE_SECONDS = 90

#: Every flow must finish well inside two minutes.
BUDGET_SECONDS = 110

RESET_LINK = re.compile(r"/reset-password/([A-Za-z0-9_-]+)")


# --- Fixtures ----------------------------------------------------------------------


@pytest.fixture
def settings(test_database_url: str, tmp_path: Path) -> Settings:
    """A ``DATA_DIR`` of the test's own, and the real ffmpeg (or a skip)."""
    if FFMPEG is None or FFPROBE is None:
        pytest.skip("no ffmpeg/ffprobe on PATH")
    return acquisition_settings(
        tmp_path / "data",
        database_url=test_database_url,
        fernet_key=TEST_FERNET_KEY,
        ffmpeg_bin=FFMPEG,
        ffprobe_bin=FFPROBE,
    )


@pytest.fixture
async def client(api_app: FastAPI) -> AsyncIterator[AsyncClient]:
    async with api_transport(api_app) as http:
        yield http


@pytest.fixture
def disk(monkeypatch: pytest.MonkeyPatch) -> None:
    """Plenty of disk: neither the keep's storage hold nor the floor acts."""
    fake_free_space(monkeypatch, acquisition_rules, 90 * GB)
    fake_free_space(monkeypatch, retention_floor, 90 * GB)


@pytest.fixture
def stubs(monkeypatch: pytest.MonkeyPatch, disk: None) -> tuple[NyaaStub, QbitStub]:
    """Nyaa and qBittorrent in memory and the catalogue faked, as the M20 flow does."""
    nyaa = NyaaStub({"Sousou no Frieren - 07": FEED})
    qbit = QbitStub()

    async def no_sleep(seconds: float) -> None:
        return None

    monkeypatch.setattr(nyaa_module, "_sleep", no_sleep)
    monkeypatch.setattr(
        nyaa_module.NyaaClient,
        "__init__",
        force_transport(nyaa_module.NyaaClient, nyaa.transport()),
    )
    monkeypatch.setattr(
        qbit_module.QbitClient,
        "__init__",
        force_transport(qbit_module.QbitClient, qbit.transport()),
    )

    anilist: FakeAniList = frieren_fake()
    anilist.search["sousou no frieren"] = anilist.search["frieren"]
    service = CatalogService(anilist.source(), mal_frieren_fake().source(), Breaker(300.0))

    class _Holder:
        async def __aenter__(self) -> CatalogService:
            return service

        async def __aexit__(self, *exc: object) -> None:
            return None

    monkeypatch.setattr(prematch_module, "catalog_for", lambda settings: _Holder())
    monkeypatch.setattr(library_jobs, "catalog_for", lambda settings: _Holder())
    reset_semaphore()
    return nyaa, qbit


# --- Helpers ---------------------------------------------------------------------


def make_sample(path: Path, seconds: int, size: str) -> Path:
    """An H.264 (High, 8-bit 4:2:0) + AAC-LC MKV made by the real ffmpeg."""
    assert FFMPEG is not None
    path.parent.mkdir(parents=True, exist_ok=True)
    done = subprocess.run(
        [
            FFMPEG,
            "-nostdin",
            "-hide_banner",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            f"testsrc2=s={size}:r=24:d={seconds}",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=440:duration={seconds}",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-metadata:s:a:0",
            "language=jpn",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-profile:v",
            "high",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            str(path),
        ],
        capture_output=True,
        check=False,
        timeout=60,
    )
    assert done.returncode == 0, done.stderr.decode("utf-8", "replace")[-2000:]
    return path


async def wait_until(what: str, condition: Any, timeout: float = 30.0) -> Any:
    """Poll ``condition`` (sync or async) every 20 ms until truthy, or fail."""
    deadline = monotonic() + timeout
    while monotonic() < deadline:
        result = condition()
        if asyncio.iscoroutine(result):
            result = await result
        if result:
            return result
        await asyncio.sleep(0.02)
    raise AssertionError(f"timed out after {timeout:.0f}s waiting for {what}")


async def jobs_of(factory: SessionFactory, job_type: str) -> list[Job]:
    async with factory() as session:
        rows = await session.scalars(select(Job).where(Job.type == job_type).order_by(Job.id))
        return list(rows.all())


async def count(factory: SessionFactory, model: Any, *where: Any) -> int:
    async with factory() as session:
        return int(await session.scalar(select(func.count()).select_from(model).where(*where)) or 0)


async def assert_no_mal(factory: SessionFactory) -> None:
    """No ``mal_write_log`` row and no ``mal_*`` job: nothing for MyAnimeList."""
    assert await mal_trace(factory) == ([], [])


# --- 1. Keep one episode ------------------------------------------------------------


async def test_keeping_one_unlisted_episode_end_to_end(
    api_factory: SessionFactory,
    settings: Settings,
    client: AsyncClient,
    stubs: tuple[NyaaStub, QbitStub],
) -> None:
    started = monotonic()
    nyaa, qbit = stubs

    # --- 0. A show on nobody's list, every episode aired; MAL linked -------------------
    user = await add_user(api_factory, EMAIL, PASSWORD)
    await link_user(api_factory, settings, user_id=user.id)
    async with api_factory() as session:
        anime = Anime(
            anilist_id=FRIEREN_ID,
            title_romaji="Sousou no Frieren",
            title_english="Frieren: Beyond Journey's End",
            status="FINISHED",
            format="TV",
            episodes=28,
            summary_source="anilist",
            detail_source="anilist",
            refreshed_at=datetime.now(UTC),
        )
        session.add(anime)
        await session.flush()
        episodes = await make_episodes(session, anime, 28)
        await set_setting(session, "preferred_groups", ["SubsPlease"])
        await session.commit()
        # Episode 7: the Nyaa fixture is episode 7's.
        episode_id = episodes[6].id
        other_id = episodes[9].id
    await login(client, EMAIL, PASSWORD)
    assert await count(api_factory, ListEntry) == 0

    async def only_this_episode_fetched() -> None:
        searches = await jobs_of(api_factory, SEARCH_RELEASE)
        assert {job.payload["episode_id"] for job in searches} <= {episode_id}
        async with api_factory() as session:
            fetched = (await session.scalars(select(Torrent.episode_id))).all()
            wanted = (await session.scalars(select(Want.episode_id))).all()
        assert set(fetched) <= {episode_id}, fetched
        assert set(wanted) <= {episode_id}, wanted
        assert len(qbit.added) <= 1, qbit.added
        assert await count(api_factory, ListEntry) == 0, "no list entry is created"
        await assert_no_mal(api_factory)

    # --- 1. The press: 202 fetching, one search queued ---------------------------------
    pressed = await client.post(f"/api/episodes/{episode_id}/keep")
    assert pressed.status_code == 202, pressed.text
    assert pressed.json()["state"] == "fetching"
    assert len(await jobs_of(api_factory, SEARCH_RELEASE)) == 1
    await only_this_episode_fetched()

    # The unchanged offline route on a second, not-ready episode: 404, nothing written.
    jobs_before = await count(api_factory, Job)
    refused = await client.post(f"/api/episodes/{other_id}/offline")
    assert refused.status_code == 404, refused.text
    assert await count(api_factory, Job) == jobs_before
    assert await count(api_factory, OfflineCopy) == 0
    assert await count(api_factory, Want, Want.episode_id == other_id) == 0
    assert (await episode_row(api_factory, other_id)).state is EpisodeState.NOT_WANTED

    # --- 2. Searched once, one single added ------------------------------------------
    await run_next(api_factory, settings, SEARCH_RELEASE, episode_id=episode_id)
    assert nyaa.queries, "the search asked Nyaa"
    # Every query is for episode 7 (its forms, then the season and batch fallbacks).
    numbers = {
        n for query in nyaa.queries for n in re.findall(r"(?<![\d.])\d{1,3}(?![\d.])", query)
    }
    assert numbers <= {"07", "01"}, nyaa.queries  # S01E07
    assert len(qbit.added) == 1 and SUBSPLEASE_1080 in qbit.added[0]["urls"]
    assert (await episode_row(api_factory, episode_id)).state is EpisodeState.DOWNLOADING
    await only_this_episode_fetched()

    # --- 3. The download lands: the sample stands in for the finished file -------------
    source = make_sample(
        settings.downloads_dir / str(episode_id) / FILE_NAME, KEEP_SAMPLE_SECONDS, "640x360"
    )
    size = source.stat().st_size
    qbit.add_torrent(
        SUBSPLEASE_1080,
        name=FILE_NAME,
        progress=1.0,
        state="stalledUP",
        size=size,
        num_complete=40,
        completion_on=int(datetime.now(UTC).timestamp()),
        content_path=f"/data/downloads/{episode_id}/{FILE_NAME}",
    )
    qbit.add_files(SUBSPLEASE_1080, [FILE_NAME], size=size, progress=1.0)
    await enqueue_one(api_factory, POLL_QBIT)
    await run_next(api_factory, settings, POLL_QBIT)
    await run_next(api_factory, settings, MATCH_FILE)
    assert (await episode_row(api_factory, episode_id)).state is EpisodeState.MATCHED

    # --- 4. Prepared with the real ffmpeg -----------------------------------------------
    async with api_factory() as session:
        prepare = await session.scalar(
            select(Job).where(
                Job.type.in_(("remux", "transcode")),
                Job.status == JobStatus.PENDING,
                Job.payload["episode_id"].as_integer() == episode_id,
            )
        )
        assert prepare is not None, "the match queued the prepare job"
        prepare_type = prepare.type
    await run_next(api_factory, settings, prepare_type, episode_id=episode_id)
    assert (await episode_row(api_factory, episode_id)).state is EpisodeState.READY
    async with api_factory() as session:
        rendition = await session.scalar(
            select(Rendition).where(Rendition.episode_id == episode_id)
        )
        assert rendition is not None and Path(rendition.playlist_path).is_file()
        assert rendition.duration == pytest.approx(KEEP_SAMPLE_SECONDS, abs=1.5)
    await only_this_episode_fetched()

    standing = await client.get(f"/api/episodes/{episode_id}/keep")
    assert standing.status_code == 200, standing.text
    assert standing.json()["state"] == "ready"

    # --- 5. The small copy, made by the real ffmpeg -------------------------------------
    asked = await client.post(f"/api/episodes/{episode_id}/offline")
    assert asked.status_code == 202, asked.text
    assert asked.json()["state"] in ("queued", "preparing")
    await run_next(api_factory, settings, OFFLINE_ENCODE, episode_id=episode_id)
    copy = await client.post(f"/api/episodes/{episode_id}/offline")
    assert copy.status_code == 202, copy.text
    assert copy.json()["state"] == "available", copy.json()
    url = copy.json()["url"]
    assert url == f"/media/{episode_id}/offline.mp4"
    downloaded = await client.get(url)
    assert downloaded.status_code == 200 and len(downloaded.content) == copy.json()["size"]

    # Still kept until a device of the user's says it holds it.
    await enqueue_one(api_factory, COMPUTE_WANTS)
    await run_next(api_factory, settings, COMPUTE_WANTS)
    async with api_factory() as session:
        want = await session.get(Want, (user.id, episode_id))
        assert want is not None and want.kept_at is not None and want.dropped_at is None
    await only_this_episode_fetched()

    # --- 6. The device reports it: the next compute_wants shelves it -------------------
    reported = await client.put(
        f"/api/devices/{DEVICE}/holdings", json={"episode_ids": [episode_id]}
    )
    assert reported.status_code == 204, reported.text
    await enqueue_one(api_factory, COMPUTE_WANTS)
    await run_next(api_factory, settings, COMPUTE_WANTS)
    async with api_factory() as session:
        want = await session.get(Want, (user.id, episode_id))
        assert want is not None
        assert want.kept_at is None
        assert want.dropped_at is not None and want.drop_reason == REASON_KEPT_ON_DEVICE
    assert (await client.get(f"/api/episodes/{episode_id}/keep")).status_code == 404

    # --- 7. Exactly one episode, from first to last -------------------------------------
    await only_this_episode_fetched()
    assert len(await jobs_of(api_factory, SEARCH_RELEASE)) == 1
    assert {job.payload["episode_id"] for job in await jobs_of(api_factory, OFFLINE_ENCODE)} == {
        episode_id
    }
    async with api_factory() as session:
        prepared = (await session.scalars(select(Rendition.episode_id))).all()
    assert list(prepared) == [episode_id]

    elapsed = monotonic() - started
    assert elapsed < BUDGET_SECONDS, f"the flow took {elapsed:.0f}s"
    print(f"\nM22 keep flow: {elapsed:.1f}s ({prepare_type})")


# --- 2. Stop a real transcode -------------------------------------------------------


def _processes() -> list[tuple[int, int, int, str]]:
    """``(pid, ppid, pgid, command)`` of every process, from ``ps``."""
    out = subprocess.run(
        ["ps", "-A", "-o", "pid=,ppid=,pgid=,command="],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    rows: list[tuple[int, int, int, str]] = []
    for line in out.splitlines():
        parts = line.split(None, 3)
        if len(parts) == 4:
            rows.append((int(parts[0]), int(parts[1]), int(parts[2]), parts[3]))
    return rows


def encoding_ffmpeg(source: Path) -> tuple[int, int] | None:
    """``(pid, pgid)`` of this process's child ffmpeg encoding ``source``.

    The encode runs in its staging directory (relative output paths), so it is
    told apart from the probes and the filter check by its input and encoder.
    """
    me = os.getpid()
    for pid, ppid, pgid, command in _processes():
        binary = command.split(" ", 1)[0]
        if (
            ppid == me
            and binary.endswith("ffmpeg")
            and str(source) in command
            and "libx264" in command
        ):
            return pid, pgid
    return None


def group_alive(pgid: int) -> bool:
    """Whether any process (a zombie included) is still in the group."""
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    return True


@pytest.fixture
async def admin(api_app: FastAPI, api_factory: SessionFactory) -> AsyncIterator[AsyncClient]:
    await add_user(api_factory, ADMIN_EMAIL, ADMIN_PASSWORD, role=UserRole.ADMIN)
    async with api_transport(api_app) as http:
        yield await login(http, ADMIN_EMAIL, ADMIN_PASSWORD)


@pytest.fixture
def ffmpeg_groups() -> Iterator[list[int]]:
    """Process groups the test saw; killed at teardown if a failure left one."""
    seen: list[int] = []
    yield seen
    for pgid in seen:
        if group_alive(pgid):
            os.killpg(pgid, signal.SIGKILL)


async def test_stopping_a_real_transcode_kills_ffmpeg_and_a_retry_reaches_ready(
    api_factory: SessionFactory,
    settings: Settings,
    admin: AsyncClient,
    disk: None,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    ffmpeg_groups: list[int],
) -> None:
    started = monotonic()
    reset_semaphore()
    monkeypatch.setattr(loop_module, "STOP_POLL_SECONDS", 0.05)

    async with api_factory() as session:
        anime = await make_anime(session, anilist_id=982201, status="FINISHED", episodes=3)
        episode = (await make_episodes(session, anime, 3))[0]
        episode.state = EpisodeState.MATCHED
        source = make_sample(
            settings.downloads_dir / str(episode.id) / "[Arc-tests] Stop me - 01 [360p].mkv",
            STOP_SAMPLE_SECONDS,
            "640x360",
        )
        session.add(
            MediaFile(
                episode_id=episode.id,
                path=str(source),
                size=source.stat().st_size,
                review_state=ReviewState.AUTO,
            )
        )
        await session.flush()
        job = await enqueue_transcode(session, episode.id)
        await session.commit()
        episode_id, job_id = episode.id, job.id
    output_dir = output_dir_for(settings, episode_id)
    staging_glob = f"{output_dir.name}.tmp-*"

    stop_worker = asyncio.Event()
    with caplog.at_level(logging.DEBUG):
        worker = asyncio.create_task(
            loop_module.run_worker_loop(
                api_factory,
                settings,
                stop_worker,
                worker_id="m22-flow:1",
                concurrency=1,
                poll_interval=0.05,
            )
        )
        try:
            # --- 1. ffmpeg really encoding: its process seen, not slept for -------------
            found = await wait_until(
                "the real ffmpeg encode to start",
                lambda: encoding_ffmpeg(source),
                timeout=30,
            )
            pid, pgid = found
            ffmpeg_groups.append(pgid)
            assert pgid == pid, "ffmpeg leads a process group of its own"
            assert (await episode_row(api_factory, episode_id)).state is EpisodeState.PREPARING
            assert list(settings.renditions_dir.glob(staging_glob)), "a staging dir exists"

            # --- 2. Stop through the admin route ----------------------------------------
            stopped = await admin.post(f"/api/jobs/{job_id}/stop")
            assert stopped.status_code == 202, stopped.text

            async def cancelled() -> bool:
                async with api_factory() as session:
                    row = await session.get(Job, job_id)
                    return row is not None and row.status is JobStatus.CANCELLED

            await wait_until("the job to end cancelled", cancelled, timeout=20)
            assert not group_alive(pgid), "ffmpeg's process group outlived the stop"
            assert encoding_ffmpeg(source) is None
            async with api_factory() as session:
                row = await session.get(Job, job_id)
                assert row is not None and row.status is JobStatus.CANCELLED
                assert row.last_error is not None
                assert row.last_error.startswith(f"Stopped by an admin ({ADMIN_EMAIL}) at ")
                assert row.payload["error_tail"] == STOPPED_REASON
            stopped_episode = await episode_row(api_factory, episode_id)
            assert stopped_episode.state is EpisodeState.FAILED
            assert list(settings.renditions_dir.glob(staging_glob)) == []
            assert not output_dir.exists()

            # --- 3. Retry through the admin route: the same loop takes it to ready -------
            retried = await admin.post(f"/api/jobs/{job_id}/retry")
            assert retried.status_code == 200, retried.text

            async def ready() -> bool:
                return (await episode_row(api_factory, episode_id)).state is EpisodeState.READY

            await wait_until("the retried encode to reach ready", ready, timeout=90)
            done = await wait_until(
                "the retried job to finish",
                lambda: _job_done(api_factory, job_id),
                timeout=10,
            )
            assert done
        finally:
            stop_worker.set()
            await asyncio.wait_for(worker, timeout=30)

    async with api_factory() as session:
        rendition = await session.scalar(
            select(Rendition).where(Rendition.episode_id == episode_id)
        )
        assert rendition is not None and Path(rendition.playlist_path).is_file()
        assert rendition.duration == pytest.approx(STOP_SAMPLE_SECONDS, abs=2.0)
    assert list(settings.renditions_dir.glob(staging_glob)) == []
    assert encoding_ffmpeg(source) is None

    illegal = [
        record
        for record in caplog.records
        if "IllegalStateChangeError" in record.getMessage()
        or (record.exc_text and "IllegalStateChangeError" in record.exc_text)
        or (record.exc_info and "IllegalStateChangeError" in repr(record.exc_info[1]))
    ]
    assert illegal == [], [record.getMessage() for record in illegal]
    assert any(r.getMessage() == "prepare job stopped by an admin" for r in caplog.records), (
        "the log was captured"
    )

    elapsed = monotonic() - started
    assert elapsed < BUDGET_SECONDS, f"the flow took {elapsed:.0f}s"
    print(f"\nM22 stop flow: {elapsed:.1f}s")


async def _job_done(factory: SessionFactory, job_id: int) -> bool:
    async with factory() as session:
        row = await session.get(Job, job_id)
        return row is not None and row.status is JobStatus.DONE


# --- 3. Forgot password -----------------------------------------------------------


@dataclass
class FakeSmtp:
    """A minimal SMTP server: EHLO/HELO, MAIL, RCPT, DATA, RSET, NOOP, QUIT."""

    messages: list[EmailMessage] = field(default_factory=list)
    connections: int = 0
    arrived: asyncio.Event = field(default_factory=asyncio.Event)

    async def handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.connections += 1

        async def reply(line: str) -> None:
            writer.write(line.encode("ascii") + b"\r\n")
            await writer.drain()

        try:
            await reply("220 fake.arc.test ESMTP")
            while True:
                raw = await reader.readline()
                if not raw:
                    return
                verb = raw.decode("ascii", "replace").strip().split(" ", 1)[0].upper()
                if verb in ("EHLO", "HELO"):
                    await reply("250 fake.arc.test")
                elif verb in ("MAIL", "RCPT", "RSET", "NOOP"):
                    await reply("250 OK")
                elif verb == "DATA":
                    await reply("354 End data with <CR><LF>.<CR><LF>")
                    lines: list[bytes] = []
                    while True:
                        line = await reader.readline()
                        if line in (b".\r\n", b""):
                            break
                        lines.append(line[1:] if line.startswith(b"..") else line)
                    parsed = email.message_from_bytes(b"".join(lines), policy=email.policy.default)
                    assert isinstance(parsed, EmailMessage)
                    self.messages.append(parsed)
                    self.arrived.set()
                    await reply("250 OK queued")
                elif verb == "QUIT":
                    await reply("221 Bye")
                    return
                else:
                    await reply("502 Command not implemented")
        finally:
            writer.close()

    def bodies(self) -> list[str]:
        return [str(message.get_content()) for message in self.messages]


@pytest.fixture
async def smtp() -> AsyncIterator[tuple[FakeSmtp, int]]:
    fake = FakeSmtp()
    server = await asyncio.start_server(fake.handle, "127.0.0.1", 0)
    port = int(server.sockets[0].getsockname()[1])
    try:
        yield fake, port
    finally:
        server.close()
        await server.wait_closed()


async def run_due(factory: SessionFactory, settings: Settings) -> list[tuple[str, JobStatus]]:
    """Claim and run every due job, as the worker would; ``(type, outcome)`` each."""
    ran: list[tuple[str, JobStatus]] = []
    while True:
        async with factory() as session:
            job = await claim_one(session, "m22-flow:mail")
        if job is None:
            return ran
        ran.append((job.type, await run_job(job, factory, settings)))


@pytest.fixture
def mail_settings(settings: Settings, smtp: tuple[FakeSmtp, int]) -> Settings:
    """The app's SMTP settings pointed at the fake server, plain SMTP."""
    _, port = smtp
    return settings.model_copy(
        update={
            "smtp_host": "127.0.0.1",
            "smtp_port": port,
            "smtp_tls": "none",
            "smtp_from": "Arc <arc@arc.test>",
            "smtp_timeout_seconds": 10.0,
        }
    )


@pytest.fixture
def mail_app(
    mail_settings: Settings, pg_engine: AsyncEngine, api_factory: SessionFactory
) -> FastAPI:
    """Built at set-up, as ``api_app`` is: ``create_app`` resets the root
    logger's handlers, and one made inside the test would take ``caplog``'s."""
    app = create_app(mail_settings)
    app.state.engine = pg_engine
    app.state.session_factory = api_factory
    return app


async def test_forgot_password_through_a_real_smtp_socket(
    api_factory: SessionFactory,
    mail_settings: Settings,
    mail_app: FastAPI,
    smtp: tuple[FakeSmtp, int],
    caplog: pytest.LogCaptureFixture,
) -> None:
    started = monotonic()
    fake, _ = smtp
    app = mail_app
    await add_user(api_factory, EMAIL, PASSWORD)

    with caplog.at_level(logging.DEBUG):
        async with api_transport(app) as old, api_transport(app) as anon:
            await login(old, EMAIL, PASSWORD)
            assert (await old.get("/api/auth/me")).status_code == 200
            assert (await anon.get("/api/auth/options")).json() == {"password_reset_email": True}

            # --- 1. Forgot → the email job → one message over the socket ----------------
            known = await anon.post("/api/auth/password/forgot", json={"email": EMAIL})
            assert known.status_code == 202, known.text
            ran = await run_due(api_factory, mail_settings)
            assert ran == [("password_reset_email", JobStatus.DONE)], ran
            await asyncio.wait_for(fake.arrived.wait(), timeout=10)
            assert len(fake.messages) == 1
            message = fake.messages[0]
            assert message["To"] == EMAIL
            body = fake.bodies()[0]
            link = RESET_LINK.search(body)
            assert link is not None, body
            token = link.group(1)

            # --- 2. The link opens, the new password is set -----------------------------
            shown = await anon.get(f"/api/auth/password/reset/{token}")
            assert shown.status_code == 200, shown.text
            done = await anon.post(
                f"/api/auth/password/reset/{token}", json={"password": NEW_PASSWORD}
            )
            assert done.status_code in (200, 204), done.text
            assert (await anon.get(f"/api/auth/password/reset/{token}")).status_code == 404

            # --- 3. The old session is refused; the new password signs in --------------
            assert (await old.get("/api/auth/me")).status_code == 401
            refused = await anon.post(
                "/api/auth/login", json={"email": EMAIL, "password": PASSWORD}
            )
            assert refused.status_code == 401
            async with api_transport(app) as fresh:
                await login(fresh, EMAIL, NEW_PASSWORD)
                assert (await fresh.get("/api/auth/me")).json()["email"] == EMAIL

            # Any notification the reset queued goes out too; then the count is fixed.
            await run_due(api_factory, mail_settings)
            sent_for_known = len(fake.messages)
            connections_for_known = fake.connections

            # --- 4. An unknown address: the same answer, and no mail -------------------
            unknown = await anon.post(
                "/api/auth/password/forgot", json={"email": "nobody-here@arc.test"}
            )
            assert unknown.status_code == known.status_code
            assert unknown.content == known.content
            ran = await run_due(api_factory, mail_settings)
            assert ran == [("password_reset_email", JobStatus.DONE)], ran
            assert len(fake.messages) == sent_for_known
            assert fake.connections == connections_for_known, "not even a connection"

    # --- 5. No log record carries the token ---------------------------------------------
    # The test's own HTTP client (``httpx``) logs the URLs it requests, the
    # token's among them; that is this test talking, not the server.
    server_records = [r for r in caplog.records if not r.name.startswith(("httpx", "httpcore"))]
    assert any(r.name.startswith("arc") for r in server_records), "the server's log was captured"
    leaked = [r for r in server_records if token in r.getMessage() or token in repr(r.__dict__)]
    assert leaked == [], [(r.name, r.getMessage()) for r in leaked]
    async with api_factory() as session:
        stored = (await session.scalars(select(Job.payload))).all()
        errors = (await session.scalars(select(Job.last_error))).all()
        tails = (await session.scalars(select(Job.log_tail))).all()
    assert token not in repr((stored, errors, tails))

    elapsed = monotonic() - started
    assert elapsed < BUDGET_SECONDS, f"the flow took {elapsed:.0f}s"
