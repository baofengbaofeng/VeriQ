"""员工 OAuth 复用现有账号与会话，额外保存授权家族墓碑和账号撤销界限，避免旧刷新授权复活。"""

import sqlalchemy as sa
from sqlalchemy.dialects.mysql import DATETIME
from alembic import op

revision = "0031_employee_oauth"
down_revision = "0030_server_compile_slots"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """新增可空撤销界限及独立授权表，不改写既有 Cookie 或密码数据，也不持久化外部可重放令牌。"""
    op.add_column("veriq_users", sa.Column("oauth_revoked_before", DATETIME(fsp=6), nullable=True))
    op.create_table(
        "veriq_oauth_grants",
        sa.Column("key", sa.String(64, collation="ascii_bin"), primary_key=True),
        sa.Column(
            "user_id",
            sa.String(36, collation="ascii_bin"),
            sa.ForeignKey("veriq_users.id"),
            nullable=False,
        ),
        sa.Column("session_id", sa.String(36, collation="ascii_bin"), unique=True, nullable=False),
        sa.Column("authenticated_at", DATETIME(fsp=6), nullable=False),
        sa.Column("expires_at", DATETIME(fsp=6), nullable=False),
        sa.Column("revoked", sa.Boolean(), nullable=False),
    )
    op.create_index("ix_veriq_oauth_grants_user_id", "veriq_oauth_grants", ["user_id"])


def require_downgrade_safe(connection: sa.Connection) -> None:
    """回退不能丢弃仍用于拒绝旧授权的墓碑或账号界限；必须恢复升级前配套备份才能安全退回旧版本。"""
    if (
        connection.execute(sa.text("SELECT 1 FROM veriq_oauth_grants LIMIT 1")).first()
        or connection.execute(
            sa.text("SELECT 1 FROM veriq_users WHERE oauth_revoked_before IS NOT NULL LIMIT 1")
        ).first()
    ):
        raise RuntimeError("OAuth revocation history must be retained; restore a paired backup")


def downgrade() -> None:
    """只有从未启用 OAuth 且没有账号撤销界限时才允许删除新增结构，避免旧资源令牌在回滚后恢复权限。"""
    require_downgrade_safe(op.get_bind())
    op.drop_table("veriq_oauth_grants")
    op.drop_column("veriq_users", "oauth_revoked_before")
