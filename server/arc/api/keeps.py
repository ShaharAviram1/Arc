"""Keep one episode for a device: ``/api/episodes/{id}/keep`` (FR-A17, M22).

What the show page's Download button calls on an aired episode the server
lacks. Thin over :mod:`arc.services.acquisition.keep`, which has the rules.

**A keep needs its own request.** ``POST /api/episodes/{id}/offline`` (FR-P6)
is not a keep and still answers 404 for a not-ready episode: the installed
app re-sends that request by itself (its 20-second poll for records awaiting
the server, and a re-ask when a small copy 404s mid-download, trip records
included), so a keep made from it would be one nobody pressed, restamped
every 20 s and re-searched every 20 s (orchestrator 2026-12-25, on the
Reviewer's finding).

* ``POST`` — the press.

  * **202** :class:`KeepOut` ``{state: 'fetching', episode_state, progress,
    seeders}``: the episode is kept for the caller. A press on a keep that is
    already open is idempotent: it restamps ``kept_at`` at most once an hour
    (:data:`~arc.services.acquisition.keep.RESTAMP_EVERY`) and starts no
    search and queues no job; only the first press (or one after the keep
    ended) raises the search.
  * **200** :class:`KeepOut` ``{state: 'ready', episode_state: 'ready'}``: the
    episode is ready on the server (before the press or by the time the lock
    was taken). Nothing is written; the device asks ``POST …/offline`` for
    the copy.
  * **409** ``{detail: {code, message}}``: ``not_aired``, ``keep_cap`` (plus
    ``open``: the caller's open keeps, ``[{episode_id, anime_id, title,
    number}]``), ``acquisition_paused`` or ``storage_held``. Nothing written.
* ``GET`` — the caller's own open keep: **200** ``fetching`` (or ``ready``
  once the episode is, until a device of theirs reports it). Read-only: never
  restamps, never searches, never queues a job; safe to poll.
* ``DELETE`` — withdraws the caller's own keep: **204** whether or not there
  was one (idempotent). Another user's keep is never touched.

**404** :data:`NOT_FOUND` on all three for an unknown episode, and on ``GET``
when the caller has no open keep on it. Every route needs a session; the
unsafe ones pass the Origin check (:mod:`arc.api.csrf`). Ids come from the
path only. Nothing here touches a list entry, a rewatch pass or MyAnimeList.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import Final, Literal

from fastapi import APIRouter, HTTPException, Response, status
from pydantic import BaseModel

from arc.api.anime_schemas import OpenDemandOut
from arc.api.deps import CurrentUser, EpisodeId, SessionDep, SettingsDep
from arc.api.episode_extras import torrents_for
from arc.models import Episode, EpisodeState
from arc.services.acquisition.keep import KeepRefused, keep, kept_by, withdraw_keep

log = logging.getLogger(__name__)

router = APIRouter(tags=["media"])

#: The one 404 of these routes: an unknown episode, or (``GET``) no open keep
#: of the caller's on it.
NOT_FOUND: Final[str] = "episode not found or not kept"


def now() -> datetime:
    """The clock a keep is stamped with; a function so a test can pin it."""
    return datetime.now(UTC)


class KeepOut(BaseModel):
    """Where one kept episode stands (FR-A17).

    ``fetching``: the server is getting it; ``episode_state`` is the episode's
    state (``wanted``, ``searching``, ``downloading``, ``preparing`` …),
    ``progress`` the download's 0..1 (null before anything is reported) and
    ``seeders`` the live release's count. ``ready``: the device asks
    ``POST …/offline`` for its small copy.
    """

    state: Literal["fetching", "ready"]
    episode_state: EpisodeState
    progress: float | None = None
    seeders: int | None = None


async def _standing(session: SessionDep, episode: Episode) -> KeepOut:
    if episode.state is EpisodeState.READY:
        return KeepOut(state="ready", episode_state=episode.state)
    release = (await torrents_for(session, [episode.id])).get(episode.id)
    return KeepOut(
        state="fetching",
        episode_state=episode.state,
        progress=release.progress if release is not None else None,
        seeders=release.live_seeders if release is not None else None,
    )


async def _episode(session: SessionDep, episode_id: int) -> Episode:
    episode = await session.get(Episode, episode_id)
    if episode is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=NOT_FOUND)
    return episode


@router.post(
    "/api/episodes/{episode_id}/keep",
    response_model=KeepOut,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Keep one episode the server lacks until a device of the caller has it (FR-A17)",
    responses={
        200: {"model": KeepOut, "description": "ready: already on the server, nothing kept"},
        404: {"description": NOT_FOUND},
        409: {
            "description": (
                "{code, message}: not_aired | keep_cap (with open[]) | "
                "acquisition_paused | storage_held"
            )
        },
    },
)
async def keep_episode(
    episode_id: EpisodeId,
    user: CurrentUser,
    session: SessionDep,
    settings: SettingsDep,
    response: Response,
) -> KeepOut:
    """The press. 202 ``fetching``, 200 ``ready`` (nothing written) or 409."""
    episode = await _episode(session, episode_id)
    try:
        outcome = await keep(
            session, user_id=user.id, episode=episode, now=now(), settings=settings
        )
    except KeepRefused as exc:
        await session.rollback()
        detail: dict[str, object] = {"code": exc.code, "message": exc.message}
        if exc.open:
            detail["open"] = [OpenDemandOut.build(found).model_dump() for found in exc.open]
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail) from exc
    await session.commit()
    if outcome.want is None:
        # Ready, before the press or once the lock was taken: nothing written.
        response.status_code = status.HTTP_200_OK
    return await _standing(session, outcome.episode)


@router.get(
    "/api/episodes/{episode_id}/keep",
    response_model=KeepOut,
    summary="The caller's own open keep on an episode (FR-A17)",
    responses={404: {"description": NOT_FOUND}},
)
async def get_keep(episode_id: EpisodeId, user: CurrentUser, session: SessionDep) -> KeepOut:
    """Read-only and safe to poll: a poll is not a press."""
    episode = await _episode(session, episode_id)
    if not await kept_by(session, user.id, episode_id, now=now()):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=NOT_FOUND)
    return await _standing(session, episode)


@router.delete(
    "/api/episodes/{episode_id}/keep",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Withdraw the caller's keep on an episode (FR-A17)",
    responses={404: {"description": NOT_FOUND}},
)
async def withdraw_episode_keep(
    episode_id: EpisodeId, user: CurrentUser, session: SessionDep
) -> Response:
    """204 whether or not there was a keep; only the caller's own is touched."""
    await _episode(session, episode_id)
    await withdraw_keep(session, user_id=user.id, episode_id=episode_id, now=now())
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


__all__ = ["NOT_FOUND", "KeepOut", "now", "router"]
