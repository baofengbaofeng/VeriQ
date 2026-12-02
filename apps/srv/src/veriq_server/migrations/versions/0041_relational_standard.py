"""统一物理表规范，恢复命名外键并去除重复的引用触发器。"""

from alembic import op

from veriq_server.migrations.relational_standard_0041 import REVISION, upgrade_relational_standard

revision = REVISION
down_revision = "0040_logical_references"
branch_labels = None
depends_on = None


def upgrade() -> None:
    upgrade_relational_standard(op.get_bind())


def downgrade() -> None:
    raise RuntimeError("0041 requires a matching pre-upgrade backup for rollback")
