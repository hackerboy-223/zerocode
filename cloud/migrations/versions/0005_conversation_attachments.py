"""Add per-user synchronized conversation attachment storage."""

import sqlalchemy as sa
from alembic import op

revision = "0005_conversation_attachments"
down_revision = "0004_conversations"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if "conversation_attachments" in sa.inspect(op.get_bind()).get_table_names():
        return
    op.create_table(
        "conversation_attachments",
        sa.Column("id", sa.String(length=64), primary_key=True),
        sa.Column("conversation_id", sa.String(length=64), nullable=False),
        sa.Column("user_id", sa.String(length=36), nullable=False),
        sa.Column("name", sa.String(length=180), nullable=False),
        sa.Column("mime_type", sa.String(length=80), nullable=False),
        sa.Column("kind", sa.String(length=12), nullable=False),
        sa.Column("size", sa.Integer(), nullable=False),
        sa.Column("content", sa.LargeBinary(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["conversation_id", "user_id"],
            ["conversations.id", "conversations.user_id"],
            ondelete="CASCADE",
        ),
    )
    op.create_index(
        "ix_conversation_attachments_conversation_id",
        "conversation_attachments",
        ["conversation_id"],
    )
    op.create_index(
        "ix_conversation_attachments_user_id",
        "conversation_attachments",
        ["user_id"],
    )


def downgrade() -> None:
    if "conversation_attachments" in sa.inspect(op.get_bind()).get_table_names():
        op.drop_table("conversation_attachments")
