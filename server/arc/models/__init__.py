"""SQLAlchemy models, one module per aggregate (architecture.md §3, §4).

Importing this package is what makes ``Base.metadata`` complete: Alembic's
``env.py`` and anything that creates tables must import ``arc.models``, never
``arc.db`` alone.
"""

from __future__ import annotations

from arc.db import Base
from arc.models.acquisition import (
    EPISODE_FILE_INDEX,
    KIND_EPISODE_PREDICATE,
    PACK_PICK_DISMISSED,
    PACK_PICK_EPISODE_INDEX,
    PACK_PICK_PICKED,
    PACK_PICK_REASON,
    PENDING_PACK_PICK_INDEX,
    PICKABLE_STATES,
    WANTED_CLAIM_INDEX,
    PackPick,
    Torrent,
    TorrentFile,
    Want,
)
from arc.models.anime import Anime, Episode
from arc.models.devices import (
    DEVICE_REPORTS_INDEX,
    HOLDINGS_USER_REPORTED_INDEX,
    DeviceHolding,
    DeviceReport,
)
from arc.models.enums import (
    EpisodeState,
    JobStatus,
    ListStatus,
    MalWriteCause,
    MalWriteStatus,
    OfflineCopyState,
    ResetDelivery,
    ReviewState,
    SessionKind,
    TorrentKind,
    TripEpisodeState,
    TripState,
    UpdatedBy,
    UserRole,
)
from arc.models.job import (
    DEFAULT_MAX_ATTEMPTS,
    DEFAULT_PRIORITY,
    PREPARE_EPISODE_INDEX,
    TRANSCODE_EPISODE_INDEX,
    Job,
    JobTypePause,
)
from arc.models.mal import MalLink, MalWriteLog
from arc.models.media import (
    RENDITION_REMUX,
    RENDITION_TRANSCODE,
    MediaFile,
    OfflineCopy,
    Rendition,
)
from arc.models.offline import (
    OFFLINE_SEARCH_INDEX,
    OFFLINE_SEASON_INDEX,
    OfflineAnime,
    OfflineId,
    OfflineImport,
)
from arc.models.pins import ShowPin
from arc.models.recs import RecRun
from arc.models.settings import DEFAULT_SETTINGS, Setting
from arc.models.tracking import (
    IN_PROGRESS_INDEX,
    OPEN_REWATCH_INDEX,
    REWATCH_END_FINISHED,
    REWATCH_END_OFF,
    REWATCH_LOOKUP_INDEX,
    ListEntry,
    Rewatch,
    Walk,
    WatchProgress,
)
from arc.models.trips import ONE_ACTIVE_TRIP_INDEX, TRIP_EPISODE_INDEX, Trip, TripEpisode
from arc.models.user import SESSION_REF_LENGTH, Invite, PasswordReset, Session, User

__all__ = [
    "DEFAULT_MAX_ATTEMPTS",
    "DEFAULT_PRIORITY",
    "DEFAULT_SETTINGS",
    "EPISODE_FILE_INDEX",
    "DEVICE_REPORTS_INDEX",
    "HOLDINGS_USER_REPORTED_INDEX",
    "IN_PROGRESS_INDEX",
    "KIND_EPISODE_PREDICATE",
    "OFFLINE_SEARCH_INDEX",
    "OFFLINE_SEASON_INDEX",
    "ONE_ACTIVE_TRIP_INDEX",
    "OPEN_REWATCH_INDEX",
    "PACK_PICK_DISMISSED",
    "PACK_PICK_EPISODE_INDEX",
    "PACK_PICK_PICKED",
    "PACK_PICK_REASON",
    "PENDING_PACK_PICK_INDEX",
    "PICKABLE_STATES",
    "PREPARE_EPISODE_INDEX",
    "RENDITION_REMUX",
    "RENDITION_TRANSCODE",
    "REWATCH_END_FINISHED",
    "REWATCH_END_OFF",
    "REWATCH_LOOKUP_INDEX",
    "TRANSCODE_EPISODE_INDEX",
    "TRIP_EPISODE_INDEX",
    "WANTED_CLAIM_INDEX",
    "Anime",
    "Base",
    "DeviceHolding",
    "DeviceReport",
    "Episode",
    "EpisodeState",
    "Invite",
    "Job",
    "JobStatus",
    "JobTypePause",
    "ListEntry",
    "ListStatus",
    "MalLink",
    "MalWriteCause",
    "MalWriteLog",
    "MalWriteStatus",
    "MediaFile",
    "OfflineCopy",
    "OfflineCopyState",
    "OfflineAnime",
    "OfflineId",
    "OfflineImport",
    "PackPick",
    "PasswordReset",
    "RecRun",
    "Rendition",
    "ResetDelivery",
    "ReviewState",
    "Rewatch",
    "SESSION_REF_LENGTH",
    "Session",
    "SessionKind",
    "Setting",
    "ShowPin",
    "Torrent",
    "TorrentFile",
    "TorrentKind",
    "Trip",
    "TripEpisode",
    "TripEpisodeState",
    "TripState",
    "UpdatedBy",
    "User",
    "UserRole",
    "Walk",
    "Want",
    "WatchProgress",
]
