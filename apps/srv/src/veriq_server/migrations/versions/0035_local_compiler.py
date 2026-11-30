"""为持久校验队列保存短期本地领取优先权，历史作业保留空值，原有 Worker 仍可按队列规则领取。"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.mysql import DATETIME

revision = "0035_local_compiler"
down_revision = "0034_mcp_operations"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """添加可空节点标识和微秒级 UTC 截止时间，避免升级时给没有本机归属的历史作业写入伪造预留。"""
    op.add_column(
        "veriq_jobs",
        sa.Column("server_compile_preferred_node", sa.String(36, collation="ascii_bin")),
    )
    op.add_column("veriq_jobs", sa.Column("server_compile_preferred_until", DATETIME(fsp=6)))


def downgrade() -> None:
    """仅移除尚未领取时使用的优先权字段，继续从原有围栏字段和回执表读取已领取作业及最终验证结果。"""
    op.drop_column("veriq_jobs", "server_compile_preferred_until")
    op.drop_column("veriq_jobs", "server_compile_preferred_node")
