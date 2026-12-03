"""安装命令使用与 HTTP 初始化相同的数据库事务及安装锁。"""

from collections.abc import Callable
from typing import Any

from srv.config.settings import Settings
from srv.core.token_digest import digest
from srv.operations.audit_context import audit_actor
from srv.persistence.django_orm import orm_alias, run_orm_transaction


async def provision_setup_secret(settings: Settings, source: str | Callable[[], str]) -> None:
    """在确认尚未完成安装后取得密钥并保存其摘要，已初始化时不触碰本地文件。"""
    alias = orm_alias(settings)
    from srv.operations.services.installation_orm import require_uninitialized

    def provision() -> None:
        """安装锁内只把摘要交给数据库。"""
        installation = require_uninitialized(alias)
        secret = source() if callable(source) else source
        installation.setup_secret_hash = digest(secret)
        installation.has_setup_secret_hash = True
        installation.updated_by = audit_actor()
        installation.save(
            using=alias, update_fields=["setup_secret_hash", "has_setup_secret_hash", "updated_by"]
        )

    await run_orm_transaction(alias, provision, lock_installation=True)


async def initialize(settings: Settings, data: dict[str, Any]) -> str:
    """消费安装密钥创建管理员，并在提交后返回员工业务编号。"""
    alias = orm_alias(settings)
    from srv.operations.services.installation_orm import initialize_installation

    return await run_orm_transaction(
        alias,
        lambda: initialize_installation(alias, data, audit_actor()).business_id,
        lock_installation=True,
    )
