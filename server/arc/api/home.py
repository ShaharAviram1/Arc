"""The home page (FR-W1).

``GET /api/home`` — one call for the four shelves the client renders: continue
watching, ready to watch, behind on, new this week. One call rather than four
because they are one screen and a home page that paints in four stages is worse
than one that paints once; the queries behind them are small and share the
caller.

**Every shelf is decided here, not in the client.** "Ready to watch" was the
exception until 2026-09-17: the client filtered ``new_this_week`` for the ready
episodes it had not started, which quietly added "and it aired in the last seven
days" to a shelf whose whole subject is the file. A ready episode of a show that
finished airing a fortnight ago could not appear on Watch Now at all (owner,
from production). It is now :func:`~arc.services.catalog.progress.ready_to_watch`
— its own query, its own ordering, its own cap — and the client renders what it
is given.

The episodes on this page are the *same shape* as the ones on a show page, and
are filled in the same way: one batched lookup each for the torrents, the
transcode jobs and the renditions of every episode on the page
(:mod:`arc.api.episode_extras`), plus one for which of them the caller has
finished, so a card can say "downloading, 62 %" or "preparing, 40 %" or why the
last attempt failed. Four queries for the whole page, not four per row — the
home page of a user following thirty shows is the one place an N+1 would
actually hurt.

Like the schedule, this endpoint reads the local cache and the caller's own
rows. Nothing here calls a catalogue source — it *queues* two pieces of work
and waits for neither. The page's hero picks from the shows on air this week
and the two seasons around it
(:func:`~arc.services.tmdb.jobs.hero_pool_members`), and one of those with no
backdrop to fill the 21:9 frame is the "hero posters are still bad" the owner
reported on 2026-09-12, again on 2026-09-13 when the frame gained a column of
its own to read, and a third time on 2026-09-17 for the long-runners the pool
carries in (:func:`~arc.services.tmdb.jobs.enqueue_hero_art`);
the shelves
under it are 16:9 episode cards, and an episode with no still is a card framed
around the show's poster rather than the scene it is for
(:func:`~arc.services.tmdb.jobs.enqueue_episode_stills`).

Since M22 it also answers the Arriving now panel (FR-W1, FR-A14, FR-A17):
``arriving`` (:mod:`arc.services.catalog.arriving` — the caller's own live
wants on episodes in flight, their releases and prepare jobs read in the same
``episode_extras`` lookup as the shelves) and ``demand``/``keep`` counts from
:func:`~arc.services.acquisition.demand.open_demands` and
:func:`~arc.services.acquisition.keep.open_keeps`. All of it is reads.
"""

from __future__ import annotations

from datetime import UTC, datetime

from fastapi import APIRouter

from arc.api.anime_schemas import AnimeSummary, PrepareState
from arc.api.deps import CurrentUser, SessionDep, SettingsDep
from arc.api.episode_extras import episode_extras
from arc.api.schedule_schemas import (
    ArrivingEntry,
    ArrivingEpisode,
    BehindEntry,
    ContinueWatchingEntry,
    FailureEntry,
    HomePage,
    NewEpisodeEntry,
    OpenCount,
)
from arc.models import EpisodeState
from arc.services.acquisition.demand import open_demands
from arc.services.acquisition.keep import open_keeps
from arc.services.acquisition.rules import demand_max_open, keep_max_open
from arc.services.catalog import list_progress_for, list_status_for
from arc.services.catalog.arriving import ArrivingRow, Phase, arriving_for, order_arriving
from arc.services.catalog.failures import failures_for_user
from arc.services.catalog.progress import behind_for_user, new_this_week, ready_to_watch
from arc.services.playback.progress import completed_episode_ids, continue_watching
from arc.services.playback.rewatch import open_rewatches, pass_finished
from arc.services.tmdb.jobs import enqueue_episode_stills, enqueue_hero_art

router = APIRouter(prefix="/api/home", tags=["home"])


def now() -> datetime:
    """The clock "aired", "behind by N" and "this week" are measured against.

    A function so a test can pin it: every number on this page is a comparison
    against the present, and asserting them needs a fixed one.
    """
    return datetime.now(UTC)


