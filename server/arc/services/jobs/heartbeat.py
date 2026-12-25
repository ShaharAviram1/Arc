"""The worker's liveness file: written by the worker, read by everyone else.

A file under ``DATA_DIR`` whose modification time is the last moment the
worker's scheduler ran. ``python -m arc.worker --check`` is the container
healthcheck that reads it (architecture.md §8), and M14's ``GET
/api/jobs/summary`` reads the same file to tell an admin whether the queue has
anything running it (FR-D3).

It lives here rather than in :mod:`arc.worker` because of that second reader.
Importing ``arc.worker`` from the API would drag in APScheduler and every job
handler package — registering handlers in a process that never runs them — for
the sake of one ``stat``. ``arc.worker`` imports these names back and
re-exports them, so ``--check`` and its tests are unchanged.
"""

from __future__ import annotations

import json
import logging
import os
import time
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Final

from arc.config import Settings

log = logging.getLogger(__name__)

#: How often the worker's scheduler rewrites the file.
HEARTBEAT_SECONDS: Final[int] = 30

#: File under ``DATA_DIR`` whose modification time is the worker's liveness
#: signal. Written on start-up and re-written by every heartbeat tick.
HEARTBEAT_FILENAME: Final[str] = "worker.heartbeat"

#: How stale that file may be before the worker is called dead. Three beats:
#: one missed tick is a busy event loop, three is a process that has stopped
#: running its scheduler. Deliberately generous, because the cost of a false
#: negative is Docker killing a healthy worker mid-transcode.
HEARTBEAT_STALE_AFTER: Final[int] = HEARTBEAT_SECONDS * 3


def heartbeat_path(settings: Settings) -> Path:
    """Where the liveness file lives.

    Under ``DATA_DIR`` rather than ``/tmp`` because that is the one directory
    the deployment already guarantees is writable by the worker's user, and
    because ``docker compose exec`` runs the check inside the same container
    and therefore sees the same path.
    """
    return settings.data_dir / HEARTBEAT_FILENAME


def touch_heartbeat(settings: Settings) -> None:
    """Record that the worker is alive, now. Never raises.

    A failure here must not kill the worker: it would turn "the log directory
    is full" into "no episodes are transcoded". The healthcheck will notice
    soon enough, which is exactly its job.
    """
    path = heartbeat_path(settings)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(datetime.now(UTC).isoformat(), encoding="utf-8")
    except OSError as exc:  # pragma: no cover - depends on the filesystem
        log.warning(
            "could not write the heartbeat file", extra={"path": str(path), "error": str(exc)}
        )


def heartbeat_at(settings: Settings) -> datetime | None:
    """When the worker last beat, or ``None`` if it never has.

    The file's mtime rather than its contents: the contents are a convenience
    for whoever opens it by hand, and a half-written file (the worker died
    between ``open`` and ``write``) must not be able to make this raise.
    """
    try:
        stamp = heartbeat_path(settings).stat().st_mtime
    except OSError:
        return None
    return datetime.fromtimestamp(stamp, UTC)


def check_heartbeat(settings: Settings, *, now: float | None = None) -> bool:
    """Whether the heartbeat file is fresh enough to call the worker healthy.

    ``False`` for a missing file too: a worker that has not started has not
    written one, and "no evidence of life" is the same answer as "last seen an
    hour ago" as far as a container healthcheck is concerned.
    """
    path = heartbeat_path(settings)
    try:
        age = (time.time() if now is None else now) - path.stat().st_mtime
    except OSError:
        return False
    return age <= HEARTBEAT_STALE_AFTER


#: The worker's scheduler, as it stands (M22, FR-D6): each scheduler entry's
#: next run, rewritten on every heartbeat. APScheduler keeps its schedule in
#: the worker's memory only, and the admin Jobs tab's "next run" has nowhere
#: else to come from.
SCHEDULE_FILENAME: Final[str] = "worker.schedule.json"


def schedule_path(settings: Settings) -> Path:
    """Where the schedule file lives: beside the heartbeat."""
    return settings.data_dir / SCHEDULE_FILENAME


def write_schedule(settings: Settings, entries: Mapping[str, datetime | None]) -> None:
    """Record each scheduler entry's next run (``None`` for a paused entry). Never raises.

    Written to a sibling and renamed into place, so a reader never sees half
    a file.
    """
    path = schedule_path(settings)
    body = {
        name: (when.astimezone(UTC).isoformat() if when is not None else None)
        for name, when in sorted(entries.items())
    }
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        staging = path.with_name(f".{path.name}.tmp")
        staging.write_text(json.dumps(body), encoding="utf-8")
        os.replace(staging, path)
    except OSError as exc:  # pragma: no cover - depends on the filesystem
        log.warning(
            "could not write the schedule file", extra={"path": str(path), "error": str(exc)}
        )


def read_schedule(settings: Settings) -> dict[str, datetime]:
    """Each scheduler entry's next run, by entry id; empty when there is no file.

    A missing, unreadable or malformed file is an empty answer, never an
    error: the page shows "unknown" rather than failing.
    """
    try:
        raw = json.loads(schedule_path(settings).read_text(encoding="utf-8"))
    except OSError, ValueError:
        return {}
    if not isinstance(raw, dict):
        return {}
    found: dict[str, datetime] = {}
    for name, value in raw.items():
        if not isinstance(name, str) or not isinstance(value, str):
            continue
        try:
            when = datetime.fromisoformat(value)
        except ValueError:
            continue
        found[name] = when if when.tzinfo is not None else when.replace(tzinfo=UTC)
    return found


__all__ = [
    "HEARTBEAT_FILENAME",
    "HEARTBEAT_SECONDS",
    "HEARTBEAT_STALE_AFTER",
    "SCHEDULE_FILENAME",
    "check_heartbeat",
    "heartbeat_at",
    "heartbeat_path",
    "read_schedule",
    "schedule_path",
    "touch_heartbeat",
    "write_schedule",
]
