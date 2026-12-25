"""M22 T6: keep one episode for a device over HTTP (FR-A17).

* ``POST /api/episodes/{id}/keep`` on an aired, not-ready episode is the
  keep: 202 ``fetching``, 200 ``ready`` (nothing written) on a ready one, 409
  ``{code, message}`` for ``not_aired``, ``keep_cap`` (+ ``open``),
  ``acquisition_paused``, ``storage_held``. A repeat is idempotent: no new
  search, a restamp at most once an hour.
* ``GET`` answers the keeper's own keep and 404 to anyone else, and is not a
  press: it never restamps, searches or queues.
* ``DELETE`` withdraws the caller's own keep: 204, idempotent, 404 unknown.
* ``POST …/offline`` is **not** a keep: the installed app re-sends it by
  itself, so on a not-ready episode it is 404 and writes nothing.
* ``GET /api/anime/{id}`` carries ``keep`` and ``EpisodeOut.kept``.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi import FastAPI
from httpx import AsyncClient
from sqlalchemy import func, select

from arc.api import keeps as keeps_api
from arc.db import SessionFactory
from arc.models import Episode, EpisodeState, Job, Torrent, User, Want
from arc.services.acquisition import keep as keep_service
from arc.services.acquisition import rules
from arc.services.acquisition.keep import keep_cap_message
from arc.services.acquisition.names import DEMAND_PRIORITY, SEARCH_RELEASE
from arc.services.acquisition.rules import KEEP_MAX_OPEN_KEY, PAUSED_KEY
from arc.services.acquisition.wants import REASON_WITHDRAWN
from arc.services.catalog.airing import FINISHED, RELEASING
from tests.acquisition_helpers import fake_free_space, make_anime, make_episodes, set_setting
from tests.conftest import add_user, api_transport, login

pytestmark = pytest.mark.pg

USER_EMAIL = "keeper@arc.test"
USER_PASSWORD = "keeper-password"
OTHER_EMAIL = "not-the-keeper@arc.test"
OTHER_PASSWORD = "not-the-keeper-password"


@pytest.fixture
async def user(api_factory: SessionFactory) -> User:
    return await add_user(api_factory, USER_EMAIL, USER_PASSWORD)


@pytest.fixture
async def client(api_app: FastAPI, user: User) -> AsyncIterator[AsyncClient]:
    async with api_transport(api_app) as http:
        yield await login(http, USER_EMAIL, USER_PASSWORD)


@pytest.fixture
async def other_client(api_app: FastAPI, api_factory: SessionFactory) -> AsyncIterator[AsyncClient]:
    await add_user(api_factory, OTHER_EMAIL, OTHER_PASSWORD)
    async with api_transport(api_app) as http:
        yield await login(http, OTHER_EMAIL, OTHER_PASSWORD)


async def unlisted_show(
    factory: SessionFactory, *, anilist_id: int, aired: int = 12
) -> tuple[int, list[int]]:
    """A twelve-episode show nobody follows; (anime id, episode ids)."""
    async with factory() as session:
        anime = await make_anime(
            session,
            anilist_id=anilist_id,
            status=FINISHED if aired >= 12 else RELEASING,
            episodes=12,
        )
        rows = await make_episodes(session, anime, 12, aired_through=aired)
        await session.commit()
        return anime.id, [row.id for row in rows]


def path(episode_id: int) -> str:
    return f"/api/episodes/{episode_id}/keep"


def offline_path(episode_id: int) -> str:
    return f"/api/episodes/{episode_id}/offline"


async def job_count(factory: SessionFactory) -> int:
    async with factory() as session:
        return int(await session.scalar(select(func.count()).select_from(Job)) or 0)


async def kept_at(factory: SessionFactory, user: User, episode_id: int) -> datetime | None:
    async with factory() as session:
        want = await session.get(Want, (user.id, episode_id))
        return want.kept_at if want is not None else None


@pytest.fixture
def searches(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    """Every ``start_search`` the keep makes, by episode id."""
    calls: list[int] = []
    real_start = keep_service.start_search

    async def counted(session: Any, episode: Episode, **kwargs: Any) -> tuple[bool, bool]:
        calls.append(episode.id)
        return await real_start(session, episode, **kwargs)

    monkeypatch.setattr(keep_service, "start_search", counted)
    return calls


def pin_clock(monkeypatch: pytest.MonkeyPatch, at: datetime) -> None:
    monkeypatch.setattr(keeps_api, "now", lambda: at)


async def test_an_anonymous_caller_cannot_keep_poll_or_withdraw(api_client: AsyncClient) -> None:
    assert (await api_client.post(path(1))).status_code == 401
    assert (await api_client.get(path(1))).status_code == 401
    assert (await api_client.delete(path(1))).status_code == 401


async def test_unknown_episodes_are_404(client: AsyncClient) -> None:
    for method in (client.post, client.get, client.delete):
        response = await method(path(999_999_999))
        assert response.status_code == 404
        assert response.json() == {"detail": "episode not found or not kept"}


async def test_keeping_a_not_ready_episode_answers_202_fetching(
    client: AsyncClient, user: User, api_factory: SessionFactory
) -> None:
    _, ids = await unlisted_show(api_factory, anilist_id=982001)

    response = await client.post(path(ids[3]))

    assert response.status_code == 202, response.text
    assert response.json() == {
        "state": "fetching",
        "episode_state": "wanted",
        "progress": None,
        "seeders": None,
    }
    async with api_factory() as session:
        want = await session.get(Want, (user.id, ids[3]))
        assert want is not None and want.kept_at is not None and want.demanded_at is None
        search = await session.scalar(select(Job).where(Job.type == SEARCH_RELEASE))
        assert search is not None and search.priority == DEMAND_PRIORITY


async def test_the_fetching_answer_carries_the_download(
    client: AsyncClient, api_factory: SessionFactory
) -> None:
    _, ids = await unlisted_show(api_factory, anilist_id=982002)
    async with api_factory() as session:
        episode = await session.get(Episode, ids[0])
        assert episode is not None
        episode.state = EpisodeState.DOWNLOADING
        session.add(
            Torrent(
                episode_id=ids[0],
                info_hash="e" * 40,
                qbit_state="downloading",
                progress=0.43,
                seeders=12,
            )
        )
        await session.commit()

    response = await client.post(path(ids[0]))

    assert response.status_code == 202, response.text
    body = response.json()
    assert (body["state"], body["episode_state"], body["progress"], body["seeders"]) == (
        "fetching",
        "downloading",
        0.43,
        12,
    )


async def test_the_refusals_are_409_with_a_code_and_a_sentence(
    client: AsyncClient,
    user: User,
    api_factory: SessionFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, ids = await unlisted_show(api_factory, anilist_id=982003, aired=4)

    unaired = await client.post(path(ids[8]))
    assert unaired.status_code == 409
    assert unaired.json()["detail"] == {
        "code": "not_aired",
        "message": "This episode hasn't aired yet.",
    }

    async with api_factory() as session:
        await set_setting(session, PAUSED_KEY, True)
        await session.commit()
    paused = await client.post(path(ids[0]))
    assert paused.status_code == 409
    assert paused.json()["detail"]["code"] == "acquisition_paused"
    assert paused.json()["detail"]["message"]
    async with api_factory() as session:
        await set_setting(session, PAUSED_KEY, False)
        await session.commit()

    fake_free_space(monkeypatch, rules, 1)
    held = await client.post(path(ids[0]))
    assert held.status_code == 409
    assert held.json()["detail"]["code"] == "storage_held"

    async with api_factory() as session:
        assert await session.get(Want, (user.id, ids[0])) is None, "nothing written"
        assert await session.get(Want, (user.id, ids[8])) is None


async def test_the_cap_refusal_lists_the_open_keeps(
    client: AsyncClient, api_factory: SessionFactory
) -> None:
    async with api_factory() as session:
        await set_setting(session, KEEP_MAX_OPEN_KEY, 2)
        await session.commit()
    anime_id, ids = await unlisted_show(api_factory, anilist_id=982004)
    for episode_id in ids[:2]:
        assert (await client.post(path(episode_id))).status_code == 202

    refused = await client.post(path(ids[2]))

    assert refused.status_code == 409
    detail = refused.json()["detail"]
    assert detail["code"] == "keep_cap"
    assert detail["message"] == keep_cap_message(2)
    listed = [(found["episode_id"], found["anime_id"], found["number"]) for found in detail["open"]]
    assert listed == [(ids[0], anime_id, 1), (ids[1], anime_id, 2)]
    # Pressing an open one again is a restamp, never a refusal.
    assert (await client.post(path(ids[1]))).status_code == 202


async def test_get_answers_the_keepers_own_keep_and_404_to_anyone_else(
    client: AsyncClient, other_client: AsyncClient, user: User, api_factory: SessionFactory
) -> None:
    _, ids = await unlisted_show(api_factory, anilist_id=982005)
    assert (await client.get(path(ids[0]))).status_code == 404
    assert (await client.post(path(ids[0]))).status_code == 202
    async with api_factory() as session:
        want = await session.get(Want, (user.id, ids[0]))
        assert want is not None and want.kept_at is not None
        pressed = want.kept_at

    mine = await client.get(path(ids[0]))
    theirs = await other_client.get(path(ids[0]))

    assert mine.status_code == 200 and mine.json()["state"] == "fetching"
    assert theirs.status_code == 404
    async with api_factory() as session:
        want = await session.get(Want, (user.id, ids[0]))
        assert want is not None and want.kept_at == pressed, "a poll is not a press"


async def test_delete_withdraws_only_the_callers_own_keep(
    client: AsyncClient, other_client: AsyncClient, user: User, api_factory: SessionFactory
) -> None:
    _, ids = await unlisted_show(api_factory, anilist_id=982006)
    assert (await client.post(path(ids[0]))).status_code == 202

    # Another account cannot cancel it: 204 (nothing of theirs), and the keep stands.
    assert (await other_client.delete(path(ids[0]))).status_code == 204
    async with api_factory() as session:
        want = await session.get(Want, (user.id, ids[0]))
        assert want is not None and want.kept_at is not None and want.dropped_at is None

    assert (await client.delete(path(ids[0]))).status_code == 204
    assert (await client.delete(path(ids[0]))).status_code == 204, "idempotent"
    async with api_factory() as session:
        want = await session.get(Want, (user.id, ids[0]))
        assert want is not None and want.kept_at is None
        assert want.drop_reason == REASON_WITHDRAWN
    assert (await client.get(path(ids[0]))).status_code == 404


async def test_a_ready_episode_answers_200_ready_and_writes_no_want(
    client: AsyncClient, user: User, api_factory: SessionFactory, searches: list[int]
) -> None:
    _, ids = await unlisted_show(api_factory, anilist_id=982007)
    async with api_factory() as session:
        episode = await session.get(Episode, ids[0])
        assert episode is not None
        episode.state = EpisodeState.READY
        await session.commit()
    jobs = await job_count(api_factory)

    response = await client.post(path(ids[0]))

    assert response.status_code == 200, response.text
    assert response.json() == {
        "state": "ready",
        "episode_state": "ready",
        "progress": None,
        "seeders": None,
    }
    async with api_factory() as session:
        assert await session.get(Want, (user.id, ids[0])) is None
    assert searches == [] and await job_count(api_factory) == jobs
    assert (await client.get(path(ids[0]))).status_code == 404, "nothing kept"


async def test_the_show_page_carries_the_keeps(
    client: AsyncClient, other_client: AsyncClient, api_factory: SessionFactory
) -> None:
    async with api_factory() as session:
        await set_setting(session, KEEP_MAX_OPEN_KEY, 1)
        await session.commit()
    anime_id, ids = await unlisted_show(api_factory, anilist_id=982008)
    assert (await client.post(path(ids[2]))).status_code == 202

    mine = (await client.get(f"/api/anime/{anime_id}")).json()
    theirs = (await other_client.get(f"/api/anime/{anime_id}")).json()

    assert [row["number"] for row in mine["episodes"] if row["kept"]] == [3]
    assert mine["keep"]["max"] == 1
    assert [found["episode_id"] for found in mine["keep"]["open"]] == [ids[2]]
    assert mine["keep"]["refusal"] == {"code": "keep_cap", "message": keep_cap_message(1)}
    assert not any(row["kept"] for row in theirs["episodes"])
    assert theirs["keep"] == {"open": [], "max": 1, "refusal": None}


# --- B1: a keep needs its own request ---------------------------------------------------


async def test_an_offline_post_on_a_not_ready_episode_is_404_and_writes_nothing(
    client: AsyncClient, user: User, api_factory: SessionFactory, searches: list[int]
) -> None:
    """What the installed app's 20-second poll and its re-ask send, with no press."""
    _, ids = await unlisted_show(api_factory, anilist_id=982010)
    jobs = await job_count(api_factory)

    for _ in range(3):
        response = await client.post(offline_path(ids[0]))
        assert response.status_code == 404
        assert response.json() == {"detail": "episode not found or not ready"}
    assert (await client.get(offline_path(ids[0]))).status_code == 404

    async with api_factory() as session:
        assert await session.get(Want, (user.id, ids[0])) is None
        episode = await session.get(Episode, ids[0])
        assert episode is not None and episode.state is EpisodeState.NOT_WANTED
    assert searches == []
    assert await job_count(api_factory) == jobs


