"""Expose configured model context windows to clients."""

import sqlalchemy as sa
from alembic import op

revision = "0006_model_context_windows"
down_revision = "0005_conversation_attachments"
branch_labels = None
depends_on = None


def upgrade() -> None:
    columns = {column["name"] for column in sa.inspect(op.get_bind()).get_columns("model_routes")}
    if "context_window" not in columns:
        op.add_column("model_routes", sa.Column("context_window", sa.Integer(), nullable=True))


def downgrade() -> None:
    columns = {column["name"] for column in sa.inspect(op.get_bind()).get_columns("model_routes")}
    if "context_window" in columns:
        op.drop_column("model_routes", "context_window")
