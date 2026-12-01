"""将可选标量、真实外键和活动唯一键迁移到显式存在状态及关系行。"""

from alembic import op
from sqlalchemy.engine import Connection

from veriq_server.migrations.optional_schema_0038 import upgrade_optional_schema

revision = "0038_optional_relations"
down_revision = "0037_physical_schema"
branch_labels = None
depends_on = None


def upgrade() -> None:
    upgrade_optional_schema(op.get_bind())


def require_downgrade_safe(connection: Connection) -> None:
    raise RuntimeError("VeriQ optional relation history must be retained; downgrade refused")


def downgrade() -> None:
    require_downgrade_safe(op.get_bind())
