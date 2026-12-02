"""应用可审查的关系目录和事务锁定触发器，移除 MySQL 物理外键。"""

from alembic import op
from sqlalchemy.engine import Connection

from veriq_server.migrations.logical_references_0040 import upgrade_logical_references

revision = "0040_logical_references"
down_revision = "0039_workspace_role_policy"
branch_labels = None
depends_on = None


def upgrade() -> None:
    upgrade_logical_references(op.get_bind())


def require_downgrade_safe(connection: Connection) -> None:
    raise RuntimeError("VeriQ logical reference migration cannot be downgraded")


def downgrade() -> None:
    require_downgrade_safe(op.get_bind())
