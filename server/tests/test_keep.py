"""M22 T6: keep one episode for a device (FR-A17), the service and the reconciler.

Keep offline on an aired episode the server lacks wants it for that user,
outside K and the device skip, until a device of theirs reports holding it
(shelved ``kept_on_device``), they finish it (deleted), it goes D days without
a press (dropped or deleted, the download cancelled) or they withdraw it. At
most ``keep_max_open`` open; refused while paused or held for storage, and for
an un-aired episode; a ready episode writes nothing. The HTTP half is in
``test_keep_api.py``.

The reconciler reads the wall clock for its own guard, so these build their
moments from the real one.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from arc.db import SessionFactory
from arc.models import (
    DEFAULT_SETTINGS,
    Anime,
    Episode,
    EpisodeState,
    Job,
    JobStatus,
    ListEntry,
    ListStatus,
    MalWriteLog,
    Rewatch,
    Torrent,
    Trip,
    TripEpisode,
    TripEpisodeState,
    TripState,
    User,
    Walk,
    Want,
    WatchProgress,
)
from arc.services.acquisition import rules
from arc.services.acquisition.demand import (
    ACQUISITION_PAUSED,
    DEMAND_CAP,
    NOT_AIRED,
    STORAGE_HELD,
    DemandRefused,
    demand,
    open_demands,
)
from arc.services.acquisition.demand import withdraw as withdraw_demand
from arc.services.acquisition.holdings import replace_holdings
from arc.services.acquisition.keep import (
    KEEP_CAP,
    RESTAMP_EVERY,
    KeepGate,
    KeepRefused,
    keep,
    keep_cap_message,
    keep_gate,
    kept_by,
    open_keeps,
    withdraw_keep,
)
from arc.services.acquisition.names import (
    COMPUTE_WANTS,
    DEMAND_PRIORITY,
    QBIT_CANCEL,
    QBIT_TOP,
    SEARCH_RELEASE,
)
from arc.services.acquisition.qbit import QBIT_CANCELLED
from arc.services.acquisition.rules import (
    DEMAND_MAX_OPEN_KEY,
    KEEP_MAX_OPEN_KEY,
    MAX_KEEP_MAX_OPEN,
    PAUSED_KEY,
    SLOT_CAP_KEY,
    keep_max_open,
)
from arc.services.acquisition.wants import (
    REASON_KEPT_ON_DEVICE,
    REASON_WITHDRAWN,
    STALE_DROP_REASON,
    UNAVAILABLE_RETRY,
    _live_wants,
    compute_wants,
)
from arc.services.catalog.airing import FINISHED, RELEASING
from arc.services.mal.names import PUSH as MAL_PUSH
from arc.services.retention.sweep import REASON_DROPPED, retention_plan
from arc.services.settings import SettingsInvalid, validate
from tests.acquisition_helpers import (
    acquisition_settings,
    fake_free_space,
    make_anime,
    make_entry,
    make_episodes,
    make_user,
    set_setting,
)
from tests.retention_helpers import make_retained_episode

DEVICE = "0b7c3f2e-5d3a-4c1b-9a8e-1f2d3c4b5a69"
LENGTH = 1440.0
D = timedelta(days=int(DEFAULT_SETTINGS["unwatched_days_d"]))
G = timedelta(days=int(DEFAULT_SETTINGS["grace_days_g"]))

pg = pytest.mark.pg


def real() -> datetime:
    return datetime.now(UTC)


# --- pure ------------------------------------------------------------------------------


def test_the_setting_is_seeded_at_five_and_bounded_0_to_20() -> None:
    assert DEFAULT_SETTINGS["keep_max_open"] == 5
    assert MAX_KEEP_MAX_OPEN == 20
    for value in (0, 1, 5, 20):
        assert validate({"keep_max_open": value}) == {"keep_max_open": value}
    for value in (-1, 21, True, "5", 2.5):
        with pytest.raises(SettingsInvalid):
            validate({"keep_max_open": value})


def test_the_gate_refuses_in_the_keeps_order() -> None:
    assert KeepGate().refusal() is None
    full = KeepGate(open=(), max_open=0, paused=True, held=True)
    refused = full.refusal()
    assert refused is not None and refused.code == ACQUISITION_PAUSED
    held = KeepGate(held=True).refusal()
    assert held is not None and held.code == STORAGE_HELD


def test_the_cap_sentence() -> None:
    assert keep_cap_message(5) == (
        "You already have 5 episodes waiting to be kept offline. "
        "Wait for one to finish downloading or stop waiting for one first."
    )
    assert "1 episode waiting" in keep_cap_message(1)


# --- helpers ---------------------------------------------------------------------------


async def a_show(
    session: AsyncSession, anilist_id: int, *, status: str = FINISHED, aired: int = 12
) -> tuple[Anime, list[Episode]]:
    anime = await make_anime(session, anilist_id=anilist_id, status=status, episodes=12)
    return anime, await make_episodes(session, anime, 12, aired_through=aired)


async def live(session: AsyncSession, user: User) -> set[int]:
    rows = await session.scalars(
        select(Want.episode_id).where(Want.user_id == user.id, Want.dropped_at.is_(None))
    )
    return set(rows.all())


async def pending(session: AsyncSession, job_type: str) -> list[Job]:
    rows = await session.scalars(
        select(Job).where(Job.type == job_type, Job.status == JobStatus.PENDING)
    )
    return list(rows.all())


async def downloading(session: AsyncSession, episode: Episode, info_hash: str) -> Torrent:
    episode.state = EpisodeState.DOWNLOADING
    torrent = Torrent(
        episode_id=episode.id, info_hash=info_hash, qbit_state="downloading", progress=0.4
    )
    session.add(torrent)
    await session.flush()
    return torrent


async def finished(session: AsyncSession, user: User, episode: Episode, at: datetime) -> None:
    row = await session.get(WatchProgress, (user.id, episode.id))
    if row is None:
        row = WatchProgress(user_id=user.id, episode_id=episode.id, position_s=0.0)
        session.add(row)
    row.position_s = LENGTH
    row.duration_s = LENGTH
    row.completed = True
    row.completed_at = row.completed_at or at
    row.finished_at = at
    await session.flush()


async def pending_trip(session: AsyncSession, user: User, anime: Anime, episode: Episode) -> Trip:
    """An active trip of the user's waiting on ``episode`` (FR-A12)."""
    trip = Trip(
        user_id=user.id,
        anime_id=anime.id,
        first_number=episode.number,
        last_number=episode.number,
        count=1,
        state=TripState.ACTIVE,
        deadline_at=real() + timedelta(days=7),
    )
    session.add(trip)
    await session.flush()
    session.add(TripEpisode(trip_id=trip.id, episode_id=episode.id, state=TripEpisodeState.PENDING))
    await session.flush()
    return trip


