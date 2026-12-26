"""device sessions: kind, device_id, label, created_at, last_seen_at, ref

M23 T1 (spec FR-N; architecture.md §4 ``sessions``): per-device sign-in for
the native app.

* ``kind`` ('browser' | 'device', default 'browser') — every existing row is a
  browser session, which is what the server default makes it.
* ``device_id`` (canonical v4 UUID text, device rows only) and ``label``
  (<= 64 characters). A CHECK ties ``device_id`` to ``kind = 'device'``.
* ``created_at`` and ``last_seen_at`` — existing rows get ``now()``: their
  real sign-in time was never recorded.
* ``ref`` — a random public handle, so the sessions list and the revoke routes
  never show or take the id (which is the token's hash). Existing rows are
  backfilled from ``gen_random_uuid()`` as 32 hex characters (122 random
  bits: a version-4 UUID fixes 6 of its 128), the same shape the application
  generates.
* A unique index on ``(user_id, device_id)``: one device session per device
  (NULLs are distinct, so browser rows never collide), and the index every
  "this user's sessions" lookup uses.

The downgrade deletes device sessions first. Left in place they would become
browser sessions to the older code, valid as a cookie for the rest of their
(longer) device lifetime; deleting them signs the apps out, which is what a
rollback past this revision has to mean.

Revision ID: 90bf3dfe37c8
Revises: 658851e3b349
Create Date: 2026-12-26 01:17:49.658958

"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "90bf3dfe37c8"
down_revision: Union[str, Sequence[str], None] = "658851e3b349"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.add_column(
        "sessions",
        sa.Column(
            "kind",
            sa.Enum("browser", "device", name="sessionkind", native_enum=False, length=32),
            server_default="browser",
            nullable=False,
        ),
    )
    op.add_column("sessions", sa.Column("device_id", sa.String(length=36), nullable=True))
    op.add_column("sessions", sa.Column("label", sa.String(length=64), nullable=True))
    op.add_column(
        "sessions",
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
    )
    op.add_column(
        "sessions",
        sa.Column(
            "last_seen_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
    )
    # Nullable first, backfilled, then NOT NULL: a NOT NULL column with no
    # default cannot be added to a table that has rows.
    op.add_column("sessions", sa.Column("ref", sa.String(length=32), nullable=True))
    op.execute("UPDATE sessions SET ref = replace(gen_random_uuid()::text, '-', '')")
    op.alter_column("sessions", "ref", existing_type=sa.String(length=32), nullable=False)
    op.create_unique_constraint(op.f("uq_sessions_ref"), "sessions", ["ref"])
    op.create_index(
        "uq_sessions_user_id_device_id", "sessions", ["user_id", "device_id"], unique=True
    )
    op.create_check_constraint(
        op.f("ck_sessions_device_id_iff_device"),
        "sessions",
        "(kind = 'device') = (device_id IS NOT NULL)",
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.execute("DELETE FROM sessions WHERE kind = 'device'")
    op.drop_constraint(op.f("ck_sessions_device_id_iff_device"), "sessions", type_="check")
    op.drop_index("uq_sessions_user_id_device_id", table_name="sessions")
    op.drop_constraint(op.f("uq_sessions_ref"), "sessions", type_="unique")
    op.drop_column("sessions", "ref")
    op.drop_column("sessions", "last_seen_at")
    op.drop_column("sessions", "created_at")
    op.drop_column("sessions", "label")
    op.drop_column("sessions", "device_id")
    op.drop_column("sessions", "kind")
