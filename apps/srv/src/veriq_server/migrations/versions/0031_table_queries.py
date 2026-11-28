"""为用户私有的临时表格添加共享工作副本及查询行，记录过期时间和独立修订而不改变资源保存协议。"""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.mysql import DATETIME, MEDIUMTEXT

revision = "0031_table_queries"
down_revision = "0030_server_compile_slots"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """创建上下文与有序记录表，外键在关闭上下文时回收其全部行，搜索和页码查询均由服务端完成。"""
    uuid = sa.String(36, collation="ascii_bin")
    op.create_table(
        "veriq_table_queries",
        sa.Column("id", uuid, primary_key=True),
        sa.Column("user_id", uuid, sa.ForeignKey("veriq_users.id"), nullable=False),
        sa.Column("workspace_id", uuid, sa.ForeignKey("veriq_workspaces.id"), nullable=False),
        sa.Column("kind", sa.String(24, collation="ascii_bin"), nullable=False),
        sa.Column("revision", sa.BigInteger(), nullable=False),
        sa.Column("byte_count", sa.BigInteger(), nullable=False),
        sa.Column("expires_at", DATETIME(fsp=6), nullable=False),
    )
    op.create_index("ix_veriq_table_queries_user_id", "veriq_table_queries", ["user_id"])
    op.create_index("ix_table_query_expiry", "veriq_table_queries", ["expires_at", "id"])
    op.create_table(
        "veriq_table_query_rows",
        sa.Column(
            "query_id",
            uuid,
            sa.ForeignKey("veriq_table_queries.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("row_id", sa.String(160, collation="utf8mb4_bin"), primary_key=True),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("value", sa.JSON(), nullable=False),
        sa.Column("search_text", MEDIUMTEXT(), nullable=False),
        sa.UniqueConstraint("query_id", "position"),
    )


def downgrade() -> None:
    """移除尚未提交到资源的临时工作副本，永久资源和发布版本仍使用各自原有的存储与修订规则。"""
    op.drop_table("veriq_table_query_rows")
    op.drop_table("veriq_table_queries")