async def report(session: AsyncSession, user: User, episode_ids: list[int], at: datetime) -> None:
    await replace_holdings(
        session, user_id=user.id, device_id=DEVICE, episode_ids=episode_ids, now=at
    )


# --- the keep --------------------------------------------------------------------------


@pg
async def test_a_keep_on_an_unlisted_show_is_wanted_outside_k_and_the_device_skip(
    db_session: AsyncSession,
) -> None:
    """T6 acceptance 1: want, search started at the demand's priority, outside K, not
    device-skipped (a report older than the press does not end it)."""
    # K = 1, and another show of the user's holds the one slot.
    await set_setting(db_session, SLOT_CAP_KEY, 1)
    user = await make_user(db_session, "keep-unlisted@arc.test")
    busy, _ = await a_show(db_session, 981001, status=RELEASING, aired=6)
    await make_entry(db_session, user, busy, progress=0)
    anime, rows = await a_show(db_session, 981002)
    await report(db_session, user, [rows[2].id], real() - timedelta(hours=1))

    outcome = await keep(db_session, user_id=user.id, episode=rows[2], now=real())

    assert outcome.want is not None and outcome.want.kept_at is not None
    assert outcome.started and rows[2].state is EpisodeState.WANTED
    searches = await pending(db_session, SEARCH_RELEASE)
    assert [job.priority for job in searches if job.payload["episode_id"] == rows[2].id] == [
        DEMAND_PRIORITY
    ]
    assert await pending(db_session, COMPUTE_WANTS)
    await compute_wants(db_session)
    await compute_wants(db_session)

    assert rows[2].id in await live(db_session, user)
    want = await db_session.get(Want, (user.id, rows[2].id))
    assert want is not None and want.kept_at is not None and not want.trip
    # Never an occupant: the busy show keeps its slot and the kept show takes none.
    _, occupied = await _live_wants(db_session, [user.id])
    assert (user.id, anime.id) not in occupied
    # Nothing else of the kept show is fetched (no list window, no extra episodes).
    assert {row.id for row in rows} & await live(db_session, user) == {rows[2].id}
    # No list entry was written for it (FR-A9: imports stay dormant; Arc adds none).
    entry = await db_session.scalar(
        select(ListEntry).where(ListEntry.user_id == user.id, ListEntry.anime_id == anime.id)
    )
    assert entry is None


@pg
async def test_a_ready_episode_writes_no_row(db_session: AsyncSession) -> None:
    _, rows = await a_show(db_session, 981003)
    rows[0].state = EpisodeState.READY
    user = await make_user(db_session, "keep-ready@arc.test")

    outcome = await keep(db_session, user_id=user.id, episode=rows[0], now=real())

    assert outcome.want is None
    assert await db_session.get(Want, (user.id, rows[0].id)) is None
    assert await pending(db_session, COMPUTE_WANTS) == []


@pg
async def test_an_unaired_episode_is_refused(db_session: AsyncSession) -> None:
    _, rows = await a_show(db_session, 981004, status=RELEASING, aired=4)
    user = await make_user(db_session, "keep-unaired@arc.test")

    with pytest.raises(KeepRefused) as refused:
        await keep(db_session, user_id=user.id, episode=rows[6], now=real())

    assert refused.value.code == NOT_AIRED
    assert await db_session.get(Want, (user.id, rows[6].id)) is None