async def test_an_offline_reask_leaves_a_trip_only_record_untouched(
    client: AsyncClient, user: User, api_factory: SessionFactory, searches: list[int]
) -> None:
    _, ids = await unlisted_show(api_factory, anilist_id=982011)
    async with api_factory() as session:
        episode = await session.get(Episode, ids[0])
        assert episode is not None
        episode.state = EpisodeState.DOWNLOADING
        session.add(Want(user_id=user.id, episode_id=ids[0], trip=True))
        await session.commit()
    jobs = await job_count(api_factory)

    assert (await client.post(offline_path(ids[0]))).status_code == 404

    async with api_factory() as session:
        want = await session.get(Want, (user.id, ids[0]))
        assert want is not None and want.trip and want.kept_at is None
        assert want.demanded_at is None and want.dropped_at is None
    assert searches == [] and await job_count(api_factory) == jobs


async def test_a_hundred_polls_change_nothing(
    client: AsyncClient,
    user: User,
    api_factory: SessionFactory,
    searches: list[int],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, ids = await unlisted_show(api_factory, anilist_id=982012)
    pressed = datetime.now(UTC) - timedelta(hours=3)
    pin_clock(monkeypatch, pressed)
    assert (await client.post(path(ids[0]))).status_code == 202
    assert searches == [ids[0]]
    jobs = await job_count(api_factory)

    pin_clock(monkeypatch, datetime.now(UTC))
    for _ in range(100):
        polled = await client.get(path(ids[0]))
        assert polled.status_code == 200 and polled.json()["state"] == "fetching"

    assert await kept_at(api_factory, user, ids[0]) == pressed
    assert searches == [ids[0]]
    assert await job_count(api_factory) == jobs


async def test_a_repeated_press_restamps_at_most_hourly_and_never_searches_again(
    client: AsyncClient,
    user: User,
    api_factory: SessionFactory,
    searches: list[int],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, ids = await unlisted_show(api_factory, anilist_id=982013)
    first = datetime.now(UTC) - timedelta(hours=5)
    pin_clock(monkeypatch, first)
    assert (await client.post(path(ids[0]))).status_code == 202
    # The search went nowhere: back to resting, as a failed search leaves it.
    async with api_factory() as session:
        episode = await session.get(Episode, ids[0])
        assert episode is not None
        episode.state = EpisodeState.UNAVAILABLE
        await session.execute(Job.__table__.delete())
        await session.commit()
    jobs = await job_count(api_factory)

    # Every few seconds for most of an hour: no restamp, no search, no job.
    for seconds in range(5, 3500, 50):
        pin_clock(monkeypatch, first + timedelta(seconds=seconds))
        again = await client.post(path(ids[0]))
        assert again.status_code == 202 and again.json()["episode_state"] == "unavailable"
    assert await kept_at(api_factory, user, ids[0]) == first
    assert searches == [ids[0]]
    assert await job_count(api_factory) == jobs

    # An hour on: one restamp, and still no search.
    later = first + timedelta(hours=1, seconds=1)
    pin_clock(monkeypatch, later)
    assert (await client.post(path(ids[0]))).status_code == 202
    assert (await client.post(path(ids[0]))).status_code == 202
    assert await kept_at(api_factory, user, ids[0]) == later
    assert searches == [ids[0]]
    assert await job_count(api_factory) == jobs

    # After the keep ended (withdrawn), a press is a new keep and searches again.
    assert (await client.delete(path(ids[0]))).status_code == 204
    assert (await client.post(path(ids[0]))).status_code == 202
    assert searches == [ids[0], ids[0]]
