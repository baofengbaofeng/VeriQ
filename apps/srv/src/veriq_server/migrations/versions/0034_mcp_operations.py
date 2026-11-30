"""持久保存 MCP 审批与幂等回执，记录跨进程共享的业务提交状态。"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.mysql import DATETIME

revision = "0034_mcp_operations"
down_revision = "0033_merge_oauth_paging"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """创建审批存储，保留现有工作区、账户和 OAuth 授权。"""
    identifier = sa.String(36, collation="ascii_bin")
    digest = sa.String(64, collation="ascii_bin")
    operation_name = sa.String(128, collation="ascii_bin")
    op.create_table(
        "veriq_mcp_operations",
        sa.Column("id", identifier, primary_key=True),
        sa.Column("workspace_id", identifier, sa.ForeignKey("veriq_workspaces.id"), nullable=False),
        sa.Column("employee_id", identifier, sa.ForeignKey("veriq_users.id"), nullable=False),
        sa.Column("grant_key", digest, nullable=False),
        sa.Column("tool_name", operation_name, nullable=False),
        sa.Column("operation_name", operation_name, nullable=False),
        sa.Column("contract_version", sa.Integer, nullable=False),
        sa.Column("client_request_id", identifier, nullable=False),
        sa.Column("input_hash", digest, nullable=False),
        sa.Column("payload_hash", digest, nullable=False),
        sa.Column("payload", sa.JSON, nullable=False),
        sa.Column("status", sa.String(20, collation="ascii_bin"), nullable=False),
        sa.Column("created_at", DATETIME(fsp=6), nullable=False),
        sa.Column("expires_at", DATETIME(fsp=6), nullable=False),
        sa.Column("decided_at", DATETIME(fsp=6)),
        sa.Column("applied_at", DATETIME(fsp=6)),
        sa.Column("receipt", sa.JSON),
        sa.UniqueConstraint(
            "workspace_id",
            "employee_id",
            "grant_key",
            "tool_name",
            "client_request_id",
            name="uq_mcp_operation_request",
        ),
        sa.CheckConstraint(
            "status IN ('PENDING_APPROVAL','APPROVED','APPLIED','REJECTED','EXPIRED','STALE')",
            name="ck_mcp_operation_status",
        ),
    )


def downgrade() -> None:
    """有审批历史时保留操作和去重记录，降级需使用对应备份。"""
    if op.get_bind().execute(sa.text("SELECT 1 FROM veriq_mcp_operations LIMIT 1")).first():
        raise RuntimeError("MCP operation history must be retained; restore a paired backup")
    op.drop_table("veriq_mcp_operations")
