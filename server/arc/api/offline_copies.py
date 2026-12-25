"""Asking for an episode's small offline copy (FR-P6).

Two endpoints, for any signed-in account:

* ``POST /api/episodes/{id}/offline`` — "Keep offline" on a ready episode.
  Queues the copy if there is not one and answers **202** with
  :class:`~arc.api.offline_schemas.OfflineOut` either way: ``available`` with
  a ``url`` when the copy is already made, ``queued``/``preparing`` while it
  is being made. **409** ``{"detail": "source_gone"}`` when the episode is
  ready but the source a copy would be made from is no longer on disk — the
  device downloads the full-size ``episode.mp4`` instead (FR-S7). The same
  409 with ``storage_held`` while the data volume is under its floor (FR-T6),
  and **429** ``copy_queue_full`` when the caller already has 10 copies queued
  or being made, or the host has 30 — both only when the request would start
  a *new* encode, and both answered on the device with the full-size file.
* ``GET /api/episodes/{id}/offline`` — the same answer without asking for
  anything: what a device polls while ``preparing``.

Both answer **404** for an unknown episode.

**Keep one episode for a device** (FR-A17, M22). On an aired episode that is
**not ready**, the ``POST`` is a *keep*
(:func:`~arc.services.acquisition.keep.keep`): **202** ``OfflineOut{state:
'fetching', episode_state, progress, seeders}``, or **409** ``{detail: {code,
message}}`` with ``not_aired``, ``keep_cap`` (plus ``open``: the caller's open
keeps, ``[{episode_id, anime_id, title, number}]``), ``acquisition_paused`` or
``storage_held``. The ``GET`` answers ``fetching`` for a not-ready episode the
caller keeps and 404 for anybody else. ``DELETE /api/episodes/{id}/offline``
withdraws the caller's keep: **204** whether or not there was one, 404 for an
unknown episode. An older client never posts for a not-ready episode, so the
ready path is unchanged.
Like the transcode control beside them, nothing here runs ffmpeg: the encode is a job
(:mod:`arc.services.media.offline`), twenty-odd seconds a minute of episode
behind every transcode in the queue.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import Final

from fastapi import APIRouter, HTTPException, Response, status

from arc.api.anime_schemas import OpenDemandOut
from arc.api.deps import CurrentUser, EpisodeId, SessionDep, SettingsDep
from arc.api.episode_extras import torrents_for
from arc.api.offline_schemas import OfflineOut
from arc.models import Episode, EpisodeState, OfflineCopy
from arc.services.acquisition.keep import KeepRefused, keep, kept_by, withdraw_keep
from arc.services.acquisition.rules import is_storage_held
from arc.services.media.copies import (
    COPY_QUEUE_FULL,
    SOURCE_GONE,
    STORAGE_HELD,
    CopyQueueFull,
    CopyUnavailable,
    SourceGone,
    StorageHeld,
    request_copy,
    source_on_disk,
)
from arc.services.media.names import latest_offline_jobs

log = logging.getLogger(__name__)

router = APIRouter(tags=["media"])

#: The one 404 both routes give: unknown and not-ready are the same answer, as
#: on ``/play`` — the show page is where a user learns *why* an episode is not
#: ready, and this is only ever asked about one that a page showed as ready.
NOT_READY: Final[str] = "episode not found or not ready"


def now() -> datetime:
    """The clock a keep is stamped with; a function so a test can pin it."""
    return datetime.now(UTC)


#: The 404 of an unknown episode on the keep's own paths.
EPISODE_NOT_FOUND: Final[str] = "episode not found"


async def _fetching(session: SessionDep, episode: Episode) -> OfflineOut:
    """:class:`OfflineOut` ``fetching`` for a kept episode that is not ready (FR-A17)."""
    release = (await torrents_for(session, [episode.id])).get(episode.id)
    return OfflineOut.fetching(
        episode.state,
        progress=release.progress if release is not None else None,
        seeders=release.live_seeders if release is not None else None,
    )


async def _answer(
    session: SessionDep, settings: SettingsDep, episode_id: int, copy: OfflineCopy | None
) -> OfflineOut:
    """:class:`OfflineOut` for a ready episode, checking the source on disk."""
    jobs = await latest_offline_jobs(session, [episode_id]) if copy is not None else {}
    has_source = await source_on_disk(session, episode_id) is not None
    return OfflineOut.build(
        episode_id,
        copy=copy,
        job=jobs.get(episode_id),
        has_source=has_source,
        codec=settings.offline_codec,
        height=settings.offline_height,
    )


@router.post(
    "/api/episodes/{episode_id}/offline",
    response_model=OfflineOut,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Ask for one episode's small offline copy; keep it when not ready (FR-P6, FR-A17)",
    responses={
        404: {"description": EPISODE_NOT_FOUND},
        409: {
            "description": (
                "ready: no usable copy can be made now — source_gone (the source is gone) or "
                "storage_held (the data volume is under its floor); download the "
                "full-size file. Not ready (a keep): {code, message} with not_aired, "
                "keep_cap (with open[]), acquisition_paused or storage_held"
            )
        },
        429: {
            "description": "copy_queue_full: too many copies queued; download the full-size file"
        },
    },
)
async def request_offline_copy(
    episode_id: EpisodeId, user: CurrentUser, session: SessionDep, settings: SettingsDep
) -> OfflineOut:
    """Queue the copy unless it exists; 202 with where it stands either way.

    On a not-ready episode, keep it for the caller's device (FR-A17) instead.
    """
    episode = await session.get(Episode, episode_id)
    if episode is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=EPISODE_NOT_FOUND)
    if episode.state is not EpisodeState.READY:
        return await _keep(session, settings, user.id, episode)
    try:
        asked = await request_copy(
            session,
            settings,
            episode_id,
            user_id=user.id,
            storage_held=lambda: is_storage_held(session, settings),
        )
    except CopyUnavailable as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=NOT_READY) from exc
    except SourceGone as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=SOURCE_GONE) from exc
    except StorageHeld as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=STORAGE_HELD) from exc
    except CopyQueueFull as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=COPY_QUEUE_FULL
        ) from exc
    await session.commit()
    log.info(
        "offline copy asked for",
        extra={
            "user_id": user.id,
            "episode_id": episode_id,
            "job_id": asked.job.id if asked.job is not None else None,
            "state": asked.copy.state.value if asked.copy is not None else None,
        },
    )
    return OfflineOut.build(
        episode_id,
        copy=asked.copy,
        job=asked.job,
        has_source=asked.has_source,
        codec=settings.offline_codec,
        height=settings.offline_height,
    )


async def _keep(
    session: SessionDep, settings: SettingsDep, user_id: int, episode: Episode
) -> OfflineOut:
    """The keep (FR-A17): 202 ``fetching``, or 409 with the refusal's code and sentence."""
    try:
        outcome = await keep(
            session, user_id=user_id, episode=episode, now=now(), settings=settings
        )
    except KeepRefused as exc:
        await session.rollback()
        detail: dict[str, object] = {"code": exc.code, "message": exc.message}
        if exc.open:
            detail["open"] = [OpenDemandOut.build(found).model_dump() for found in exc.open]
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail) from exc
    await session.commit()
    if outcome.want is None:
        # Ready between the route's read and the keep's: the copy path's
        # answer is one GET away, and nothing was written.
        copy = await session.get(OfflineCopy, episode.id)
        return await _answer(session, settings, episode.id, copy)
    return await _fetching(session, episode)


