"""M22 T7s: Home's Arriving now panel over HTTP (FR-W1, FR-A14, FR-A17).

``GET /api/home`` answers, additively:

* ``arriving`` — the viewer's own live wants whose episode is searching,
  downloading or preparing (never ready, failed, unavailable, un-aired, or
  dropped), downloading furthest first, then preparing, then searching, at most
  :data:`~arc.services.catalog.arriving.ARRIVING_LIMIT`;
* ``demand`` / ``keep`` — ``{open, max}`` by :func:`open_demands` and
  :func:`open_keeps`, the one definition of each.

And it writes nothing: no job, no want row touched.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi import FastAPI
from httpx import AsyncClient
from sqlalchemy import func, select

from arc.db import SessionFactory
from arc.models import (
    Episode,
    EpisodeState,
    Job,
    JobStatus,
    ListEntry,
    ListStatus,
    Torrent,
    User,
    Want,
    WatchProgress,
)
from arc.services.acquisition.demand import open_demands
from arc.services.acquisition.keep import open_keeps
from arc.services.acquisition.rules import DEMAND_MAX_OPEN_KEY, KEEP_MAX_OPEN_KEY
from arc.services.catalog.airing import FINISHED, RELEASING
from arc.services.catalog.arriving import ARRIVING_LIMIT
from arc.services.media.names import TRANSCODE
from tests.acquisition_helpers import make_anime, make_episodes, set_setting
from tests.conftest import add_user, api_transport, login

pytestmark = pytest.mark.pg

USER_EMAIL = "arriving@arc.test"
USER_PASSWORD = "arriving-password"
OTHER_EMAIL = "also-arriving@arc.test"
OTHER_PASSWORD = "also-arriving-password"


@pytest.fixture
async def user(api_factory: SessionFactory) -> User:
    return await add_user(api_factory, USER_EMAIL, USER_PASSWORD)


@pytest.fixture
async def other(api_factory: SessionFactory) -> User:
    return await add_user(api_factory, OTHER_EMAIL, OTHER_PASSWORD)


@pytest.fixture
async def client(api_app: FastAPI, user: User) -> AsyncIterator[AsyncClient]:
    async with api_transport(api_app) as http:
        yield await login(http, USER_EMAIL, USER_PASSWORD)


@pytest.fixture
async def other_client(api_app: FastAPI, other: User) -> AsyncIterator[AsyncClient]:
    async with api_transport(api_app) as http:
        yield await login(http, OTHER_EMAIL, OTHER_PASSWORD)


async def show(
    factory: SessionFactory, *, anilist_id: int, count: int = 12, aired: int = 12
) -> list[int]:
    """A show with ``count`` episodes, ``aired`` of them aired; its episode ids."""
    async with factory() as session:
        anime = await make_anime(
            session,
            anilist_id=anilist_id,
            romaji=f"Show {anilist_id}",
            english=None,
            status=FINISHED if aired >= count else RELEASING,
            episodes=count,
        )
        rows = await make_episodes(session, anime, count, aired_through=aired)
        await session.commit()
        return [row.id for row in rows]


async def set_state(factory: SessionFactory, episode_id: int, state: EpisodeState) -> None:
    async with factory() as session:
        row = await session.get(Episode, episode_id)
        assert row is not None
        row.state = state
        await session.commit()


async def want(
    factory: SessionFactory,
    user: User,
    episode_id: int,
    *,
    demanded: bool = False,
    kept: bool = False,
    dropped: bool = False,
) -> None:
    at = datetime.now(UTC) - timedelta(minutes=5)
    async with factory() as session:
        session.add(
            Want(
                user_id=user.id,
                episode_id=episode_id,
                demanded_at=at if demanded else None,
                kept_at=at if kept else None,
                dropped_at=at if dropped else None,
                drop_reason="test" if dropped else None,
            )
        )
        await session.commit()


async def downloading(
    factory: SessionFactory, episode_id: int, *, progress: float | None, seeders: int = 9
) -> None:
    await set_state(factory, episode_id, EpisodeState.DOWNLOADING)
    async with factory() as session:
        session.add(
            Torrent(
                episode_id=episode_id,
                info_hash=f"{episode_id:040x}",
                title=f"[Group] Show - {episode_id} (1080p).mkv",
                group="Group",
                resolution="1080p",
                seeders=seeders,
                progress=progress,
            )
        )
        await session.commit()


async def preparing(factory: SessionFactory, episode_id: int, *, progress: float) -> None:
    await set_state(factory, episode_id, EpisodeState.PREPARING)
    async with factory() as session:
        session.add(
            Job(
                type=TRANSCODE,
                payload={"episode_id": episode_id, "progress": progress},
                status=JobStatus.RUNNING,
            )
        )
        await session.commit()


async def home(client: AsyncClient) -> dict[str, Any]:
    response = await client.get("/api/home")
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    return body


def arriving_ids(body: dict[str, Any]) -> list[int]:
    return [row["episode"]["id"] for row in body["arriving"]]


async def test_nothing_wanted_is_an_empty_panel_with_counts(client: AsyncClient) -> None:
    body = await home(client)

    assert body["arriving"] == []
    assert body["demand"] == {"open": 0, "max": 3}
    assert body["keep"] == {"open": 0, "max": 5}


async def test_each_in_flight_state_is_arriving_and_the_rest_are_not(
    client: AsyncClient, user: User, api_factory: SessionFactory
) -> None:
    ids = await show(api_factory, anilist_id=987001)
    arriving = {
        ids[0]: EpisodeState.WANTED,
        ids[1]: EpisodeState.SEARCHING,
        ids[2]: EpisodeState.DOWNLOADED,
        ids[3]: EpisodeState.MATCHING,
        ids[4]: EpisodeState.MATCHED,
    }
    resting = {
        ids[5]: EpisodeState.READY,
        ids[6]: EpisodeState.FAILED,
        ids[7]: EpisodeState.UNAVAILABLE,
        ids[8]: EpisodeState.NOT_WANTED,
    }
    for episode_id, state in (arriving | resting).items():
        await set_state(api_factory, episode_id, state)
        await want(api_factory, user, episode_id)
    await downloading(api_factory, ids[9], progress=0.5)
    await want(api_factory, user, ids[9])
    await preparing(api_factory, ids[10], progress=0.25)
    await want(api_factory, user, ids[10])

    body = await home(client)

    by_id = {row["episode"]["id"]: row for row in body["arriving"]}
    assert set(by_id) == set(arriving) | {ids[9], ids[10]}
    for episode_id, state in arriving.items():
        assert by_id[episode_id]["state"] == state.value
        assert by_id[episode_id]["progress"] is None
        assert by_id[episode_id]["seeders"] is None
    assert by_id[ids[9]]["state"] == "downloading"
    assert by_id[ids[9]]["progress"] == pytest.approx(0.5)
    assert by_id[ids[9]]["seeders"] == 9
    assert by_id[ids[10]]["state"] == "preparing"
    assert by_id[ids[10]]["progress"] == pytest.approx(0.25)
    assert by_id[ids[10]]["seeders"] is None
    row = by_id[ids[9]]
    assert row["episode"] == {"id": ids[9], "number": 10, "title": None}
    assert row["anime"]["title"]["preferred"] == "Show 987001"
    assert row["demanded"] is False and row["kept"] is False


async def test_a_dropped_want_and_an_unaired_episode_are_not_arriving(
    client: AsyncClient, user: User, api_factory: SessionFactory
) -> None:
    ids = await show(api_factory, anilist_id=987002, aired=3)
    await set_state(api_factory, ids[1], EpisodeState.SEARCHING)
    await want(api_factory, user, ids[1], dropped=True)
    # Episode 6 has not aired: a want on it in ``wanted`` is not arriving.
    await set_state(api_factory, ids[5], EpisodeState.WANTED)
    await want(api_factory, user, ids[5])
    await set_state(api_factory, ids[2], EpisodeState.WANTED)
    await want(api_factory, user, ids[2])

    assert arriving_ids(await home(client)) == [ids[2]]


async def test_downloading_by_progress_then_preparing_then_searching(
    client: AsyncClient, user: User, api_factory: SessionFactory
) -> None:
    ids = await show(api_factory, anilist_id=987003)
    await set_state(api_factory, ids[0], EpisodeState.SEARCHING)
    await preparing(api_factory, ids[1], progress=0.1)
    await downloading(api_factory, ids[2], progress=0.2)
    await downloading(api_factory, ids[3], progress=None)
    await downloading(api_factory, ids[4], progress=0.9)
    await preparing(api_factory, ids[5], progress=0.8)
    await set_state(api_factory, ids[6], EpisodeState.MATCHING)
    for episode_id in ids[:7]:
        await want(api_factory, user, episode_id)

    assert arriving_ids(await home(client)) == [
        ids[4],  # downloading 90 %
        ids[2],  # downloading 20 %
        ids[3],  # downloading, nothing reported yet
        ids[5],  # preparing 80 %
        ids[1],  # preparing 10 %
        ids[6],  # matching (preparing, no percentage)
        ids[0],  # searching
    ]


async def test_the_panel_is_capped(
    client: AsyncClient, user: User, api_factory: SessionFactory
) -> None:
    ids = await show(api_factory, anilist_id=987004, count=ARRIVING_LIMIT + 3)
    for episode_id in ids:
        await set_state(api_factory, episode_id, EpisodeState.SEARCHING)
        await want(api_factory, user, episode_id)
    # The one downloading row is first even though its id is last.
    await downloading(api_factory, ids[-1], progress=0.3)

    found = arriving_ids(await home(client))

    assert len(found) == ARRIVING_LIMIT
    assert found[0] == ids[-1]
    assert found[1:] == ids[: ARRIVING_LIMIT - 1]


async def test_flags_and_counts_follow_the_shared_definitions(
    client: AsyncClient, user: User, api_factory: SessionFactory
) -> None:
    ids = await show(api_factory, anilist_id=987005)
    for episode_id in ids[:4]:
        await set_state(api_factory, episode_id, EpisodeState.SEARCHING)
    await want(api_factory, user, ids[0], demanded=True)
    await want(api_factory, user, ids[1], kept=True)
    await want(api_factory, user, ids[2], demanded=True, kept=True)
    await want(api_factory, user, ids[3])
    # A demand already watched to the end is not open (FR-A14): no flag, no count.
    await set_state(api_factory, ids[4], EpisodeState.SEARCHING)
    await want(api_factory, user, ids[4], demanded=True)
    async with api_factory() as session:
        session.add(
            WatchProgress(
                user_id=user.id,
                episode_id=ids[4],
                position_s=1400,
                duration_s=1420,
                completed=True,
                finished_at=datetime.now(UTC),
            )
        )
        await set_setting(session, DEMAND_MAX_OPEN_KEY, 7)
        await set_setting(session, KEEP_MAX_OPEN_KEY, 0)
        await session.commit()

    body = await home(client)

    flags = {row["episode"]["id"]: (row["demanded"], row["kept"]) for row in body["arriving"]}
    assert flags == {
        ids[0]: (True, False),
        ids[1]: (False, True),
        ids[2]: (True, True),
        ids[3]: (False, False),
        ids[4]: (False, False),
    }
    async with api_factory() as session:
        demands = await open_demands(session, user.id)
        keeps = await open_keeps(session, user.id)
    assert body["demand"] == {"open": len(demands), "max": 7}
    assert body["keep"] == {"open": len(keeps), "max": 0}
    assert (len(demands), len(keeps)) == (2, 2)


async def test_two_users_on_one_episode_each_see_their_own(
    client: AsyncClient,
    other_client: AsyncClient,
    user: User,
    other: User,
    api_factory: SessionFactory,
) -> None:
    ids = await show(api_factory, anilist_id=987006)
    await downloading(api_factory, ids[0], progress=0.4)
    await want(api_factory, user, ids[0], demanded=True)
    await want(api_factory, other, ids[0], kept=True)
    # Only the other user wants this one: never on the viewer's panel.
    await set_state(api_factory, ids[1], EpisodeState.SEARCHING)
    await want(api_factory, other, ids[1], demanded=True)

    mine = await home(client)
    theirs = await home(other_client)

    assert [(r["episode"]["id"], r["demanded"], r["kept"]) for r in mine["arriving"]] == [
        (ids[0], True, False)
    ]
    assert [(r["episode"]["id"], r["demanded"], r["kept"]) for r in theirs["arriving"]] == [
        (ids[0], False, True),
        (ids[1], True, False),
    ]
    assert mine["demand"]["open"] == 1 and mine["keep"]["open"] == 0
    assert theirs["demand"]["open"] == 1 and theirs["keep"]["open"] == 1


async def test_an_imported_dormant_entry_adds_nothing(
    client: AsyncClient, user: User, other: User, api_factory: SessionFactory
) -> None:
    """A MyAnimeList import nobody touched in Arc wants nothing (FR-A9).

    Its episodes in flight for somebody else are not the viewer's arrivals.
    """
    ids = await show(api_factory, anilist_id=987007)
    async with api_factory() as session:
        anime_id = (await session.get(Episode, ids[0])).anime_id  # type: ignore[union-attr]
        session.add(
            ListEntry(
                user_id=user.id,
                anime_id=anime_id,
                status=ListStatus.WATCHING,
                progress=0,
                activated_at=None,
            )
        )
        await session.commit()
    await downloading(api_factory, ids[0], progress=0.7)
    await want(api_factory, other, ids[0])

    body = await home(client)

    assert body["arriving"] == []


async def test_an_episode_that_became_ready_leaves_the_panel(
    client: AsyncClient, user: User, api_factory: SessionFactory
) -> None:
    ids = await show(api_factory, anilist_id=987008)
    await preparing(api_factory, ids[0], progress=0.95)
    await want(api_factory, user, ids[0], kept=True)
    assert arriving_ids(await home(client)) == [ids[0]]

    await set_state(api_factory, ids[0], EpisodeState.READY)

    assert arriving_ids(await home(client)) == []


async def wants_snapshot(factory: SessionFactory) -> list[tuple[Any, ...]]:
    async with factory() as session:
        rows = await session.scalars(select(Want).order_by(Want.user_id, Want.episode_id))
        return [
            (w.user_id, w.episode_id, w.demanded_at, w.kept_at, w.dropped_at, w.drop_reason)
            for w in rows.all()
        ]


async def test_the_page_is_read_only(
    client: AsyncClient, user: User, api_factory: SessionFactory
) -> None:
    ids = await show(api_factory, anilist_id=987009)
    await set_state(api_factory, ids[0], EpisodeState.SEARCHING)
    await want(api_factory, user, ids[0], demanded=True)
    await downloading(api_factory, ids[1], progress=0.3)
    await want(api_factory, user, ids[1], kept=True)
    # A kept episode old enough that a press would restamp it: a read must not.
    async with api_factory() as session:
        row = await session.get(Want, (user.id, ids[1]))
        assert row is not None and row.kept_at is not None
        row.kept_at = row.kept_at - timedelta(hours=3)
        await session.commit()
    before_wants = await wants_snapshot(api_factory)
    async with api_factory() as session:
        before_jobs = await session.scalar(select(func.count()).select_from(Job))

    for _ in range(20):
        body = await home(client)
        assert len(body["arriving"]) == 2

    async with api_factory() as session:
        assert await session.scalar(select(func.count()).select_from(Job)) == before_jobs
    assert await wants_snapshot(api_factory) == before_wants
