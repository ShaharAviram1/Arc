"""Keep one episode for a device: Keep offline on an episode the server lacks (FR-A17, M22).

Owner, 2026-12-25: "an option to download single episode without initiating a
trip, just have a download button". On a ``ready`` episode the button is
FR-S9's as before and writes nothing here. On an aired episode that is **not
ready**, a press is a **keep**: the server wants the episode for that user,
whatever their list status, progress, dormancy (FR-A9) or slot cap (FR-A10: a
kept episode holds no slot and is never refused one), and whatever a device
of theirs holds — until a device of theirs holds *it*. It mirrors
:mod:`arc.services.acquisition.demand`; :func:`keep` takes the want lock and
then, in this order:

1. a ``ready`` episode writes nothing and counts for nothing (before the lock):
   the device goes straight to the copy;
2. an episode that has not aired is refused :data:`NOT_AIRED`;
3. an episode the caller already has an **open** keep on is restamped and
   skips the cap;
4. a new keep beyond ``keep_max_open`` open ones (0 = no cap) is refused
   :data:`KEEP_CAP`, with the open ones listed (:func:`open_keeps`) — counted
   under the lock, so two presses cannot both take the last place;
5. while paused or held for disk space, an episode that still needs fetching is
   refused (:data:`ACQUISITION_PAUSED`, :data:`STORAGE_HELD`).

An accepted keep upserts the (user, episode) want with ``kept_at = now``
(clearing any drop, and the ``trip``/``sample`` flags, as a demand does),
starts the search at the demand's priority with ``retry_now``, moves a
download already in flight to the top of the client's queue (``qbit_top``)
and queues a reconciliation. **No live remux**: nobody is watching. The
episode is then prepared for streaming as normal and the device asks for its
small copy (FR-P6) — never the trip-only copy-only path.

A keep is **open** while its row is live, ``kept_at`` is set, the user has not
finished the episode since the press and no device of theirs has reported
holding it since the press. The reconciler
(:func:`~arc.services.acquisition.wants._kept_wants`) ends it on those two
events and after D days without a press; :func:`withdraw_keep` is the fourth
ending. A demand and a keep on one row are counted apart: each cap counts its
own.

Nothing here touches a list entry, a rewatch pass or MyAnimeList.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import and_, case, exists, or_, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import ColumnElement

from arc.config import Settings
from arc.models import (
    Anime,
    DeviceHolding,
    Episode,
    EpisodeState,
    Trip,
    TripEpisode,
    TripEpisodeState,
    TripState,
    Want,
    WatchProgress,
)
from arc.services.acquisition.demand import (
    ACQUISITION_PAUSED,
    ACQUISITION_PAUSED_MESSAGE,
    NEEDS_FETCH,
    NOT_AIRED,
    NOT_AIRED_MESSAGE,
    STORAGE_HELD,
    STORAGE_HELD_MESSAGE,
    OpenDemand,
    _aired,
    _raise_queued_search,
)
from arc.services.acquisition.names import (
    DEMAND_PRIORITY,
    QBIT_TOP,
    QBIT_TOP_PRIORITY,
    enqueue_compute_wants,
    top_dedupe_key,
)
from arc.services.acquisition.rules import is_paused, is_storage_held, keep_max_open
from arc.services.acquisition.wants import (
    REASON_WITHDRAWN,
    cancel_if_unwanted,
    enqueue_cancel,
    lock_wants,
    release_if_unwanted,
    start_search,
    user_plan,
)
from arc.services.catalog.cache import preferred_title
from arc.services.jobs.queue import enqueue

log = logging.getLogger(__name__)

KEEP_CAP = "keep_cap"

#: One of the caller's open keeps, as the cap refusal lists it: the same shape
#: as an open demand (episode, show, title, number).
OpenKeep = OpenDemand


def keep_cap_message(cap: int) -> str:
    """The cap refusal's sentence (FR-A17)."""
    episodes = "episode" if cap == 1 else "episodes"
    return (
        f"You already have {cap} {episodes} waiting to be kept offline. "
        "Wait for one to finish downloading or stop waiting for one first."
    )


class KeepRefused(Exception):
    """A keep Arc will not act on, with a code and a sentence for a person.

    ``open`` is the caller's open keeps, set only on :data:`KEEP_CAP`.
    """

    def __init__(self, code: str, message: str, open: tuple[OpenKeep, ...] = ()) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.open = open


def _open_condition() -> ColumnElement[bool]:
    """The WHERE clause of an open keep, over ``Want`` and an outer-joined progress."""
    held_since = exists().where(
        DeviceHolding.user_id == Want.user_id,
        DeviceHolding.episode_id == Want.episode_id,
        DeviceHolding.reported_at >= Want.kept_at,
    )
    return and_(
        Want.dropped_at.is_(None),
        Want.kept_at.is_not(None),
        or_(WatchProgress.finished_at.is_(None), WatchProgress.finished_at < Want.kept_at),
        ~held_since,
    )