@router.get(
    "",
    response_model=HomePage,
    summary="Continue watching, ready to watch, behind on, new this week",
)
async def home(user: CurrentUser, session: SessionDep, settings: SettingsDep) -> HomePage:
    at = now()
    behind = await behind_for_user(session, user, now=at)
    fresh = await new_this_week(session, user, now=at)
    started = await continue_watching(session, user_id=user.id)
    ready = await ready_to_watch(session, user)
    # The banner above the hero (FR-W6, M16): the caller's own broken episodes
    # and their own MyAnimeList writes that did not land. Nothing global — an
    # admin sees their own wants here and the whole queue in the admin panel.
    failures = await failures_for_user(session, user)
    # The Arriving now panel (FR-W1, M22): the caller's own live wants on
    # episodes being searched for, downloaded or prepared, and their open
    # demands and keeps by the one shared definition of each (FR-A14,
    # FR-A17). Read-only, like everything above. Uncapped here: the order
    # needs each row's progress, which comes out of the one extras lookup.
    coming = await arriving_for(session, user_id=user.id, now=at)
    demanded = {found.episode_id for found in await open_demands(session, user.id)}
    kept = {found.episode_id for found in await open_keeps(session, user.id, now=at)}
    demand_count = OpenCount(open=len(demanded), max=await demand_max_open(session))
    keep_count = OpenCount(open=len(kept), max=await keep_max_open(session))

    shelves = (fresh, started, ready)
    # The failure rows' shows join the badge lookup below, and only that one:
    # a failure row carries a number and a state, not an ``EpisodeOut``, so it
    # asks nothing of ``episode_extras``' four lookups.
    anime_ids = [row.anime.id for shelf in shelves for row in shelf]
    anime_ids += [row.anime.id for row in failures]
    anime_ids += [row.anime.id for row in coming]
    episode_ids = [row.episode.id for shelf in shelves for row in shelf]
    # The arriving episodes ride on the same lookup (their releases and
    # prepare jobs), so the panel adds no query of its own to it.
    episode_ids += [row.episode.id for row in coming]
    # One lookup for the list badges on the cards. Most rows are on the
    # caller's list, but not all: since M21 a rewatch pass, a demand or a walk
    # can put a show that is not on it on Continue watching or Ready to watch
    # (no badge then), and a failure row can be a sample's.
    statuses = await list_status_for(session, user_id=user.id, anime_ids=anime_ids)
    # And one for FR-W5's other half: an episode at or below the viewer's list
    # progress is watched, which on a list imported from MyAnimeList is most
    # of this page. Per show rather than per episode, so it is one query for
    # every shelf at once.
    progress = await list_progress_for(session, user_id=user.id, anime_ids=anime_ids)
    extras = await episode_extras(
        session,
        episode_ids,
        offline_codec=settings.offline_codec,
        offline_height=settings.offline_height,
    )
    # Only "new this week" needs this: a continue-watching row carries its own
    # ``completed`` out of the query that found it (a rewatch left half-way is
    # on that shelf and is watched), so asking again would be a second query
    # for an answer already in hand.
    completed = await completed_episode_ids(
        session, user_id=user.id, episode_ids=[row.episode.id for row in fresh]
    )
    # FR-W7: a show in an open rewatch pass reads the pass (FR-W5 as
    # ``rewatch.watch_view`` reads it) — watched means finished in the pass,
    # and the list's progress counts for nothing. One query per open pass
    # with a row on this page; a user has a handful at most.
    # The same passes say which cards carry the "Rewatch" label (``in_rewatch``,
    # M21 T10): no query of their own.
    passes = {found.anime_id: found for found in await open_rewatches(session, user_id=user.id)}
    in_pass: set[int] = set()
    for anime_id, found in passes.items():
        on_page = [row.episode.id for shelf in shelves for row in shelf if row.anime.id == anime_id]
        if on_page:
            in_pass |= await pass_finished(session, found, episode_ids=on_page)

    def arriving_progress(row: ArrivingRow) -> float | None:
        """The download's share while downloading, the prepare step's while preparing."""
        if row.phase is Phase.DOWNLOADING:
            release = extras.torrents.get(row.episode.id)
            return release.progress if release is not None else None
        if row.phase is Phase.PREPARING and row.episode.state is EpisodeState.PREPARING:
            job = extras.transcode_jobs.get(row.episode.id)
            return PrepareState.from_job(job, row.episode.state).progress
        return None

    def arriving_seeders(row: ArrivingRow) -> int | None:
        if row.phase is not Phase.DOWNLOADING:
            return None
        release = extras.torrents.get(row.episode.id)
        return release.torrent.seeders if release is not None else None

    def list_progress_of(anime_id: int) -> int:
        return 0 if anime_id in passes else progress.get(anime_id, 0)

    def completed_of(anime_id: int, episode_id: int, otherwise: bool) -> bool:
        return episode_id in in_pass if anime_id in passes else otherwise

    # Nothing on this response waits on either of these: the queue rows are
    # written here, a worker fetches the pictures, and the next visit to the
    # page finds them. Two SELECTs, each returning nothing once the art is in.
    #
    # The stills first, so that where both want the same show the full
    # enrichment is the job that stands: one dedupe key per show, and the first
    # caller wins. Every 16:9 card on this page whose episode has no still of
    # its own — Continue watching and Ready to watch — is a card framed around
    # the show's poster instead (``client/src/pages/Home.tsx``), which is
    # honest but is not the picture the card is for (owner, 2026-09-12).
    # Continue watching first, then Ready to watch: the two 16:9 shelves, in
    # the order the page draws them, so the eight the limit allows go to the
    # cards nearest the top. ``new_this_week`` is last and is no longer a 16:9
    # card at all — the This-week shelf is a broadcast time and a 2:3 thumb —
    # but it is still the week's episodes, which are the ones a still is most
    # likely to be missing for, and a show page opened from one of those tiles
    # wants the pictures too.
    no_still = [
        row.anime.id
        for shelf in (started, ready, fresh)
        for row in shelf
        if row.episode.still_url is None
    ]
    # Both are no-ops without a ``TMDB_API_KEY``: the queue row would exist
    # only to log a skip, and on a keyless deployment every row is a hole for
    # ever, so the page would write twenty of them per visit.
    queued = await enqueue_episode_stills(session, no_still, settings=settings)
    # One SELECT that returns nothing once the hero pool's art is in.
    queued += await enqueue_hero_art(session, settings=settings, now=at)
    if queued:
        await session.commit()

    return HomePage(
        continue_watching=[
            ContinueWatchingEntry.from_row(
                row,
                now=at,
                list_status=statuses.get(row.anime.id),
                list_progress=list_progress_of(row.anime.id),
                completed=completed_of(row.anime.id, row.episode.id, row.completed),
                release=extras.torrents.get(row.episode.id),
                rendition=extras.renditions.get(row.episode.id),
                transcode_job=extras.transcode_jobs.get(row.episode.id),
                offline=extras.offline.out(row.episode),
                trip_only=row.episode.id in extras.trip_only,
                in_rewatch=row.anime.id in passes,
            )
            for row in started
        ],
        ready_to_watch=[
            NewEpisodeEntry.from_row(
                row,
                now=at,
                list_status=statuses.get(row.anime.id),
                # Never completed and never at or below the progress: the query
                # excludes both (FR-W5 read backwards; in a pass, finished in
                # it), so the flag is false by construction and asking the
                # database again would be a third round trip for an answer the
                # ``WHERE`` clause already gave.
                completed=False,
                list_progress=list_progress_of(row.anime.id),
                release=extras.torrents.get(row.episode.id),
                rendition=extras.renditions.get(row.episode.id),
                transcode_job=extras.transcode_jobs.get(row.episode.id),
                offline=extras.offline.out(row.episode),
                trip_only=row.episode.id in extras.trip_only,
                in_rewatch=row.anime.id in passes,
            )
            for row in ready
        ],
        behind=[BehindEntry.from_row(row) for row in behind],
        failures=[
            # A sample (FR-A8) has no list entry at all, so this is often
            # ``None`` here where it never is on a shelf row.
            FailureEntry.from_row(row, list_status=statuses.get(row.anime.id))
            for row in failures
        ],
        new_this_week=[
            NewEpisodeEntry.from_row(
                row,
                now=at,
                list_status=statuses.get(row.anime.id),
                completed=completed_of(row.anime.id, row.episode.id, row.episode.id in completed),
                list_progress=list_progress_of(row.anime.id),
                release=extras.torrents.get(row.episode.id),
                rendition=extras.renditions.get(row.episode.id),
                transcode_job=extras.transcode_jobs.get(row.episode.id),
                offline=extras.offline.out(row.episode),
                trip_only=row.episode.id in extras.trip_only,
                in_rewatch=row.anime.id in passes,
            )
            for row in fresh
        ],
        arriving=[
            ArrivingEntry(
                anime=AnimeSummary.from_anime(row.anime, statuses.get(row.anime.id)),
                episode=ArrivingEpisode(
                    id=row.episode.id, number=row.episode.number, title=row.episode.title
                ),
                state=row.episode.state,
                progress=arriving_progress(row),
                seeders=arriving_seeders(row),
                demanded=row.episode.id in demanded,
                kept=row.episode.id in kept,
            )
            for row in order_arriving(coming, arriving_progress)
        ],
        demand=demand_count,
        keep=keep_count,
    )


__all__ = ["now", "router"]