@pg
async def test_paused_refuses_a_keep_that_needs_fetching_only(db_session: AsyncSession) -> None:
    _, rows = await a_show(db_session, 981005)
    user = await make_user(db_session, "keep-paused@arc.test")
    await downloading(db_session, rows[1], "a" * 40)
    await set_setting(db_session, PAUSED_KEY, True)

    with pytest.raises(KeepRefused) as refused:
        await keep(db_session, user_id=user.id, episode=rows[0], now=real())
    assert refused.value.code == ACQUISITION_PAUSED
    assert await db_session.get(Want, (user.id, rows[0].id)) is None

    # Already downloading: nothing to start, so the pause does not hold it up;
    # it goes to the top of the client's queue.
    outcome = await keep(db_session, user_id=user.id, episode=rows[1], now=real())
    assert outcome.want is not None and outcome.topped
    assert [job.payload["episode_id"] for job in await pending(db_session, QBIT_TOP)] == [
        rows[1].id
    ]


@pg
async def test_a_storage_hold_refuses_a_keep(
    db_session: AsyncSession, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = acquisition_settings(tmp_path)
    fake_free_space(monkeypatch, rules, 1)
    _, rows = await a_show(db_session, 981006)
    user = await make_user(db_session, "keep-held@arc.test")

    with pytest.raises(KeepRefused) as refused:
        await keep(db_session, user_id=user.id, episode=rows[0], now=real(), settings=settings)

    assert refused.value.code == STORAGE_HELD
    assert await db_session.get(Want, (user.id, rows[0].id)) is None


@pg
async def test_the_sixth_keep_is_refused_with_the_five_open_ones(
    db_session: AsyncSession,
) -> None:
    assert await keep_max_open(db_session) == 5
    anime, rows = await a_show(db_session, 981007)
    user = await make_user(db_session, "keep-cap@arc.test")
    for row in rows[:5]:
        await keep(db_session, user_id=user.id, episode=row, now=real())

    with pytest.raises(KeepRefused) as refused:
        await keep(db_session, user_id=user.id, episode=rows[5], now=real())

    assert refused.value.code == KEEP_CAP
    assert refused.value.message == keep_cap_message(5)
    assert [found.episode_id for found in refused.value.open] == [row.id for row in rows[:5]]
    assert {found.anime_id for found in refused.value.open} == {anime.id}
    assert await db_session.get(Want, (user.id, rows[5].id)) is None

    # Pressing an open one again is never counted twice, and restamps it only
    # once the stamp is RESTAMP_EVERY old.
    before = await db_session.get(Want, (user.id, rows[1].id))
    assert before is not None and before.kept_at is not None
    first = before.kept_at
    again = await keep(db_session, user_id=user.id, episode=rows[1], now=real())
    assert again.already_open and not again.started
    assert again.want is not None and again.want.kept_at == first
    later = first + RESTAMP_EVERY
    again = await keep(db_session, user_id=user.id, episode=rows[1], now=later)
    assert again.want is not None and again.want.kept_at == later
    assert len(await open_keeps(db_session, user.id)) == 5

    # A keep a device has reported frees its place, as does a finished one.
    await report(db_session, user, [rows[0].id], real() + timedelta(seconds=1))
    await keep(db_session, user_id=user.id, episode=rows[5], now=real())
    await finished(db_session, user, rows[2], real() + timedelta(seconds=1))
    await keep(db_session, user_id=user.id, episode=rows[6], now=real())
    # And 0 is no cap.
    await set_setting(db_session, KEEP_MAX_OPEN_KEY, 0)
    for row in rows[7:12]:
        await keep(db_session, user_id=user.id, episode=row, now=real())


@pg
async def test_the_reader_is_clamped(db_session: AsyncSession) -> None:
    await set_setting(db_session, KEEP_MAX_OPEN_KEY, 500)
    assert await keep_max_open(db_session) == MAX_KEEP_MAX_OPEN
    await set_setting(db_session, KEEP_MAX_OPEN_KEY, "lots")
    assert await keep_max_open(db_session) == 5


@pg
async def test_two_keeps_at_the_cap_let_exactly_one_through(api_factory: SessionFactory) -> None:
    async with api_factory() as session:
        await set_setting(session, KEEP_MAX_OPEN_KEY, 3)
        _, rows = await a_show(session, 981008)
        user = await make_user(session, "keep-race@arc.test")
        for row in rows[:2]:
            await keep(session, user_id=user.id, episode=row, now=real())
        await session.commit()
        user_id, ids = user.id, [row.id for row in rows]

    async def press(episode_id: int) -> str:
        async with api_factory() as session:
            episode = await session.get(Episode, episode_id)
            assert episode is not None
            try:
                await keep(session, user_id=user_id, episode=episode, now=real())
            except KeepRefused as exc:
                await session.rollback()
                return exc.code
            await session.commit()
            return "accepted"

    outcomes = await asyncio.gather(*(press(episode_id) for episode_id in ids[2:6]))

    assert sorted(outcomes) == ["accepted", KEEP_CAP, KEEP_CAP, KEEP_CAP]
    async with api_factory() as session:
        kept = await session.scalars(
            select(Want.episode_id).where(Want.user_id == user_id, Want.kept_at.is_not(None))
        )
        assert len(kept.all()) == 3


# --- the endings -----------------------------------------------------------------------


@pg
async def test_a_device_report_after_the_press_shelves_it_kept_on_device(
    db_session: AsyncSession,
) -> None:
    _, rows = await a_show(db_session, 981009)
    user = await make_user(db_session, "keep-report@arc.test")
    pressed = real()
    await keep(db_session, user_id=user.id, episode=rows[3], now=pressed)
    rows[3].state = EpisodeState.READY

    # A report from before the press (or one that leaves it out) changes nothing.
    await report(db_session, user, [rows[3].id], pressed - timedelta(minutes=5))
    await compute_wants(db_session)
    want = await db_session.get(Want, (user.id, rows[3].id))
    assert want is not None and want.dropped_at is None and want.kept_at is not None
    assert await kept_by(db_session, user.id, rows[3].id)

    await report(db_session, user, [rows[3].id], real())
    assert not await kept_by(db_session, user.id, rows[3].id)
    await compute_wants(db_session)

    want = await db_session.get(Want, (user.id, rows[3].id), populate_existing=True)
    assert want is not None
    assert want.kept_at is None
    assert want.dropped_at is not None and want.drop_reason == REASON_KEPT_ON_DEVICE
    anchor = want.dropped_at
    # Left exactly as found on later runs: never relabelled, never restamped.
    await compute_wants(db_session)
    want = await db_session.get(Want, (user.id, rows[3].id), populate_existing=True)
    assert want is not None and want.drop_reason == REASON_KEPT_ON_DEVICE
    assert want.dropped_at == anchor


@pg
async def test_a_satisfied_keep_something_else_wants_lives_on_as_that(
    db_session: AsyncSession,
) -> None:
    """A pending trip episode of the user's is kept too: the report clears
    ``kept_at`` and the row stays live as the trip's."""
    anime, rows = await a_show(db_session, 981010)
    user = await make_user(db_session, "keep-trip@arc.test")
    await pending_trip(db_session, user, anime, rows[4])
    await keep(db_session, user_id=user.id, episode=rows[4], now=real())
    await compute_wants(db_session)
    want = await db_session.get(Want, (user.id, rows[4].id), populate_existing=True)
    assert want is not None and want.kept_at is not None and not want.trip

    await report(db_session, user, [rows[4].id], real() + timedelta(seconds=1))
    await compute_wants(db_session)

    want = await db_session.get(Want, (user.id, rows[4].id), populate_existing=True)
    assert want is not None and want.dropped_at is None
    assert want.kept_at is None and want.trip, "the trip's row again, trip-only"


@pg
async def test_finishing_a_kept_episode_deletes_the_row(db_session: AsyncSession) -> None:
    _, rows = await a_show(db_session, 981011)
    user = await make_user(db_session, "keep-finished@arc.test")
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())
    rows[0].state = EpisodeState.READY
    await finished(db_session, user, rows[0], real() + timedelta(seconds=1))

    await compute_wants(db_session)

    assert await db_session.get(Want, (user.id, rows[0].id), populate_existing=True) is None


