"""job control

M22 T4 (spec FR-D6, architecture §2 "Job control"): three nullable columns on
``jobs`` and one new table, all in one revision.

* ``jobs.stop_requested_at`` / ``stop_requested_by`` — an admin's request to
  stop a running job; the worker polls for it and interrupts the job.
  ``stop_requested_by`` is ``SET NULL`` so deleting an account keeps history.
* ``jobs.log_tail`` — the run's last 50 log lines (≤ 4 KB), written when it
  finishes.
* ``job_type_pauses`` — one row per paused job type; the claim statement skips
  those types. Empty on creation: nothing is paused by the upgrade.
* ``ix_jobs_type_last_run`` — ``(type, finished_at DESC NULLS LAST, id DESC)``
  partial on ``done``/``failed``: the Jobs tab's last run per type is one
  probe. ``ix_jobs_stop_requested_by`` — so deleting a user does not scan.

Every existing row starts with nulls, which means "no stop asked, no log kept",
exactly what a job that ran before M22 is. The downgrade drops them again; a
stop request or a pause in flight at that moment is simply forgotten.

Revision ID: 0996697f79a9
Revises: 1e9bbaa45bb6
Create Date: 2026-12-25 04:05:42.801587

"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0996697f79a9"
down_revision: Union[str, Sequence[str], None] = "1e9bbaa45bb6"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table(
        "job_type_pauses",
        sa.Column("type", sa.String(length=64), nullable=False),
        sa.Column(
            "paused_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("paused_by", sa.BigInteger(), nullable=True),
        sa.ForeignKeyConstraint(
            ["paused_by"],
            ["users.id"],
            name=op.f("fk_job_type_pauses_paused_by_users"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("type", name=op.f("pk_job_type_pauses")),
    )
    op.add_column("jobs", sa.Column("stop_requested_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("jobs", sa.Column("stop_requested_by", sa.BigInteger(), nullable=True))
    op.add_column("jobs", sa.Column("log_tail", sa.Text(), nullable=True))
    op.create_foreign_key(
        op.f("fk_jobs_stop_requested_by_users"),
        "jobs",
        "users",
        ["stop_requested_by"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index(op.f("ix_jobs_stop_requested_by"), "jobs", ["stop_requested_by"])
    op.create_index(
        "ix_jobs_type_last_run",
        "jobs",
        ["type", sa.text("finished_at DESC NULLS LAST"), sa.text("id DESC")],
        postgresql_where=sa.text("status IN ('done', 'failed')"),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_index("ix_jobs_type_last_run", table_name="jobs")
    op.drop_index(op.f("ix_jobs_stop_requested_by"), table_name="jobs")
    op.drop_constraint(op.f("fk_jobs_stop_requested_by_users"), "jobs", type_="foreignkey")
    op.drop_column("jobs", "log_tail")
    op.drop_column("jobs", "stop_requested_by")
    op.drop_column("jobs", "stop_requested_at")
    op.drop_table("job_type_pauses")
