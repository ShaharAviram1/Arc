"""Admin-editable rules: ``settings`` (architecture.md §4, §9).

Anything an admin can change at runtime lives here rather than in the
environment: the acquisition window N, the retention windows G and D, group
and resolution preferences, languages (FR-D2, FR-T5). ``arc/config.py`` keeps
only what a process needs before it can reach the database.

:data:`DEFAULT_SETTINGS` is the single source for first-boot values; the
initial migration seeds exactly these keys.
"""

from __future__ import annotations

from types import MappingProxyType
from typing import Any, Final

from sqlalchemy import String
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from arc.db import Base

#: First-boot values. Every value is JSON, so a list-valued rule
#: (``preferred_groups``) and a scalar one live in the same column.
DEFAULT_SETTINGS: Final[MappingProxyType[str, Any]] = MappingProxyType(
    {
        # Ordered list of release groups to prefer; empty means "no
        # preference, rank on resolution and seeders" (FR-A3).
        "preferred_groups": [],
        "preferred_resolution": "1080p",
        "fallback_resolution": "720p",
        # N — how many unwatched episodes ahead to keep (FR-A1). One since M20
        # (owner 2026-10-13): one episode ready per watcher, with one more
        # fetched once the current one is half watched (M20 T4). The initial
        # migration seeded 2; ``seed_m20_settings`` moves a row still at 2.
        "look_ahead_n": 1,
        # How many episodes ahead to keep instead of N for a thinly seeded show
        # (FR-A1, owner 2026-10-20); the window takes the larger of the two.
        "look_ahead_slow": 3,
        # Fewer seeders than this on a show's newest fetched release marks the
        # show "thinly seeded" (FR-A1, owner 2026-10-20). 0: never.
        "slow_swarm_seeders": 20,
        # K — how many shows one user may have fetching at once (FR-A10).
        # 0 means *unlimited*, which is the opposite of what 0 means for N
        # above. Five is what one disk and qBittorrent's handful of download
        # slots actually allow to arrive at the same time; the shows over the
        # cap wait visibly on their own page and start as the others finish.
        "slot_cap_k": 5,
        # How many episodes one user may have fetching *on request* at once
        # (FR-A14, M21: a click on any aired episode demands it). 0 removes
        # the cap, like K above; three lets a user line up a few without one
        # person's clicking taking every download slot.
        "demand_max_open": 3,
        # How many episodes one user may have asked to keep on a device while
        # the server lacked them (FR-A17, M22: Keep offline on an episode that
        # is not ready). 0 removes the cap; counted apart from the demands.
        "keep_max_open": 5,
        # G — grace days before files are deleted (FR-T1).
        "grace_days_g": 7,
        # D — days a ready episode may sit unwatched before the want is
        # dropped (FR-T2).
        "unwatched_days_d": 21,
        # Hours an episode's files survive after the last completion by
        # everyone who wanted it, under M20's delete-after-watching rule
        # (FR-T1, owner 2026-10-13; behaviour in M20 T8). 0 means "at the next
        # hourly sweep"; six covers a rewatch the same evening.
        "watched_grace_hours": 6,
        # While true, the sweep of a pack's leftover files — the ones nobody
        # selected (priority 0) that qBittorrent still wrote partly to disk —
        # only logs what it would delete (FR-T1, M21). Seeded on: the logs are
        # read before anyone switches it off.
        "batch_sweep_dry_run": True,
        # The acquisition kill switch. False on a fresh install: Arc acquires
        # by default, and this is the admin's brake for the day a list import
        # or a rule change asks for more than the machine (or the tracker)
        # should be given at once. Read by ``compute_wants`` and
        # ``search_release``; ``poll_qbit`` ignores it, so downloads already in
        # flight still finish and still reach the library.
        "acquisition_paused": False,
        # The storage floor, in whole GB (FR-T6). While free space on the data
        # volume is below it acquisition holds itself: the reconciler still
        # drops, shelves and cancels — those free room — but no new search
        # starts, and it resumes on its own once retention has made space. 10
        # GB is about two episodes' source plus their renditions plus the
        # transcode's scratch, which is the smallest margin that still leaves
        # the machine somewhere to put what it is already holding.
        "min_free_gb": 10,
        # Whether a finished show with no acceptable single at all may take a
        # batch and download only the wanted episode's file (FR-A4's
        # exception, FR-A11). True on a fresh install: it is the behaviour the
        # owner asked for, and for an old show it is often the difference
        # between an episode and a fortnight of "searching". It is here as the
        # kill switch for the riskiest acquisition change since M6 — turning
        # it off leaves every other path byte-identical, since nothing but
        # ``search_release``'s batch branch reads it, and a batch already in
        # flight is unaffected.
        "batch_fallback": True,
        # On a finished show, a season pack with at least this many times the
        # best single's seeders (and at least 4) is taken file by file instead
        # of the single (FR-A4/FR-A11, owner 2026-10-20). 0: never prefer one.
        "batch_prefer_ratio": 3,
        # How long a ready episode's small offline copy (FR-P6) may go
        # unfetched before it is deleted, counted from the last time the media
        # route served it, else from when it was made. Seven days: long enough
        # for every device in a household to pick it up, short enough that
        # copies nobody is keeping do not quietly double the disk.
        "offline_idle_days": 7,
        # The most episodes one trip may take (FR-A12, owner 2026-10-05). 50,
        # which is also the most the panel accepts: a trip is the next stretch
        # of one show, and fifty is past a whole cour or two of anything.
        "trip_max_episodes": 50,
        # How long a trip's copies wait for the device (FR-A12): an episode's
        # copy goes unclaimed this many days after it became available and it
        # is deleted; a trip that reaches this many days with an episode never
        # made gives up on it. Fourteen: a fortnight away is a long trip.
        "trip_copy_days": 14,
        # Fewest seeders Nyaa must list for a pack before a trip prefers it to
        # singles (FR-A12, owner incident 2026-10-06): the first real trip took
        # a 16 GB pack listed with four seeders and sat at 0 % while well
        # seeded singles existed. Ten: a pack that many people hold finishes.
        "trip_pack_min_seeders": 10,
        # Fewer seeders than this on a fetch raises a "few seeders, pin this
        # show if you want to keep it" notice on the show (FR-A16, owner
        # 2026-10-13; behaviour in M20 T9). 0 never warns.
        "min_seeders_warn": 3,
        "sub_lang": "en",
        "audio_lang": "ja",
        # No "max_transcodes" here: the ffmpeg concurrency cap is a property of
        # the machine, not an editable rule, and it must be known before the
        # database is reachable. It stays MAX_TRANSCODES in arc.config
        # (architecture.md §9); two homes for one number is one too many.
    }
)


class Setting(Base):
    """One admin-editable rule."""

    __tablename__ = "settings"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[Any] = mapped_column(JSONB, nullable=False)
