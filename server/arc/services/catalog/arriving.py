"""What is on its way to **me** (FR-W1's Arriving now panel; FR-A14, FR-A17; M22).

Home's Arriving now panel lists the episodes the viewer holds a **live want**
on (``wants.dropped_at`` null — a window, a walk, a pass, a prefetch, a trip, a
demand or a keep; whatever put it there) whose episode is on its way: being
searched for, downloading, or being prepared. Three things it is not, each
from the plan's decision 3 and FR-W1 as amended in M22:

* **Not global.** Only the viewer's own wants, as the failure banner
  (:mod:`arc.services.catalog.failures`) reads them; another user wanting the
  same episode adds nothing and changes neither flag.
* **Not the failure banner.** ``failed`` and ``unavailable`` are FR-W6's: an
  episode resting there has nothing happening to it, so it is not arriving.
  ``ready`` has arrived, ``not_wanted`` is not being fetched, and an episode
  that has not aired is not being searched for yet.
* **Not a write.** One query over the viewer's wants, and one more over the
  searching shows' episodes for the catalogue's "aired" rule
  (:func:`~arc.services.catalog.airing.has_aired`) only when a searching row
  is on hand. Nothing is stamped or queued.

The progress, seeders and flags are filled in by the route from the lookups
it already makes (:mod:`arc.api.home`); the order and the cap are here
(:func:`order_arriving`), pure, so the table in the tests is the rule.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import datetime
from enum import IntEnum
from typing import Final

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from arc.models import Anime, Episode, EpisodeState, Want
from arc.services.catalog.airing import has_aired

#: The most rows the panel is sent. A handful is what a panel shows; the
#: demand and keep caps (5 each by default) plus a few windows fit under it.
ARRIVING_LIMIT: Final[int] = 12


class Phase(IntEnum):
    """Where an arriving episode is, in the panel's order (lower first)."""

    DOWNLOADING = 0
    PREPARING = 1
    SEARCHING = 2


#: §6's in-flight states, by the panel's phase. ``downloaded`` is preparing:
#: the bytes are down and the matcher and the prepare step are what is left.
PHASES: Final[dict[EpisodeState, Phase]] = {
    EpisodeState.WANTED: Phase.SEARCHING,
    EpisodeState.SEARCHING: Phase.SEARCHING,
    EpisodeState.DOWNLOADING: Phase.DOWNLOADING,
    EpisodeState.DOWNLOADED: Phase.PREPARING,
    EpisodeState.MATCHING: Phase.PREPARING,
    EpisodeState.MATCHED: Phase.PREPARING,
    EpisodeState.PREPARING: Phase.PREPARING,
}

ARRIVING_STATES: Final[frozenset[EpisodeState]] = frozenset(PHASES)


@dataclass(frozen=True, slots=True)
class ArrivingRow:
    """One episode on its way to the viewer, before progress is known."""

    anime: Anime
    episode: Episode

    @property
    def phase(self) -> Phase:
        return PHASES[self.episode.state]


async def arriving_for(session: AsyncSession, *, user_id: int, now: datetime) -> list[ArrivingRow]:
    """The viewer's live wants whose episode is searching, downloading or preparing. Read-only.

    Unordered and uncapped: :func:`order_arriving` needs each row's progress,
    which the route reads in its one batched lookup for the whole page. One
    query, plus one over the searching rows' shows for the aired rule.
    """
    rows = await session.execute(
        select(Anime, Episode)
        .join(Episode, Episode.anime_id == Anime.id)
        .join(Want, Want.episode_id == Episode.id)
        .where(
            Want.user_id == user_id,
            Want.dropped_at.is_(None),
            Episode.state.in_(ARRIVING_STATES),
        )
    )
    found = [ArrivingRow(anime=anime, episode=episode) for anime, episode in rows.all()]
    searching = {row.anime.id for row in found if row.phase is Phase.SEARCHING}
    if not searching:
        return found
    # "Searching" for an episode that has not aired is not arriving: the
    # catalogue's own rule, against each show's own rows.
    siblings: dict[int, list[Episode]] = defaultdict(list)
    for episode in (
        await session.scalars(
            select(Episode).where(Episode.anime_id.in_(searching)).order_by(Episode.number)
        )
    ).all():
        siblings[episode.anime_id].append(episode)
    return [
        row
        for row in found
        if row.phase is not Phase.SEARCHING
        or has_aired(row.anime, siblings[row.anime.id], row.episode, now=now)
    ]


def order_arriving(
    rows: Iterable[ArrivingRow],
    progress_of: Callable[[ArrivingRow], float | None],
    *,
    limit: int = ARRIVING_LIMIT,
) -> list[ArrivingRow]:
    """Downloading (furthest first), then preparing (furthest first), then searching; capped.

    ``progress_of`` is the row's 0..1, or ``None`` before anything reported
    (sorted after every number in its phase). The episode id breaks ties, so
    two identical requests answer in one order.
    """

    def key(row: ArrivingRow) -> tuple[int, float, int]:
        progress = progress_of(row)
        return (row.phase, -(progress if progress is not None else -1.0), row.episode.id)

    return sorted(rows, key=key)[: max(limit, 0)]


__all__ = [
    "ARRIVING_LIMIT",
    "ARRIVING_STATES",
    "PHASES",
    "ArrivingRow",
    "Phase",
    "arriving_for",
    "order_arriving",
]
