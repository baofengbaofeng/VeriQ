"""汇合员工 OAuth 与分页查询的迁移历史，使从任一父版本升级的数据库都能到达同一个版本。"""

revision = "0033_merge_oauth_paging"
down_revision = ("0031_employee_oauth", "0032_provider_public_url")
branch_labels = None
depends_on = None


def upgrade() -> None:
    """两个父版本的表及投影互相独立，完成两条分支迁移后仅合并 Alembic 版本记录。"""


def downgrade() -> None:
    """回退此汇合版本时只将版本记录拆回两个父版本，两条分支各自创建的数据表及既有数据均予保留。"""