async def open_keeps(session: AsyncSession, user_id: int) -> list[OpenKeep]:
    """The user's open keeps, oldest press first (FR-A17). Read-only.

    Open: a live want with ``kept_at`` set, no ``watch_progress.finished_at``
    at or after it, and no ``device_holdings`` row of the user's for the
    episode reported at or after it. Read under the want lock by :func:`keep`,
    so the count the cap is checked against is the one the write lands on.
    """
    rows = await session.execute(
        select(Want.episode_id, Episode.anime_id, Episode.number, Anime)
        .join(Episode, Episode.id == Want.episode_id)
        .join(Anime, Anime.id == Episode.anime_id)
        .outerjoin(
            WatchProgress,
            (WatchProgress.user_id == Want.user_id) & (WatchProgress.episode_id == Want.episode_id),
        )
        .where(Want.user_id == user_id, _open_condition())
        .order_by(Want.kept_at, Want.episode_id)
    )
    return [
        OpenKeep(
            episode_id=episode_id, anime_id=anime_id, title=preferred_title(anime), number=number
        )
        for episode_id, anime_id, number, anime in rows.all()
    ]


@dataclass(frozen=True, slots=True)
class KeepOutcome:
    """What one keep did."""

    episode: Episode
    #: The kept want; ``None`` when the episode was already ready.
    want: Want | None
    #: Whether the episode moved into ``wanted`` (a search was started).
    started: bool
    #: Whether a ``qbit_top`` was queued (the episode was downloading).
    topped: bool

    @property
    def state(self) -> EpisodeState:
        return self.episode.state


async def keep(
    session: AsyncSession,
    *,
    user_id: int,
    episode: Episode,
    now: datetime,
    settings: Settings | None = None,
) -> KeepOutcome:
    """Want this episode until a device of the user holds it (FR-A17). Flushes; the caller commits.

    Raises :class:`KeepRefused` with :data:`NOT_AIRED`, :data:`KEEP_CAP` (with
    ``open``), :data:`ACQUISITION_PAUSED` or :data:`STORAGE_HELD`, in the
    module docstring's order. ``settings`` is what makes the disk measurable;
    without one there is no measurement, which is never held.
    """
    if episode.state is EpisodeState.READY:
        # Nothing to fetch: the device asks for the copy. No row, no count.
        return KeepOutcome(episode=episode, want=None, started=False, topped=False)
    await lock_wants(session)
    if not await _aired(session, episode, now=now):
        raise KeepRefused(NOT_AIRED, NOT_AIRED_MESSAGE)
    opened = await open_keeps(session, user_id)
    if all(found.episode_id != episode.id for found in opened):
        # A new keep: the cap applies. A press on an open one only restamps it.
        cap = await keep_max_open(session)
        if cap and len(opened) >= cap:
            raise KeepRefused(KEEP_CAP, keep_cap_message(cap), tuple(opened))
    if episode.state in NEEDS_FETCH:
        if await is_paused(session):
            raise KeepRefused(ACQUISITION_PAUSED, ACQUISITION_PAUSED_MESSAGE)
        if settings is not None and await is_storage_held(session, settings):
            raise KeepRefused(STORAGE_HELD, STORAGE_HELD_MESSAGE)

    # An upsert, so two presses arriving together cannot collide on the key.
    # A dropped row brought back by the press loses any demand it still
    # carried (only a new click makes a demand); a live one keeps its demand.
    statement = pg_insert(Want).values(user_id=user_id, episode_id=episode.id, kept_at=now)
    await session.execute(
        statement.on_conflict_do_update(
            index_elements=[Want.user_id, Want.episode_id],
            set_={
                "kept_at": now,
                "demanded_at": case((Want.dropped_at.is_(None), Want.demanded_at), else_=None),
                "dropped_at": None,
                "drop_reason": None,
                "trip": False,
                "sample": False,
            },
        )
    )
    want = await session.get(Want, (user_id, episode.id), populate_existing=True)

    started, _ = await start_search(
        session, episode, now=now, retry_now=True, priority=DEMAND_PRIORITY
    )
    await _raise_queued_search(session, episode.id)
    topped = False
    if episode.state is EpisodeState.DOWNLOADING:
        await enqueue(
            session,
            QBIT_TOP,
            {"episode_id": episode.id},
            priority=QBIT_TOP_PRIORITY,
            dedupe_key=top_dedupe_key(episode.id),
        )
        topped = True
    await enqueue_compute_wants(session)
    await session.flush()
    log.info(
        "episode kept for a device",
        extra={
            "user_id": user_id,
            "episode_id": episode.id,
            "state": episode.state.value,
            "started": started,
            "topped": topped,
        },
    )
    return KeepOutcome(episode=episode, want=want, started=started, topped=topped)


