"""Enumerations shared by the models.

All of these are stored as ``VARCHAR(32)`` rather than native Postgres enum
types: adding a value to a native enum needs its own DDL and cannot be done
inside a transaction on older servers, which makes migrations awkward for no
real gain at this scale. ``sa.Enum(..., native_enum=False)`` gives the same
Python-side round-tripping (a query returns the enum member, not a bare
string) with a plain varchar column underneath and no check constraint.
"""

from __future__ import annotations

from enum import StrEnum

from sqlalchemy import Enum as SAEnum

ENUM_LENGTH = 32


class UserRole(StrEnum):
    """spec §2 — two roles, nothing in between."""

    ADMIN = "admin"
    USER = "user"


class ResetDelivery(StrEnum):
    """How a password reset link reaches its user (M22, spec FR-E2, FR-E3)."""

    #: Sent by the ``password_reset_email`` job, which mints the token.
    EMAIL = "email"
    #: Shown once to the admin who made it, to pass on by hand.
    LINK = "link"


class SessionKind(StrEnum):
    """What a ``sessions`` row signs in (M23, spec FR-N; architecture.md §4).

    ``browser`` rows come from the web sign-in and travel in the
    ``arc_session`` cookie. ``device`` rows come from ``POST /api/auth/token``
    (the native app) and travel as ``Authorization: Bearer`` or, for AVPlayer,
    as that same cookie. Only a ``device`` token is accepted as a bearer.
    """

    BROWSER = "browser"
    DEVICE = "device"


class EpisodeState(StrEnum):
    """spec §6 — the episode lifecycle.

    ``not_wanted → wanted → searching → downloading → downloaded →
    matching → (review) → matched → preparing → ready``; retention returns a
    ready episode to ``not_wanted``; the retry window ends in ``unavailable``;
    a transcode error lands in ``failed``.
    """

    NOT_WANTED = "not_wanted"
    WANTED = "wanted"
    SEARCHING = "searching"
    DOWNLOADING = "downloading"
    DOWNLOADED = "downloaded"
    MATCHING = "matching"
    MATCHED = "matched"
    PREPARING = "preparing"
    READY = "ready"
    FAILED = "failed"
    UNAVAILABLE = "unavailable"


class TorrentKind(StrEnum):
    """What a ``torrents`` row holds (spec §4.2 FR-A4, FR-A11).

    ``single`` is everything Arc did before 2026-09-18: one release, one
    episode, the whole payload wanted. ``batch`` is FR-A4's exception for a
    **finished** show with no acceptable single — a release covering several
    episodes, of which only the identified files are ever downloaded, with one
    ``torrent_files`` row per file recording which episode it holds.

    The two are kept apart by ``episode_id``: a batch belongs to no single
    episode and its column is null, which is what makes every query written
    before FR-A11 — retention's hashes, the cancel path, ``poll_qbit``'s join —
    ignore a shared torrent by default rather than delete it with its files.
    """

    SINGLE = "single"
    BATCH = "batch"


class OfflineCopyState(StrEnum):
    """Lifecycle of a small offline copy (spec FR-P6, architecture.md §5.3b).

    ``queued`` is a request with an ``offline_encode`` job behind it,
    ``preparing`` an encode under way (the source is in use and retention
    leaves it alone), ``ready`` a validated file at ``offline/<id>.mp4``, and
    ``failed`` an encode that did not produce one — asked for again, it goes
    back to ``queued``.
    """

    QUEUED = "queued"
    PREPARING = "preparing"
    READY = "ready"
    FAILED = "failed"


class TripState(StrEnum):
    """Lifecycle of a trip (spec FR-A12, architecture.md §5.4e).

    ``active`` is the one a user may have at a time (a partial unique index
    says so); ``finished`` is a trip with nothing left pending, ``cancelled``
    one the user called off, and ``expired`` one whose deadline passed (M19
    T4 writes those two).
    """

    ACTIVE = "active"
    FINISHED = "finished"
    CANCELLED = "cancelled"
    EXPIRED = "expired"


class TripEpisodeState(StrEnum):
    """Where one episode of a trip stands (spec FR-A12).

    ``pending`` until the device confirms it holds the copy (``delivered``),
    the copy goes unclaimed for ``trip_copy_days`` (``expired``) or the trip
    is called off (``cancelled``). "Available" is not a state: it is
    ``pending`` with a ready copy.
    """

    PENDING = "pending"
    DELIVERED = "delivered"
    EXPIRED = "expired"
    CANCELLED = "cancelled"


class ListStatus(StrEnum):
    """spec §4.6 FR-W2 — the five list states, MAL's vocabulary."""

    WATCHING = "watching"
    PLANNED = "planned"
    ON_HOLD = "on_hold"
    DROPPED = "dropped"
    COMPLETED = "completed"


class ReviewState(StrEnum):
    """Match-review state of a media file (spec §4.3 FR-L4, FR-L6).

    ``auto`` is a file the matcher linked on its own (confidence over the
    threshold); it never enters the queue. ``pending`` is the queue itself.
    """

    AUTO = "auto"
    PENDING = "pending"
    CONFIRMED = "confirmed"
    IGNORED = "ignored"


class JobStatus(StrEnum):
    """Lifecycle of a row in ``jobs`` (architecture.md §4)."""

    PENDING = "pending"
    RUNNING = "running"
    DONE = "done"
    FAILED = "failed"
    CANCELLED = "cancelled"


class MalWriteCause(StrEnum):
    """Why a row is in ``mal_write_log`` (spec §4.7 FR-M4, FR-M7).

    The first three are the only causes a *write* can carry: every byte Arc
    sends to MyAnimeList is traceable to a watch completion, an explicit list
    edit, or an explicit revert. That is the non-negotiable, and
    :func:`arc.services.mal.writelog.assert_write_cause` is where it is
    enforced rather than merely documented.

    :attr:`CONFLICT` is the exception that proves it: it is the one cause that
    never accompanies a write. It records a local change that MyAnimeList
    overrode during an import (FR-M3) — the change Arc *discarded* — and is
    only ever paired with :attr:`MalWriteStatus.SKIPPED`, so the log tells the
    whole story of an entry rather than only the half Arc managed to send.
    """

    WATCH = "watch"
    MANUAL = "manual"
    REVERT = "revert"
    CONFLICT = "conflict"


class MalWriteStatus(StrEnum):
    """Outcome of a MAL write attempt (spec §4.7 FR-M6).

    ``pending`` is written before the request goes out, so a crash mid-write
    leaves evidence rather than silence; it becomes ``ok`` or ``failed`` when
    the answer comes back. ``skipped`` means nothing was sent at all — the
    conflict rows above, and a delete that was overtaken by the show being
    re-added before the job ran.
    """

    PENDING = "pending"
    OK = "ok"
    FAILED = "failed"
    SKIPPED = "skipped"


class UpdatedBy(StrEnum):
    """Which side last changed a list entry (architecture.md §5.5)."""

    ARC = "arc"
    MAL = "mal"


def enum_column(enum_cls: type[StrEnum]) -> SAEnum:
    """A varchar column that round-trips ``enum_cls`` members.

    ``values_callable`` matters: by default SQLAlchemy stores the enum
    *member name* (``NOT_WANTED``), and we want the value (``not_wanted``)
    so the column reads the same as the spec and the API.
    """
    return SAEnum(
        enum_cls,
        native_enum=False,
        length=ENUM_LENGTH,
        validate_strings=True,
        values_callable=lambda members: [m.value for m in members],
    )
