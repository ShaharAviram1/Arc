"""The job queue: ``jobs`` (architecture.md §2, §4).

Arc has no Redis. Background work is rows in this table, claimed by the
worker with ``SELECT … FOR UPDATE SKIP LOCKED``, which is what lets more than
one worker run without a lock server. The claim loop itself lives in
``arc.services.jobs``; this module only fixes the shape.

Claim order is ``(priority ASC, run_after ASC, id ASC)`` over rows that are
``pending`` and due, which is exactly the shape of ``ix_jobs_status_run_after
_priority``.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import ForeignKey, Index, Integer, String, Text, func, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from arc.db import Base
from arc.models._columns import TZDateTime, bigint_pk, created_at
from arc.models.enums import JobStatus, enum_column

#: Lower numbers run first. Transcodes for an episode a user is about to
#: reach are given a smaller number (FR-P3); housekeeping a larger one.
DEFAULT_PRIORITY = 100
DEFAULT_MAX_ATTEMPTS = 3

#: The index behind :func:`arc.services.media.names.latest_transcode_jobs`
#: (alias ``latest_prepare_jobs``).
#:
#: A prepare job's progress and failure tail live in ``payload`` rather than in
#: columns of their own (:mod:`arc.services.media.jobs` explains why), so the
#: show page's "which job is this episode's?" is a lookup on
#: ``payload->>'episode_id'`` — an expression, and one no ordinary index can
#: serve. Partial on the two job types that prepare a rendition — ``transcode``
#: and, since M20, ``remux`` — so the index covers a fraction of the queue and
#: stays small however many catalogue refreshes and ingest scans pass through
#: the table. (It replaced ``ix_jobs_transcode_episode``, partial on
#: ``transcode`` alone, in revision ``renditions_kind_prepare_index``.)
#:
#: Named as a constant because two other things spell it: the migration that
#: creates it, and the test that proves it survived one.
PREPARE_EPISODE_INDEX = "ix_jobs_prepare_episode"

#: The expression and the predicate, as SQL. Shared with the migration for the
#: same reason the name is — an index the models describe one way and the
#: database another is an index autogenerate will offer to drop every time.
PREPARE_EPISODE_EXPRESSION = "(payload ->> 'episode_id')"
PREPARE_EPISODE_PREDICATE = "type IN ('transcode', 'remux')"

#: The pre-M20 names, kept so older imports keep working; they now name the
#: widened index.
TRANSCODE_EPISODE_INDEX = PREPARE_EPISODE_INDEX
TRANSCODE_EPISODE_EXPRESSION = PREPARE_EPISODE_EXPRESSION
TRANSCODE_EPISODE_PREDICATE = PREPARE_EPISODE_PREDICATE

#: The index behind the admin Jobs tab's "last run" per type (M22, FR-D6):
#: the newest finished row of one type is one index probe. Partial on the two
#: statuses that count as a run, so it stays a fraction of the table.
LAST_RUN_INDEX = "ix_jobs_type_last_run"
LAST_RUN_PREDICATE = "status IN ('done', 'failed')"

#: Who asked for a stop; indexed so deleting a user (``SET NULL``) does not
#: scan the queue.
STOP_REQUESTED_BY_INDEX = "ix_jobs_stop_requested_by"


class Job(Base):
    """One unit of background work."""

    __tablename__ = "jobs"
    __table_args__ = (
        Index("ix_jobs_status_run_after_priority", "status", "run_after", "priority"),
        Index(
            PREPARE_EPISODE_INDEX,
            text(PREPARE_EPISODE_EXPRESSION),
            postgresql_where=text(PREPARE_EPISODE_PREDICATE),
        ),
        Index(
            LAST_RUN_INDEX,
            "type",
            text("finished_at DESC NULLS LAST"),
            text("id DESC"),
            postgresql_where=text(LAST_RUN_PREDICATE),
        ),
        Index(STOP_REQUESTED_BY_INDEX, "stop_requested_by"),
    )

    id: Mapped[int] = bigint_pk()
    #: Registry key, e.g. ``search_release``. Handlers are idempotent.
    type: Mapped[str] = mapped_column(String(64), nullable=False)
    #: Arguments. Must be small and serialisable — ids, not objects.
    payload: Mapped[dict[str, Any]] = mapped_column(
        JSONB, nullable=False, default=dict, server_default="{}"
    )
    status: Mapped[JobStatus] = mapped_column(
        enum_column(JobStatus),
        nullable=False,
        default=JobStatus.PENDING,
        server_default=JobStatus.PENDING.value,
    )
    priority: Mapped[int] = mapped_column(
        Integer, nullable=False, default=DEFAULT_PRIORITY, server_default=str(DEFAULT_PRIORITY)
    )
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    max_attempts: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=DEFAULT_MAX_ATTEMPTS,
        server_default=str(DEFAULT_MAX_ATTEMPTS),
    )
    #: Not claimable before this. Retry backoff pushes it forward.
    run_after: Mapped[datetime] = mapped_column(
        TZDateTime, nullable=False, server_default=func.now()
    )
    #: Identity of the worker holding the row; null when free.
    locked_by: Mapped[str | None] = mapped_column(String(64))
    locked_at: Mapped[datetime | None] = mapped_column(TZDateTime)
    #: Tail of the last failure, shown in the admin queue view (FR-D3).
    last_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = created_at()
    started_at: Mapped[datetime | None] = mapped_column(TZDateTime)
    finished_at: Mapped[datetime | None] = mapped_column(TZDateTime)
    #: When an admin asked for this running job to be stopped (M22, FR-D6).
    #: The worker polls for it (``loop._watch_stops``); a claim clears it, so a
    #: stop never carries over into a later run of the same row.
    stop_requested_at: Mapped[datetime | None] = mapped_column(TZDateTime)
    #: Who asked. ``SET NULL`` so deleting an account never deletes history.
    stop_requested_by: Mapped[int | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL")
    )
    #: The run's last log lines (at most 50, at most 4 KB), written when it
    #: finishes (``arc.services.jobs.logtail``). Shown in the admin job detail.
    log_tail: Mapped[str | None] = mapped_column(Text)


class JobTypePause(Base):
    """A paused job type (M22, FR-D6): no new job of it is claimed.

    One row per paused type; unpausing deletes it. Read inside the claim
    statement itself (``runner.claim_statement``), so a pause is never stale
    and costs no extra round trip. A job of the type that is already running
    is not touched.
    """

    __tablename__ = "job_type_pauses"

    type: Mapped[str] = mapped_column(String(64), primary_key=True)
    paused_at: Mapped[datetime] = mapped_column(
        TZDateTime, nullable=False, server_default=func.now()
    )
    paused_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