@pg
async def test_an_earlier_finish_does_not_end_a_keep(db_session: AsyncSession) -> None:
    """Kept to watch again offline: a finish before the press is not the ending."""
    _, rows = await a_show(db_session, 981012)
    user = await make_user(db_session, "keep-rewatch-offline@arc.test")
    await finished(db_session, user, rows[0], real() - timedelta(days=3))
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())

    await compute_wants(db_session)

    want = await db_session.get(Want, (user.id, rows[0].id), populate_existing=True)
    assert want is not None and want.kept_at is not None and want.dropped_at is None


@pg
async def test_a_stale_keep_is_deleted_and_its_download_cancelled(
    db_session: AsyncSession,
) -> None:
    _, rows = await a_show(db_session, 981013)
    user = await make_user(db_session, "keep-stale@arc.test")
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())
    torrent = await downloading(db_session, rows[0], "b" * 40)
    want = await db_session.get(Want, (user.id, rows[0].id))
    assert want is not None
    # Polling is not a press: only kept_at counts. Pushed past D.
    want.kept_at = real() - D - timedelta(hours=1)
    await db_session.flush()

    await compute_wants(db_session)

    assert await db_session.get(Want, (user.id, rows[0].id), populate_existing=True) is None
    assert rows[0].state is EpisodeState.NOT_WANTED
    assert torrent.qbit_state == QBIT_CANCELLED
    assert [job.payload["episode_id"] for job in await pending(db_session, QBIT_CANCEL)] == [
        rows[0].id
    ]


@pg
async def test_a_stale_keep_on_a_ready_episode_is_dropped(db_session: AsyncSession) -> None:
    _, rows = await a_show(db_session, 981014)
    user = await make_user(db_session, "keep-stale-ready@arc.test")
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())
    rows[0].state = EpisodeState.READY
    want = await db_session.get(Want, (user.id, rows[0].id))
    assert want is not None
    want.kept_at = real() - D - timedelta(hours=1)
    await db_session.flush()

    await compute_wants(db_session)

    want = await db_session.get(Want, (user.id, rows[0].id), populate_existing=True)
    assert want is not None and want.drop_reason == STALE_DROP_REASON
    assert want.kept_at is None
    assert rows[0].state is EpisodeState.READY