@router.get(
    "/api/episodes/{episode_id}/offline",
    response_model=OfflineOut,
    summary="Where one episode's small offline copy stands, or its keep (FR-P6, FR-A17)",
    responses={404: {"description": NOT_READY}},
)
async def get_offline_copy(
    episode_id: EpisodeId, user: CurrentUser, session: SessionDep, settings: SettingsDep
) -> OfflineOut:
    """Read-only, and safe to poll: a poll is not a press, so it never restamps a keep.

    A not-ready episode answers ``fetching`` to the caller who keeps it and 404
    to everyone else (FR-A17).
    """
    episode = await session.get(Episode, episode_id)
    if episode is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=NOT_READY)
    if episode.state is not EpisodeState.READY:
        if await kept_by(session, user.id, episode_id):
            return await _fetching(session, episode)
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=NOT_READY)
    copy = await session.get(OfflineCopy, episode_id)
    return await _answer(session, settings, episode_id, copy)


@router.delete(
    "/api/episodes/{episode_id}/offline",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Withdraw the caller's keep on an episode (FR-A17)",
    responses={404: {"description": EPISODE_NOT_FOUND}},
)
async def withdraw_offline_keep(
    episode_id: EpisodeId, user: CurrentUser, session: SessionDep
) -> Response:
    """204 whether or not there was a keep: withdrawing twice is not an error.

    Only the caller's own keep: another user's is never touched.
    """
    if await session.get(Episode, episode_id) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=EPISODE_NOT_FOUND)
    await withdraw_keep(session, user_id=user.id, episode_id=episode_id, now=now())
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


__all__ = ["EPISODE_NOT_FOUND", "NOT_READY", "now", "router"]
