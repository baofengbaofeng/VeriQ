"""在当前安装事务中登记并消费一次性密钥，CLI 和 Web 入口以同一安装状态、管理员和审计为准。"""

from hmac import compare_digest
from typing import Any

from srv.accounts.employee_orm import create_employee, record_employee_audit
from srv.accounts.models import EmployeePasswordRow
from srv.core.problem import Problem
from srv.core.token_digest import digest
from srv.operations.models import InstallationRow


def require_uninitialized(alias: str) -> InstallationRow:
    """在调用方取得安装锁后检查初始安装状态，只有尚未登记首位管理员时才允许发放新的安装密钥。"""
    installation = InstallationRow.objects.using(alias).get(singleton_key=1)
    if installation.initialized:
        raise Problem(409, "ALREADY_INITIALIZED", "Installation already initialized")
    return installation


def initialize_installation(alias: str, data: dict[str, Any], actor: str) -> EmployeePasswordRow:
    """在同一安装事务验证并消费一次性密钥，登记管理员与安装状态，并保存该次安装的审计主体。"""
    installation = require_uninitialized(alias)
    if not installation.has_setup_secret_hash or not compare_digest(
        installation.setup_secret_hash, digest(data["installationSecret"])
    ):
        raise Problem(403, "INVALID_INSTALLATION_SECRET", "Installation secret is invalid")
    employee = create_employee(
        alias,
        email=data["email"],
        name=data["displayName"],
        password=data["password"],
        editor=actor,
        system_admin=True,
    )
    InstallationRow.objects.using(alias).filter(pk=installation.pk).update(
        initialized=True,
        setup_secret_hash="",
        has_setup_secret_hash=False,
        updated_by=actor,
    )
    record_employee_audit(
        alias,
        "installation.initialized",
        editor=actor,
        employee_id=employee.business_id,
        target_id=employee.business_id,
    )
    return employee
