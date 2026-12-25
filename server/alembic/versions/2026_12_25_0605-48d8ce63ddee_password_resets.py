"""password resets

M22 T5 (spec FR-E1–FR-E3, architecture.md §4 and §7): one new table and one
nullable column, in one revision.

* ``password_resets`` — one row per reset link. ``token_hash`` is the only
  trace of the token and is **nullable**: an emailed reset's token is minted
  by the ``password_reset_email`` job just before it sends, so the raw token
  is never stored anywhere, the job queue included. Unique, so a hash names
  one row. ``user_id`` cascades (a deleted account's links go with it);
  ``created_by`` is ``SET NULL`` (null also means self-service). Both
  indexed: ``user_id`` for "expire this user's other links", ``created_by``
  so deleting an account does not scan.
  ``revoked_at`` marks a link made dead by something else (a newer link, a
  password change, a deactivation), kept apart from ``expires_at`` so an
  unsent emailed link can be re-minted with a full lifetime on retry while a
  superseded one never is.
* ``invites.sent_at`` — when the ``invite_email`` job sent an invite, and
  ``invites.emailed`` — whether the admin asked for it to be emailed (with
  ``sent_at`` null: not sent, perhaps never).

Existing invites start with ``sent_at`` null and ``emailed`` false, which is
what a link shown to an admin is. The downgrade drops both; any reset link outstanding at that
moment simply stops existing.

Revision ID: 48d8ce63ddee
Revises: 0996697f79a9
Create Date: 2026-12-25 06:05:34.278095

"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "48d8ce63ddee"
down_revision: Union[str, Sequence[str], None] = "0996697f79a9"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table(
        "password_resets",
        sa.Column("id", sa.BigInteger(), sa.Identity(always=False), nullable=False),
        sa.Column("user_id", sa.BigInteger(), nullable=False),
        sa.Column("token_hash", sa.String(length=64), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("used_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("sent_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_by", sa.BigInteger(), nullable=True),
        sa.Column(
            "delivery",
            sa.Enum("email", "link", name="resetdelivery", native_enum=False, length=32),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["created_by"],
            ["users.id"],
            name=op.f("fk_password_resets_created_by_users"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name=op.f("fk_password_resets_user_id_users"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_password_resets")),
        sa.UniqueConstraint("token_hash", name=op.f("uq_password_resets_token_hash")),
    )
    op.create_index(
        op.f("ix_password_resets_user_id"), "password_resets", ["user_id"], unique=False
    )
    op.create_index(
        op.f("ix_password_resets_created_by"), "password_resets", ["created_by"], unique=False
    )
    op.add_column("invites", sa.Column("sent_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column(
        "invites",
        sa.Column("emailed", sa.Boolean(), server_default=sa.text("false"), nullable=False),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column("invites", "emailed")
    op.drop_column("invites", "sent_at")
    op.drop_index(op.f("ix_password_resets_created_by"), table_name="password_resets")
    op.drop_index(op.f("ix_password_resets_user_id"), table_name="password_resets")
    op.drop_table("password_resets")