@pg
async def test_withdraw_shelves_and_releases_and_is_idempotent(db_session: AsyncSession) -> None:
    _, rows = await a_show(db_session, 981015)
    user = await make_user(db_session, "keep-withdraw@arc.test")
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())
    assert rows[0].state is EpisodeState.WANTED

    assert await withdraw_keep(db_session, user_id=user.id, episode_id=rows[0].id, now=real())

    want = await db_session.get(Want, (user.id, rows[0].id), populate_existing=True)
    assert want is not None and want.kept_at is None
    assert want.drop_reason == REASON_WITHDRAWN
    assert rows[0].state is EpisodeState.NOT_WANTED
    assert not await withdraw_keep(db_session, user_id=user.id, episode_id=rows[0].id, now=real())
    # And a withdrawn keep on a downloading episode cancels it.
    await keep(db_session, user_id=user.id, episode=rows[1], now=real())
    torrent = await downloading(db_session, rows[1], "c" * 40)
    await withdraw_keep(db_session, user_id=user.id, episode_id=rows[1].id, now=real())
    assert torrent.qbit_state == QBIT_CANCELLED


@pg
async def test_withdrawing_one_users_keep_leaves_anothers(db_session: AsyncSession) -> None:
    _, rows = await a_show(db_session, 981016)
    alice = await make_user(db_session, "keep-alice@arc.test")
    bob = await make_user(db_session, "keep-bob@arc.test")
    await keep(db_session, user_id=alice.id, episode=rows[0], now=real())

    # Bob has no keep: nothing to withdraw, nothing touched.
    assert not await withdraw_keep(db_session, user_id=bob.id, episode_id=rows[0].id, now=real())
    assert await kept_by(db_session, alice.id, rows[0].id)
    assert not await kept_by(db_session, bob.id, rows[0].id)


# --- a demand and a keep on one episode ------------------------------------------------


@pg
async def test_a_demand_and_a_keep_coexist_and_each_cap_counts_its_own(
    db_session: AsyncSession,
) -> None:
    await set_setting(db_session, DEMAND_MAX_OPEN_KEY, 1)
    await set_setting(db_session, KEEP_MAX_OPEN_KEY, 1)
    _, rows = await a_show(db_session, 981017)
    user = await make_user(db_session, "keep-and-demand@arc.test")

    await demand(db_session, user_id=user.id, episode=rows[0], now=real())
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())

    want = await db_session.get(Want, (user.id, rows[0].id))
    assert want is not None and want.demanded_at is not None and want.kept_at is not None
    assert [found.episode_id for found in await open_demands(db_session, user.id)] == [rows[0].id]
    assert [found.episode_id for found in await open_keeps(db_session, user.id)] == [rows[0].id]
    with pytest.raises(DemandRefused) as by_demand:
        await demand(db_session, user_id=user.id, episode=rows[1], now=real())
    assert by_demand.value.code == DEMAND_CAP
    with pytest.raises(KeepRefused) as by_keep:
        await keep(db_session, user_id=user.id, episode=rows[1], now=real())
    assert by_keep.value.code == KEEP_CAP

    # Withdrawing the demand leaves the keep wanting the row, and the other way.
    await withdraw_demand(db_session, user_id=user.id, episode_id=rows[0].id, now=real())
    want = await db_session.get(Want, (user.id, rows[0].id), populate_existing=True)
    assert want is not None and want.dropped_at is None and want.kept_at is not None
    assert rows[0].state is EpisodeState.WANTED
    await demand(db_session, user_id=user.id, episode=rows[0], now=real())
    await withdraw_keep(db_session, user_id=user.id, episode_id=rows[0].id, now=real())
    want = await db_session.get(Want, (user.id, rows[0].id), populate_existing=True)
    assert want is not None and want.dropped_at is None and want.demanded_at is not None
    assert want.kept_at is None


@pg
async def test_a_satisfied_keep_leaves_an_open_demand_on_the_row(
    db_session: AsyncSession,
) -> None:
    _, rows = await a_show(db_session, 981018)
    user = await make_user(db_session, "keep-satisfied-demand@arc.test")
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())
    await demand(db_session, user_id=user.id, episode=rows[0], now=real())
    await report(db_session, user, [rows[0].id], real() + timedelta(seconds=1))

    await compute_wants(db_session)

    want = await db_session.get(Want, (user.id, rows[0].id), populate_existing=True)
    assert want is not None and want.dropped_at is None
    assert want.kept_at is None and want.demanded_at is not None


@pg
async def test_a_stale_demand_does_not_end_an_open_keep(db_session: AsyncSession) -> None:
    _, rows = await a_show(db_session, 981019)
    user = await make_user(db_session, "keep-stale-demand@arc.test")
    await demand(db_session, user_id=user.id, episode=rows[0], now=real())
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())
    await downloading(db_session, rows[0], "d" * 40)
    want = await db_session.get(Want, (user.id, rows[0].id))
    assert want is not None
    want.demanded_at = real() - D - timedelta(hours=1)
    await db_session.flush()

    await compute_wants(db_session)

    want = await db_session.get(Want, (user.id, rows[0].id), populate_existing=True)
    assert want is not None and want.dropped_at is None
    assert want.demanded_at is None and want.kept_at is not None
    assert rows[0].state is EpisodeState.DOWNLOADING


