"""为工作区添加版本化的角色权限策略并初始化现有工作区。"""

from alembic import op
from sqlalchemy.engine import Connection

from veriq_server.migrations.workspace_policy_0039 import upgrade_workspace_role_policy

revision = "0039_workspace_role_policy"
down_revision = "0038_optional_relations"
branch_labels = None
depends_on = None


def upgrade() -> None:
    upgrade_workspace_role_policy(op.get_bind())


def require_downgrade_safe(connection: Connection) -> None:
    raise RuntimeError("VeriQ workspace role policy must be retained; downgrade refused")


def downgrade() -> None:
    require_downgrade_safe(op.get_bind())
