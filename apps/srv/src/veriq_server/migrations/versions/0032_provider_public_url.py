"""为供应商目录回填与公开响应相同的端点搜索投影，含凭据的旧地址仅保留遮蔽占位符，不把秘密内容引入搜索列。"""

import sqlalchemy as sa
from alembic import op

from veriq_server.services.ai_endpoints import public_provider_config

revision = "0032_provider_public_url"
down_revision = "0031_table_queries"
branch_labels = None
depends_on = None


def upgrade() -> None:
    """按供应商主键分批读取既有地址并计算公开投影，回填不解密模型密钥，DDL中断后的重试继续重建相同结果。"""
    connection = op.get_bind()
    table = sa.table(
        "veriq_ai_providers",
        sa.column("id", sa.String),
        sa.column("config", sa.JSON),
        sa.column("public_base_url", sa.String),
    )
    # MySQL 的 DDL 自动提交。进程若在回填途中中断，重试可继续重建相同投影。
    if "public_base_url" not in {c["name"] for c in sa.inspect(connection).get_columns(table.name)}:
        op.add_column(table.name, sa.Column("public_base_url", sa.String(2048), nullable=True))
    last = ""
    while rows := connection.execute(
        sa.select(table.c.id, table.c.config["baseURL"].as_string())
        .where(table.c.id > last)
        .order_by(table.c.id)
        .limit(250)
    ).all():
        for identifier, url in rows:
            public = (
                public_provider_config({"baseURL": url})["baseURL"] if url is not None else None
            )
            connection.execute(
                table.update().where(table.c.id == identifier).values(public_base_url=public)
            )
        last = rows[-1][0]


def downgrade() -> None:
    """供应商搜索列可以从权威配置重新投影，降级只移除派生字段，保留原始配置、加密密钥和供应商修订。"""
    op.drop_column("veriq_ai_providers", "public_base_url")
