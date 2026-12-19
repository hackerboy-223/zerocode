"""Add per-user synchronized conversations."""

import sqlalchemy as sa
from alembic import op

revision = "0004_conversations"
down_revision = "0003_login_attempts"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if "conversations" in sa.inspect(op.get_bind()).get_table_names():
        return
    op.create_table(
        "conversations",
        sa.Column("id", sa.String(length=64), primary_key=True),
        sa.Column("user_id", sa.String(length=36), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("title", sa.String(length=160), nullable=False),
        sa.Column("messages", sa.JSON(), nullable=False),
        sa.Column("folder", sa.String(length=80), nullable=True),
        sa.Column("tags", sa.JSON(), nullable=False),
        sa.Column("pinned", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("archived", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("version", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_conversations_updated_at", "conversations", ["updated_at"])
    op.create_index("ix_conversations_user_id", "conversations", ["user_id"])


def downgrade() -> None:
    if "conversations" in sa.inspect(op.get_bind()).get_table_names():
        op.drop_table("conversations")
