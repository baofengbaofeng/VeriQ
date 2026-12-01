"""为现有业务表及 Alembic 版本表切换数据库自增主键和通用审计。"""

from alembic import op
from sqlalchemy.engine import Connection

from veriq_server.migrations.physical_schema_0037 import upgrade_physical_schema
from veriq_server.migrations.version_table import PHYSICAL_SCHEMA_REVISION

revision = PHYSICAL_SCHEMA_REVISION
down_revision = "0036_session_versions"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """从 0036 的真实物理结构迁移并保留历史业务身份。"""
    upgrade_physical_schema(op.get_bind(), down_revision)


def require_downgrade_safe(connection: Connection) -> None:
    """回退必须用匹配旧版本的备份恢复，避免自动丢弃结构切换后的审计事实。"""
    raise RuntimeError("VeriQ physical schema history must be retained; downgrade refused")


def downgrade() -> None:
    """即使由其它 Alembic 环境调用也拒绝丢失迁移后的结构和审计。"""
    require_downgrade_safe(op.get_bind())
