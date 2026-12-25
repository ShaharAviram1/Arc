"""wants kept_at, and seed keep_max_open = 5

M22 T6 (spec FR-A17, FR-D2; architecture.md §4 ``wants`` and §5.1a "M22 kept
episodes"): Keep offline on an aired episode the server lacks.

* ``wants.kept_at`` (TIMESTAMPTZ NULL) — when the user last pressed Keep
  offline on the episode while it was not ready. Null on every existing row,
  which is what "no keep" is; no backfill.
* ``settings.keep_max_open`` = 5 — how many keeps one user may have open at
  once (0 = no cap). Inserted with ``ON CONFLICT DO NOTHING`` so a value set by
  hand is kept (the pattern of ``e5a1c9d3f748``).

The downgrade removes both. A row that existed only because of a keep becomes
an ordinary want, and the next reconciliation of the older code shelves or
deletes it like any row nothing asks for.

Revision ID: 658851e3b349
Revises: 48d8ce63ddee
Create Date: 2026-12-25 08:59:01.410680

"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "658851e3b349"
down_revision: Union[str, Sequence[str], None] = "48d8ce63ddee"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

KEY = "keep_max_open"
#: JSON text of the default, stored as ``jsonb`` like every other row.
VALUE = "5"


def upgrade() -> None:
    op.add_column("wants", sa.Column("kept_at", sa.DateTime(timezone=True), nullable=True))
    op.execute(
        f"INSERT INTO settings (key, value) VALUES ('{KEY}', '{VALUE}'::jsonb) "
        "ON CONFLICT (key) DO NOTHING"
    )


def downgrade() -> None:
    op.execute(f"DELETE FROM settings WHERE key = '{KEY}'")
    op.drop_column("wants", "kept_at")
