"""为会话保存可选的数字版本，历史记录保留空值，不储存原始客户端请求头。"""

import sqlalchemy as sa
from alembic import op

revision = "0036_session_versions"
down_revision = "0035_local_compiler"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for name in ("browser_version", "operating_system_version"):
        op.add_column(
            "veriq_user_sessions",
            sa.Column(name, sa.String(32, collation="ascii_bin"), nullable=True),
        )


def downgrade() -> None:
    op.drop_column("veriq_user_sessions", "operating_system_version")
    op.drop_column("veriq_user_sessions", "browser_version")