async def kept_by(session: AsyncSession, user_id: int, episode_id: int) -> bool:
    """Whether the user has an open keep on this episode (``GET …/offline``). Read-only."""
    found = await session.scalar(
        select(Want.episode_id)
        .outerjoin(
            WatchProgress,
            (WatchProgress.user_id == Want.user_id) & (WatchProgress.episode_id == Want.episode_id),
        )
        .where(Want.user_id == user_id, Want.episode_id == episode_id, _open_condition())
        .limit(1)
    )
    return found is not None


async def withdraw_keep(
    session: AsyncSession, *, user_id: int, episode_id: int, now: datetime
) -> bool:
    """Withdraw the caller's keep on an episode ("Tap to stop waiting"). Flushes.

    ``kept_at`` goes back to null — after the question :func:`~arc.services.
    acquisition.demand.withdraw` asks, with an open demand on the same row as
    one more answer: **does anything the user follows still want this episode
    now?** Yes (a window, walk, pass, prefetch, a pending trip episode, their
    own live demand on it): the row stays live as that. No: the row is shelved
    :data:`~arc.services.acquisition.wants.REASON_WITHDRAWN` and the episode
    released or its download cancelled unless another user still wants it.
    Runs while acquisition is paused too: the user asked, and it frees space.

    ``True`` when there was a keep to withdraw; a second call changes nothing
    and queues nothing. Taken under the want lock.
    """
    await lock_wants(session)
    want = await session.get(Want, (user_id, episode_id), populate_existing=True)
    if want is None or want.kept_at is None:
        return False
    on_trip = await session.scalar(
        select(TripEpisode.episode_id)
        .join(Trip, Trip.id == TripEpisode.trip_id)
        .where(
            and_(
                Trip.user_id == user_id,
                Trip.state == TripState.ACTIVE,
                TripEpisode.episode_id == episode_id,
                TripEpisode.state == TripEpisodeState.PENDING,
            )
        )
        .limit(1)
    )
    demanded = want.dropped_at is None and want.demanded_at is not None
    followed = (
        demanded
        or on_trip is not None
        or (user_id, episode_id) in (await user_plan(session, user_id, now=now)).desired
    )
    want.kept_at = None
    cancelled = False
    if not followed and want.dropped_at is None:
        want.dropped_at = now
        want.drop_reason = REASON_WITHDRAWN
        await session.flush()
        episode = await session.get(Episode, episode_id)
        if episode is not None and not await release_if_unwanted(session, episode):
            cancelled = await cancel_if_unwanted(session, episode)
            if cancelled:
                await session.flush()
                await enqueue_cancel(session, episode_id)
    await enqueue_compute_wants(session)
    await session.flush()
    log.info(
        "keep withdrawn",
        extra={
            "user_id": user_id,
            "episode_id": episode_id,
            "kept": followed,
            "cancelled": cancelled,
        },
    )
    return True


@dataclass(frozen=True, slots=True)
class KeepRefusal:
    """A refusal a press would get: the keep's code and its sentence."""

    code: str
    message: str


@dataclass(frozen=True, slots=True)
class KeepGate:
    """One user's standing with Keep offline right now (``AnimeDetail.keep``). Pure once built.

    The read side of :func:`keep`, as
    :class:`~arc.services.acquisition.demand_gate.DemandGate` is of the demand:
    ``open`` (oldest press first), ``max_open`` (0 = none), and the two stops.
    """

    open: tuple[OpenKeep, ...] = ()
    max_open: int = 0
    paused: bool = False
    held: bool = False

    @property
    def open_ids(self) -> frozenset[int]:
        """The episode ids of the open keeps (``EpisodeOut.kept``)."""
        return frozenset(found.episode_id for found in self.open)

    @property
    def at_cap(self) -> bool:
        return self.max_open > 0 and len(self.open) >= self.max_open

    def refusal(self) -> KeepRefusal | None:
        """The first refusal a press on a not-ready row would get: cap, pause, hold."""
        if self.at_cap:
            return KeepRefusal(KEEP_CAP, keep_cap_message(self.max_open))
        if self.paused:
            return KeepRefusal(ACQUISITION_PAUSED, ACQUISITION_PAUSED_MESSAGE)
        if self.held:
            return KeepRefusal(STORAGE_HELD, STORAGE_HELD_MESSAGE)
        return None


async def keep_gate(session: AsyncSession, user_id: int, *, settings: Settings | None) -> KeepGate:
    """Read the four facts for one user. Read-only."""
    return KeepGate(
        open=tuple(await open_keeps(session, user_id)),
        max_open=await keep_max_open(session),
        paused=await is_paused(session),
        held=settings is not None and await is_storage_held(session, settings),
    )


__all__ = [
    "ACQUISITION_PAUSED",
    "KEEP_CAP",
    "NOT_AIRED",
    "STORAGE_HELD",
    "KeepGate",
    "KeepOutcome",
    "KeepRefusal",
    "KeepRefused",
    "OpenKeep",
    "keep",
    "keep_cap_message",
    "keep_gate",
    "kept_by",
    "open_keeps",
    "withdraw_keep",
]