# --- keeps alongside every other source ------------------------------------------------


@pg
async def test_keeps_beside_window_demand_trip_and_walk_fetch_exactly_their_episodes(
    db_session: AsyncSession,
) -> None:
    """No double counting, no extra episodes: one row per (user, episode), and the
    wanted set is the union of the sources and nothing more."""
    user = await make_user(db_session, "keep-union@arc.test")
    listed, listed_rows = await a_show(db_session, 981020)
    await make_entry(db_session, user, listed, progress=4)  # window: episode 5
    walked, walked_rows = await a_show(db_session, 981021)
    db_session.add(Walk(user_id=user.id, anime_id=walked.id, after_number=2, touched_at=real()))
    tripped, tripped_rows = await a_show(db_session, 981022)
    await pending_trip(db_session, user, tripped, tripped_rows[0])

    # Keep the window's own episode, one past it (also demanded), the walk's
    # and the trip's episode.
    for row in (listed_rows[4], listed_rows[8], walked_rows[2], tripped_rows[0]):
        await keep(db_session, user_id=user.id, episode=row, now=real())
    await demand(db_session, user_id=user.id, episode=listed_rows[8], now=real())
    await compute_wants(db_session)
    await compute_wants(db_session)

    assert await live(db_session, user) == {
        listed_rows[4].id,
        listed_rows[8].id,
        walked_rows[2].id,
        tripped_rows[0].id,
    }
    rows = (await db_session.scalars(select(Want).where(Want.user_id == user.id))).all()
    assert len(rows) == 4
    # A kept trip episode is wanted for streaming too: not trip-only.
    assert not any(want.trip for want in rows)
    assert len(await open_keeps(db_session, user.id)) == 4
    assert len(await open_demands(db_session, user.id)) == 1
    # And none of them occupies a slot (FR-A10): only the window's and the
    # walk's own wants could, and those episodes are kept.
    _, occupied = await _live_wants(db_session, [user.id])
    assert occupied == {}
    # Each episode has exactly one search queued.
    counts = await db_session.execute(
        select(func.count()).select_from(Job).where(Job.type == SEARCH_RELEASE)
    )
    assert counts.scalar_one() == 4


@pg
async def test_a_kept_episode_with_a_dropped_stale_demand_is_not_a_demand_again(
    db_session: AsyncSession,
) -> None:
    """A dropped row a keep brings back loses its old ``demanded_at``: only a new
    click makes a demand."""
    _, rows = await a_show(db_session, 981023)
    user = await make_user(db_session, "keep-revive@arc.test")
    db_session.add(
        Want(
            user_id=user.id,
            episode_id=rows[0].id,
            demanded_at=real() - D - timedelta(days=2),
            dropped_at=real() - timedelta(days=1),
            drop_reason=STALE_DROP_REASON,
        )
    )
    await db_session.flush()

    await keep(db_session, user_id=user.id, episode=rows[0], now=real())

    want = await db_session.get(Want, (user.id, rows[0].id), populate_existing=True)
    assert want is not None and want.dropped_at is None and want.drop_reason is None
    assert want.demanded_at is None and want.kept_at is not None
    assert await open_demands(db_session, user.id) == []


# --- retention -------------------------------------------------------------------------


@pg
async def test_retention_keeps_a_kept_episode_until_the_device_report_then_g_after(
    db_session: AsyncSession, tmp_path: Path
) -> None:
    """T6 acceptance: a satisfied keep's files go after G, never before the report."""
    settings = acquisition_settings(tmp_path)
    now = real().replace(microsecond=0)
    episode = await make_retained_episode(
        db_session,
        settings,
        anilist_id=981024,
        state=EpisodeState.DOWNLOADED,
        ready_at=now - timedelta(days=60),
    )
    user = await make_user(db_session, "keep-retention@arc.test")
    await keep(db_session, user_id=user.id, episode=episode, now=now - timedelta(hours=1))
    episode.state = EpisodeState.READY
    await db_session.flush()
    await compute_wants(db_session)

    far = await retention_plan(db_session, settings, now=now + timedelta(days=90))
    assert episode.id not in {item.episode_id for item in far.deletable}, (
        "never before the device has it"
    )

    await report(db_session, user, [episode.id], real())
    await compute_wants(db_session)
    want = await db_session.get(Want, (user.id, episode.id), populate_existing=True)
    assert want is not None and want.drop_reason == REASON_KEPT_ON_DEVICE
    assert want.dropped_at is not None
    anchor = want.dropped_at

    before = await retention_plan(db_session, settings, now=anchor + G - timedelta(minutes=5))
    assert episode.id not in {item.episode_id for item in before.deletable}
    after = await retention_plan(db_session, settings, now=anchor + G + timedelta(minutes=5))
    due = [item for item in after.deletable if item.episode_id == episode.id]
    assert len(due) == 1 and due[0].reason.startswith(REASON_DROPPED)


