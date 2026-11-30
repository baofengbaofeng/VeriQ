"""为持久校验队列记录短期本地领取优先权，历史作业继续按原队列规则领取。"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.mysql import DATETIME

revision = "0035_local_compiler"
down_revision = "0034_mcp_operations"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """为新任务保留可空节点标识和 UTC 截止时间，既有作业无需回填。"""
    op.add_column(
        "veriq_jobs",
        sa.Column("server_compile_preferred_node", sa.String(36, collation="ascii_bin")),
    )
    op.add_column("veriq_jobs", sa.Column("server_compile_preferred_until", DATETIME(fsp=6)))


def downgrade() -> None:
    """移除提交阶段的优先权元数据，已领取作业的围栏和回执仍保存在原字段。"""
    op.drop_column("veriq_jobs", "server_compile_preferred_until")
    op.drop_column("veriq_jobs", "server_compile_preferred_node")
