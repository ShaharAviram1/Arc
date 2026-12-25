"""What an admin may do to each job type (M22, spec FR-D6).

One :class:`JobPolicy` per registered job type: its label and group for the
admin Jobs tab, whether a running job of it may be **interrupted**, whether the
type may be **paused** (and what pausing it costs), whether it is a
**recurring** sweep the worker's scheduler queues, and whether an admin may
**queue it by hand**.

This module imports only the ``names`` modules, never a handler package. That
is the whole reason it exists separately from the registry: handlers register
in the worker process only (:mod:`arc.services.jobs.registry`), and the API
cannot import them — so the table both processes must agree on lives here, and
``tests/test_job_control.py`` holds every registered type to having an entry.

**Interrupt or never** (architecture §2 "Job control"). A type is ``never``
interrupted when stopping it part-way could leave the world half-changed in a
way a rollback cannot undo: a MyAnimeList write (the write and its log row are
two acts), a release search (it adds the torrent to qBittorrent before it
commits), the qBittorrent changes and ``poll_qbit`` (they act outside Arc —
the poll deletes, rechecks, stops and starts torrents before it commits), the
deletes (files go before rows), and — found while checking the rollback-only types for this
milestone — ``mal_import``, whose token refresh is committed only with the
handler: interrupting it after MyAnimeList has rotated the refresh token would
roll the new token back and force the user to link again. The account emails
(M22 T5) are ``interrupt``: each commits its freshly minted token before it
sends and mints again on every retry, so a stop at any point leaves at most
one usable link and no half-written row. A stuck ``never``
job is ended only by **release**: Stop on one is refused but recorded, and
once it has gone unanswered for 60 s the job may be released (its
``release_warning`` is shown in the dialog).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final, Literal

from arc.models import DEFAULT_PRIORITY
from arc.services.acquisition import names as acquisition
from arc.services.catalog import names as catalog
from arc.services.catalog.offline import names as offline_catalog
from arc.services.email import names as email
from arc.services.library import names as library
from arc.services.mal import names as mal
from arc.services.media import names as media
from arc.services.retention import names as retention
from arc.services.tmdb import names as tmdb
from arc.services.trips import names as trips

type StopMode = Literal["interrupt", "never"]

INTERRUPT: Final[StopMode] = "interrupt"
NEVER: Final[StopMode] = "never"

#: The two job types that belong to the queue itself (``builtin.py``). Spelled
#: here rather than imported, because importing ``builtin`` registers handlers.
NOOP: Final[str] = "noop"
FAIL_ONCE: Final[str] = "fail_once"

#: Groups, in the order the admin tab lists them.
GROUP_ACQUISITION = "Acquisition"
GROUP_MEDIA = "Media"
GROUP_LIBRARY = "Library"
GROUP_CATALOGUE = "Catalogue"
GROUP_MAL = "MyAnimeList"
GROUP_RETENTION = "Retention"
GROUP_TRIPS = "Trips"
GROUP_ACCOUNTS = "Accounts"
GROUP_QUEUE = "Queue"


@dataclass(frozen=True, slots=True)
class Recurring:
    """A sweep the worker's scheduler queues on a timer (``arc/worker.py``).

    ``priority`` is the one the scheduler queues it with, and the worker reads
    it from here, so a sweep run by hand and a scheduled one are the same row.
    ``schedule`` is for a person: the exact next run comes from the worker's
    ``worker.schedule.json`` (:mod:`arc.services.jobs.heartbeat`).
    """

    priority: int
    schedule: str


#: The release dialog's warning for every type (FR-D6 item 4): a worker that is
#: in fact alive may still be running the old run.
DUPLICATE_RUN_WARNING: Final = (
    "If the worker is in fact still running it, the job may run twice "
    "(its handler is safe to run again)."
)


@dataclass(frozen=True, slots=True)
class JobPolicy:
    """What the admin Jobs tab may do to one job type."""

    type: str
    label: str
    group: str
    #: Whether a running job of this type may be interrupted by Stop.
    stop: StopMode
    #: For ``never``: the sentence Stop is refused with (a 409).
    stop_reason: str | None
    #: For ``interrupt``: what a stop leaves behind, for the confirmation.
    stop_cleanup: str | None
    #: Whether new jobs of this type may be held back by a pause.
    pausable: bool
    #: Shown before pausing (pausable types) — what stops happening.
    pause_warning: str | None
    #: For a type that may not be paused: why (the 409's sentence).
    pause_refusal: str | None
    recurring: Recurring | None
    #: Whether ``POST /api/jobs`` accepts this type (decision 14).
    manual_enqueue: bool
    #: Shown in the release dialog for every type: the duplicate-run risk, and
    #: for ``never`` first that the old run may still be mid-step outside Arc.
    release_warning: str = DUPLICATE_RUN_WARNING


# --- The sentences ------------------------------------------------------------

ROLLBACK_CLEANUP = "Whatever it had not committed is rolled back; Retry runs it again from scratch."
PREPARE_CLEANUP = (
    "ffmpeg is killed and the episode is marked failed with “Stopped by an admin” "
    "(or stays ready if a valid rendition is already on disk); Retry prepares it again."
)
COPY_CLEANUP = (
    "ffmpeg is killed and the small copy is marked failed, so the device offers "
    "Try again (a trip's copy follows its redo path)."
)
LIVE_CLEANUP = (
    "ffmpeg is killed, the live stream is refused and its directory removed; "
    "the episode keeps downloading but cannot be watched while it downloads "
    "until someone presses play again."
)

EMAIL_CLEANUP = (
    "The send is abandoned. A message already handed to the mail server may still "
    "arrive, and its link stays valid until the job runs again; Retry sends a fresh "
    "link, which makes that earlier one stop working."
)

MAL_WRITE_REASON = (
    "A MyAnimeList write is never interrupted: stopping it between the write and "
    "its log row would leave a change on MyAnimeList that Arc has no record of."
)
MAL_IMPORT_REASON = (
    "A MyAnimeList import is never interrupted: a token refresh it made is only "
    "saved when it finishes, and losing it would force the user to link again."
)
SEARCH_REASON = (
    "A release search is never interrupted: it adds the torrent to qBittorrent "
    "before it records it, so stopping it could leave a download nobody tracks."
)
QBIT_REASON = "A qBittorrent change is never interrupted: it acts outside Arc and takes seconds."
POLL_REASON = (
    "A qBittorrent poll is never interrupted: it deletes, rechecks, stops and "
    "starts torrents in qBittorrent before it records what it did, so stopping "
    "it could leave qBittorrent and Arc disagreeing."
)

#: The release dialog's warning for a ``never`` type (FR-D6 item 4).
NEVER_RELEASE_WARNING = (
    "The old run may still complete its step outside Arc; Cancel is the safe choice. "
    + DUPLICATE_RUN_WARNING
)
DELETE_REASON = (
    "A deletion is never interrupted: it removes files before it updates the "
    "rows, so stopping it could leave rows pointing at files that are gone."
)

NARROWING_REFUSAL = (
    "This type cannot be paused: it stops or narrows what qBittorrent fetches "
    "or seeds, and holding it back would let Arc keep downloading what nobody "
    "wants."
)

NOTHING_PLAYABLE = "nothing new becomes playable"


def _interrupt(
    type: str,
    label: str,
    group: str,
    *,
    warning: str | None,
    cleanup: str = ROLLBACK_CLEANUP,
    recurring: Recurring | None = None,
    manual: bool | None = None,
) -> JobPolicy:
    return JobPolicy(
        type=type,
        label=label,
        group=group,
        stop=INTERRUPT,
        stop_reason=None,
        stop_cleanup=cleanup,
        pausable=True,
        pause_warning=warning,
        pause_refusal=None,
        recurring=recurring,
        manual_enqueue=recurring is not None if manual is None else manual,
    )


def _never(
    type: str,
    label: str,
    group: str,
    *,
    reason: str,
    warning: str | None = None,
    pausable: bool = True,
    recurring: Recurring | None = None,
) -> JobPolicy:
    return JobPolicy(
        type=type,
        label=label,
        group=group,
        stop=NEVER,
        stop_reason=reason,
        stop_cleanup=None,
        pausable=pausable,
        pause_warning=warning if pausable else None,
        pause_refusal=None if pausable else NARROWING_REFUSAL,
        recurring=recurring,
        manual_enqueue=recurring is not None,
        release_warning=NEVER_RELEASE_WARNING,
    )


_POLICIES: tuple[JobPolicy, ...] = (
    # --- Acquisition ---------------------------------------------------------
    _interrupt(
        acquisition.COMPUTE_WANTS,
        "Recompute wants",
        GROUP_ACQUISITION,
        warning=("downloads nobody wants any more keep downloading, and nothing new is asked for"),
        recurring=Recurring(acquisition.COMPUTE_WANTS_PRIORITY, "every 15 minutes"),
    ),
    _never(
        acquisition.SEARCH_RELEASE,
        "Search for a release",
        GROUP_ACQUISITION,
        reason=SEARCH_REASON,
        warning=(
            "no release is searched for; wanted episodes wait, and so does pressing "
            "play on an episode not yet downloaded"
        ),
    ),
    _never(
        acquisition.POLL_QBIT,
        "Poll qBittorrent",
        GROUP_ACQUISITION,
        reason=POLL_REASON,
        warning=(
            "finished downloads are not picked up, stalled torrents are not given up, "
            "and finished torrents may keep seeding"
        ),
        recurring=Recurring(acquisition.POLL_QBIT_PRIORITY, "every minute"),
    ),
    _never(
        acquisition.QBIT_CANCEL,
        "Cancel a download",
        GROUP_ACQUISITION,
        reason=QBIT_REASON,
        pausable=False,
    ),
    _never(
        acquisition.QBIT_RESELECT,
        "Reselect a pack's files",
        GROUP_ACQUISITION,
        reason=QBIT_REASON,
        pausable=False,
    ),
    _never(
        acquisition.QBIT_FORGET_PACK,
        "Forget a pack",
        GROUP_ACQUISITION,
        reason=QBIT_REASON,
        pausable=False,
    ),
    _never(
        acquisition.QBIT_TOP,
        "Move a download to the front",
        GROUP_ACQUISITION,
        reason=QBIT_REASON,
        warning="a demanded episode is not moved to the front of the download queue",
    ),
    _never(
        acquisition.QBIT_SEQUENTIAL,
        "Download in order",
        GROUP_ACQUISITION,
        reason=QBIT_REASON,
        warning="a download that could be watched as it arrives is not fetched in order",
    ),
    _never(
        acquisition.QBIT_POLICY,
        "Apply the seeding policy",
        GROUP_ACQUISITION,
        reason=QBIT_REASON,
        pausable=False,
        recurring=Recurring(acquisition.QBIT_POLICY_PRIORITY, "daily, and at start-up"),
    ),
    # --- Media ---------------------------------------------------------------
    _interrupt(
        media.REMUX,
        "Prepare (remux)",
        GROUP_MEDIA,
        warning=NOTHING_PLAYABLE,
        cleanup=PREPARE_CLEANUP,
    ),
    _interrupt(
        media.TRANSCODE,
        "Prepare (burn-in encode)",
        GROUP_MEDIA,
        warning=NOTHING_PLAYABLE,
        cleanup=PREPARE_CLEANUP,
    ),
    _interrupt(
        media.REMUX_LIVE,
        "Live remux while downloading",
        GROUP_MEDIA,
        warning=NOTHING_PLAYABLE,
        cleanup=LIVE_CLEANUP,
    ),
    _interrupt(
        media.OFFLINE_ENCODE,
        "Small offline copy",
        GROUP_MEDIA,
        warning="no small copy is made, so device downloads and trips wait",
        cleanup=COPY_CLEANUP,
    ),
    # --- Library -------------------------------------------------------------
    _interrupt(
        library.LIBRARY_SCAN,
        "Scan the library",
        GROUP_LIBRARY,
        warning="files dropped in by hand are not picked up",
        recurring=Recurring(
            library.LIBRARY_SCAN_PRIORITY, "every LIBRARY_SCAN_INTERVAL_SECONDS (default 2 min)"
        ),
    ),
    _interrupt(
        library.MATCH_FILE,
        "Match a file",
        GROUP_LIBRARY,
        warning="new files are not matched to their episodes",
    ),
    _interrupt(
        library.LLM_SUGGEST_MATCH,
        "Suggest a match",
        GROUP_LIBRARY,
        warning="files waiting for review get no suggestion",
    ),
    # --- Catalogue -----------------------------------------------------------
    _interrupt(
        catalog.REFRESH,
        "Refresh a show",
        GROUP_CATALOGUE,
        warning="show details and air times are not refreshed",
    ),
    _interrupt(
        catalog.REFRESH_ALL,
        "Refresh every followed show",
        GROUP_CATALOGUE,
        warning="show details and air times are not refreshed",
        recurring=Recurring(DEFAULT_PRIORITY, "daily at 04:00 UTC"),
    ),
    _interrupt(
        catalog.PRE_AIR,
        "Refresh shows about to air",
        GROUP_CATALOGUE,
        warning="episodes about to air are not refreshed",
        recurring=Recurring(DEFAULT_PRIORITY, "hourly"),
    ),
    _interrupt(
        catalog.RECONCILE,
        "Attach AniList ids",
        GROUP_CATALOGUE,
        warning="shows that came from MyAnimeList keep no AniList id",
        recurring=Recurring(catalog.CATALOG_PRIORITY, "hourly"),
    ),
    _interrupt(
        catalog.SEASON_SWEEP,
        "Pre-cache the season",
        GROUP_CATALOGUE,
        warning="the schedule is not pre-cached for an outage",
        recurring=Recurring(catalog.CATALOG_PRIORITY, "daily at 03:30 UTC"),
    ),
    _interrupt(
        offline_catalog.IMPORT_OFFLINE,
        "Import the offline catalogue",
        GROUP_CATALOGUE,
        warning="the offline catalogue is not refreshed",
        recurring=Recurring(offline_catalog.OFFLINE_PRIORITY, "Mondays at 03:30 UTC"),
    ),
    _interrupt(
        tmdb.TMDB_ENRICH,
        "Enrich a show from TMDB",
        GROUP_CATALOGUE,
        warning="artwork and credits are not filled in",
    ),
    _interrupt(
        tmdb.TMDB_ENRICH_ALL,
        "Enrich followed shows from TMDB",
        GROUP_CATALOGUE,
        warning="artwork and credits are not filled in",
        recurring=Recurring(tmdb.TMDB_PRIORITY, "daily at 04:10 UTC"),
    ),
    # --- MyAnimeList ---------------------------------------------------------
    _never(
        mal.PUSH,
        "Write to MyAnimeList",
        GROUP_MAL,
        reason=MAL_WRITE_REASON,
        warning="MyAnimeList writes wait",
    ),
    _never(
        mal.PUSH_ALL,
        "Write everything owed to MyAnimeList",
        GROUP_MAL,
        reason=MAL_WRITE_REASON,
        warning="MyAnimeList writes wait",
    ),
    _never(
        mal.IMPORT,
        "Import a MyAnimeList list",
        GROUP_MAL,
        reason=MAL_IMPORT_REASON,
        warning="list changes made on MyAnimeList are not imported",
    ),
    _interrupt(
        mal.IMPORT_ALL,
        "Import every linked list",
        GROUP_MAL,
        warning="list changes made on MyAnimeList are not imported",
        recurring=Recurring(mal.IMPORT_PRIORITY, "every MAL_IMPORT_INTERVAL_HOURS (default 6 h)"),
    ),
    # --- Retention -----------------------------------------------------------
    _never(
        retention.RETENTION_SWEEP,
        "Retention sweep",
        GROUP_RETENTION,
        reason=DELETE_REASON,
        warning="nothing is deleted; the disk fills and the storage hold may stop acquisition",
        recurring=Recurring(retention.RETENTION_PRIORITY, "hourly"),
    ),
    _never(
        retention.DELETE_EPISODE_FILES,
        "Delete an episode's files",
        GROUP_RETENTION,
        reason=DELETE_REASON,
        warning="episodes released for deletion keep their files",
    ),
    # --- Trips ---------------------------------------------------------------
    _interrupt(
        trips.TRIP_SWEEP,
        "Trip sweep",
        GROUP_TRIPS,
        warning="trips are not expired, ended or settled",
        recurring=Recurring(trips.TRIP_SWEEP_PRIORITY, "hourly"),
    ),
    _never(
        trips.TRIP_RELEASE,
        "Release a trip's files",
        GROUP_TRIPS,
        reason=DELETE_REASON,
        warning="a released trip keeps its files",
    ),
    _never(
        trips.OFFLINE_SETTLE,
        "Settle a delivered copy",
        GROUP_TRIPS,
        reason=DELETE_REASON,
        warning="delivered copies are not cleaned up",
    ),
    # --- Accounts (M22 T5) ---------------------------------------------------
    _interrupt(
        email.PASSWORD_RESET_EMAIL,
        "Email a password reset link",
        GROUP_ACCOUNTS,
        warning=(
            "reset links are not emailed, so people who asked wait (an admin can still copy a link)"
        ),
        cleanup=EMAIL_CLEANUP,
    ),
    _interrupt(
        email.INVITE_EMAIL,
        "Email an invite",
        GROUP_ACCOUNTS,
        warning="invites are not emailed (invite links shown to an admin still work)",
        cleanup=EMAIL_CLEANUP,
    ),
    _interrupt(
        email.PASSWORD_CHANGED_EMAIL,
        "Email a password-changed notice",
        GROUP_ACCOUNTS,
        warning="nobody is told by email that their password was changed",
        cleanup=EMAIL_CLEANUP,
    ),
    _interrupt(
        email.EMAIL_TEST,
        "Email a test message",
        GROUP_ACCOUNTS,
        warning="the test message is not sent",
        cleanup=EMAIL_CLEANUP,
    ),
    # --- The queue's own -----------------------------------------------------
    _interrupt(NOOP, "No-op (test)", GROUP_QUEUE, warning=None, manual=True),
    _interrupt(FAIL_ONCE, "Fail once (test)", GROUP_QUEUE, warning=None, manual=True),
)

#: Every policy by type. A dict rather than a lookup function so tests may
#: ``monkeypatch.setitem`` a policy for a type they register themselves.
POLICIES: dict[str, JobPolicy] = {policy.type: policy for policy in _POLICIES}

#: The sentence an admin reads for a type with no policy at all (a handler
#: registered without one — the test in ``tests/test_job_control.py`` stops
#: that reaching main). Unknown means **never**: the safe default.
UNKNOWN_REASON = (
    "This job type has no control policy, so Arc does not know whether it is safe to interrupt."
)


def policy_for(job_type: str) -> JobPolicy:
    """The policy for ``job_type``; an unknown type is never stopped or queued by hand."""
    found = POLICIES.get(job_type)
    if found is not None:
        return found
    return JobPolicy(
        type=job_type,
        label=job_type,
        group=GROUP_QUEUE,
        stop=NEVER,
        stop_reason=UNKNOWN_REASON,
        stop_cleanup=None,
        pausable=False,
        pause_warning=None,
        pause_refusal=UNKNOWN_REASON,
        recurring=None,
        manual_enqueue=False,
        release_warning=NEVER_RELEASE_WARNING,
    )


def interruptible(job_type: str) -> bool:
    """Whether a running job of ``job_type`` may be stopped."""
    return policy_for(job_type).stop == INTERRUPT


def recurring_priority(job_type: str) -> int:
    """The priority the scheduler queues a recurring sweep with.

    Raises ``KeyError`` for a type that is not recurring: the worker calls this
    once per scheduler entry at start-up, and a sweep with no policy is a bug
    that must not reach production quietly.
    """
    recurring = POLICIES[job_type].recurring
    if recurring is None:
        raise KeyError(f"{job_type!r} is not a recurring job type")
    return recurring.priority


def recurring_types() -> frozenset[str]:
    """Every type the worker's scheduler queues."""
    return frozenset(policy.type for policy in _POLICIES if policy.recurring is not None)


__all__ = [
    "DUPLICATE_RUN_WARNING",
    "FAIL_ONCE",
    "INTERRUPT",
    "NEVER",
    "NEVER_RELEASE_WARNING",
    "NOOP",
    "POLICIES",
    "JobPolicy",
    "Recurring",
    "StopMode",
    "interruptible",
    "policy_for",
    "recurring_priority",
    "recurring_types",
]