# --- rewatch and MyAnimeList -----------------------------------------------------------


@pg
async def test_nothing_here_touches_the_list_a_rewatch_pass_or_myanimelist(
    db_session: AsyncSession,
) -> None:
    anime, rows = await a_show(db_session, 981025)
    user = await make_user(db_session, "keep-mal@arc.test")
    entry = await make_entry(db_session, user, anime, status=ListStatus.COMPLETED, progress=12)
    before = (entry.status, entry.progress, entry.score, entry.updated_at)
    db_session.add(Rewatch(user_id=user.id, anime_id=anime.id, started_at=real()))
    await db_session.flush()

    await keep(db_session, user_id=user.id, episode=rows[2], now=real())
    await compute_wants(db_session)
    await report(db_session, user, [rows[2].id], real() + timedelta(seconds=1))
    await compute_wants(db_session)
    await keep(db_session, user_id=user.id, episode=rows[3], now=real())
    await withdraw_keep(db_session, user_id=user.id, episode_id=rows[3].id, now=real())

    await db_session.refresh(entry)
    assert (entry.status, entry.progress, entry.score, entry.updated_at) == before
    assert (await db_session.scalars(select(Job).where(Job.type == MAL_PUSH))).all() == []
    assert (await db_session.scalars(select(MalWriteLog))).all() == []
    passes = (await db_session.scalars(select(Rewatch).where(Rewatch.user_id == user.id))).all()
    assert len(passes) == 1 and passes[0].ended_at is None


@pg
async def test_the_gate_reads_the_four_facts(db_session: AsyncSession) -> None:
    _, rows = await a_show(db_session, 981026)
    user = await make_user(db_session, "keep-gate@arc.test")
    await set_setting(db_session, KEEP_MAX_OPEN_KEY, 1)
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())

    gate = await keep_gate(db_session, user.id, settings=None)

    assert gate.open_ids == frozenset({rows[0].id}) and gate.max_open == 1
    refused = gate.refusal()
    assert refused is not None and refused.code == KEEP_CAP


# --- review round: the shared open definition, the lock, the missing cases ---------------


@pg
async def test_an_episode_that_became_ready_before_the_lock_is_not_kept(
    api_factory: SessionFactory,
) -> None:
    """S1: the state is read again under the want lock."""
    async with api_factory() as session:
        _, rows = await a_show(session, 981030)
        user = await make_user(session, "keep-became-ready@arc.test")
        await session.commit()
        user_id, episode_id = user.id, rows[0].id

    async with api_factory() as pressing:
        episode = await pressing.get(Episode, episode_id)
        assert episode is not None and episode.state is EpisodeState.NOT_WANTED
        # The download finishes in another session between the read and the keep.
        async with api_factory() as worker:
            row = await worker.get(Episode, episode_id)
            assert row is not None
            row.state = EpisodeState.READY
            await worker.commit()

        outcome = await keep(pressing, user_id=user_id, episode=episode, now=real())
        await pressing.commit()

    assert outcome.want is None and outcome.state is EpisodeState.READY
    async with api_factory() as session:
        assert await session.get(Want, (user_id, episode_id)) is None
        assert await pending(session, COMPUTE_WANTS) == []
        assert await pending(session, SEARCH_RELEASE) == []


@pg
async def test_a_stale_keep_does_not_count_toward_the_cap(db_session: AsyncSession) -> None:
    """S2: not yet ended by the reconciler, but no longer open."""
    await set_setting(db_session, KEEP_MAX_OPEN_KEY, 1)
    _, rows = await a_show(db_session, 981031)
    user = await make_user(db_session, "keep-cap-stale@arc.test")
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())
    want = await db_session.get(Want, (user.id, rows[0].id))
    assert want is not None
    want.kept_at = real() - D - timedelta(hours=1)
    await db_session.flush()

    assert await open_keeps(db_session, user.id) == []
    assert not await kept_by(db_session, user.id, rows[0].id)
    outcome = await keep(db_session, user_id=user.id, episode=rows[1], now=real())

    assert outcome.want is not None and not outcome.already_open
    assert [found.episode_id for found in await open_keeps(db_session, user.id)] == [rows[1].id]
    # A press on the stale one is a new keep again, and the cap applies to it.
    with pytest.raises(KeepRefused) as refused:
        await keep(db_session, user_id=user.id, episode=rows[0], now=real())
    assert refused.value.code == KEEP_CAP


@pg
async def test_a_satisfied_keep_does_not_count_toward_the_cap(db_session: AsyncSession) -> None:
    await set_setting(db_session, KEEP_MAX_OPEN_KEY, 1)
    _, rows = await a_show(db_session, 981032)
    user = await make_user(db_session, "keep-cap-satisfied@arc.test")
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())
    await report(db_session, user, [rows[0].id], real() + timedelta(seconds=1))

    outcome = await keep(db_session, user_id=user.id, episode=rows[1], now=real())

    assert outcome.want is not None
    assert [found.episode_id for found in await open_keeps(db_session, user.id)] == [rows[1].id]


@pg
async def test_reviving_a_dropped_row_as_a_keep_counts_against_the_cap(
    db_session: AsyncSession,
) -> None:
    await set_setting(db_session, KEEP_MAX_OPEN_KEY, 1)
    _, rows = await a_show(db_session, 981033)
    user = await make_user(db_session, "keep-cap-revive@arc.test")
    await keep(db_session, user_id=user.id, episode=rows[1], now=real())
    await withdraw_keep(db_session, user_id=user.id, episode_id=rows[1].id, now=real())
    dropped = await db_session.get(Want, (user.id, rows[1].id), populate_existing=True)
    assert dropped is not None and dropped.drop_reason == REASON_WITHDRAWN
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())

    with pytest.raises(KeepRefused) as refused:
        await keep(db_session, user_id=user.id, episode=rows[1], now=real())

    assert refused.value.code == KEEP_CAP
    dropped = await db_session.get(Want, (user.id, rows[1].id), populate_existing=True)
    assert dropped is not None and dropped.dropped_at is not None and dropped.kept_at is None


@pg
@pytest.mark.parametrize("ending", ["satisfied", "stale"])
async def test_withdrawing_a_demand_ignores_a_keep_that_is_no_longer_open(
    db_session: AsyncSession, ending: str
) -> None:
    """S3: ``demand.withdraw`` asks the shared open definition, not ``kept_at``."""
    _, rows = await a_show(db_session, 981034 if ending == "satisfied" else 981035)
    user = await make_user(db_session, f"keep-withdraw-demand-{ending}@arc.test")
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())
    await demand(db_session, user_id=user.id, episode=rows[0], now=real())
    if ending == "satisfied":
        await report(db_session, user, [rows[0].id], real() + timedelta(seconds=1))
    else:
        want = await db_session.get(Want, (user.id, rows[0].id))
        assert want is not None
        want.kept_at = real() - D - timedelta(hours=1)
        await db_session.flush()

    await withdraw_demand(db_session, user_id=user.id, episode_id=rows[0].id, now=real())

    want = await db_session.get(Want, (user.id, rows[0].id), populate_existing=True)
    assert want is not None and want.demanded_at is None
    assert want.dropped_at is not None and want.drop_reason == REASON_WITHDRAWN
    assert rows[0].state is EpisodeState.NOT_WANTED


@pg
@pytest.mark.parametrize("other_need", [None, "keep", "demand", "trip"])
async def test_a_device_report_while_downloading_shelves_it_and_cancels_unless_needed(
    db_session: AsyncSession, other_need: str | None
) -> None:
    anime, rows = await a_show(
        db_session, 981040 + [None, "keep", "demand", "trip"].index(other_need)
    )
    user = await make_user(db_session, f"keep-dl-report-{other_need}@arc.test")
    other = await make_user(db_session, f"keep-dl-other-{other_need}@arc.test")
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())
    torrent = await downloading(db_session, rows[0], "f" * 40)
    if other_need == "keep":
        await keep(db_session, user_id=other.id, episode=rows[0], now=real())
    elif other_need == "demand":
        await demand(db_session, user_id=other.id, episode=rows[0], now=real())
    elif other_need == "trip":
        await pending_trip(db_session, other, anime, rows[0])
    # The user's device already had it (copied over by hand, say) and says so.
    await report(db_session, user, [rows[0].id], real() + timedelta(seconds=1))

    await compute_wants(db_session)

    want = await db_session.get(Want, (user.id, rows[0].id), populate_existing=True)
    assert want is not None and want.kept_at is None
    assert want.dropped_at is not None and want.drop_reason == REASON_KEPT_ON_DEVICE
    cancels = [job.payload["episode_id"] for job in await pending(db_session, QBIT_CANCEL)]
    if other_need is None:
        assert torrent.qbit_state == QBIT_CANCELLED
        assert cancels == [rows[0].id]
    else:
        assert torrent.qbit_state != QBIT_CANCELLED
        assert cancels == []
        assert rows[0].state is EpisodeState.DOWNLOADING


@pg
async def test_a_keep_waits_out_a_pause_and_then_proceeds(db_session: AsyncSession) -> None:
    _, rows = await a_show(db_session, 981050)
    user = await make_user(db_session, "keep-pause-later@arc.test")
    await keep(db_session, user_id=user.id, episode=rows[0], now=real())
    # Its first search found nothing, long enough ago for the retry gate to open.
    rows[0].state = EpisodeState.UNAVAILABLE
    rows[0].state_changed_at = real() - UNAVAILABLE_RETRY - timedelta(hours=1)
    for job in await pending(db_session, SEARCH_RELEASE):
        await db_session.delete(job)
    await db_session.flush()
    await set_setting(db_session, PAUSED_KEY, True)

    await compute_wants(db_session)

    assert rows[0].state is EpisodeState.UNAVAILABLE
    assert await pending(db_session, SEARCH_RELEASE) == []
    assert await kept_by(db_session, user.id, rows[0].id)

    await set_setting(db_session, PAUSED_KEY, False)
    await compute_wants(db_session)

    assert rows[0].state is EpisodeState.WANTED
    assert [job.payload["episode_id"] for job in await pending(db_session, SEARCH_RELEASE)] == [
        rows[0].id
    ]
    assert await kept_by(db_session, user.id, rows[0].id)
