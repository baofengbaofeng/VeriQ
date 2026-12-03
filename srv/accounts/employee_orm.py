"""员工公共投影、密码和会话写入共用现行 MySQL 表，在调用方认证事务中记录身份及领域审计。"""

from collections.abc import Mapping
from datetime import datetime, timedelta
from secrets import token_urlsafe
from typing import cast
from uuid import uuid4

from asgiref.sync import async_to_sync
from django.db.models import Q
from django.db.models.functions import Now

from srv.operations.domain_audit_orm import record_domain_audit
from srv.accounts.models import (
    EmployeePasswordRow,
    EmployeeRow,
    GrantRow,
    ResetTokenRow,
    SessionRow,
)
from srv.accounts.auth.passwords import hash_password
from srv.core.clock import now, stamp
from srv.core.token_digest import digest


def employee_payload(employee: EmployeeRow | EmployeePasswordRow) -> dict[str, str | bool]:
    """返回公共账号资料中的员工编号、邮箱、显示名、停用状态和创建时间，供认证与员工目录复用。"""
    return {
        "id": employee.business_id,
        "email": employee.email,
        "displayName": employee.display_name,
        "disabled": employee.disabled,
        "createdAt": stamp(employee.created_at),
    }


def create_employee(
    alias: str, *, email: str, name: str, password: str, editor: str, system_admin: bool = False
) -> EmployeePasswordRow:
    """为新员工生成公开业务编号和 Argon2 散列，保存小写邮箱及审计主体，可用于首次管理员登记。"""
    return EmployeePasswordRow.objects.using(alias).create(
        business_id=str(uuid4()),
        email=email.lower(),
        display_name=name,
        password_hash=async_to_sync(hash_password)(password),
        disabled=False,
        system_admin=system_admin,
        created_at=now(),
        created_by=editor,
        updated_by=editor,
    )


def create_employee_session(
    alias: str,
    *,
    employee_id: str,
    token_hash: str,
    created: datetime,
    expires: datetime,
    editor: str,
    metadata: Mapping[str, str],
) -> SessionRow:
    """为已验证员工保存会话摘要和有效期，依设备元数据记录有限浏览器及系统类别和对应存在标志。"""
    columns: dict[str, object] = {}
    for key in ("browser", "browser_version", "operating_system", "operating_system_version"):
        columns[key] = metadata.get(key, "")
        columns["has_" + key] = key in metadata
    return SessionRow.objects.using(alias).create(
        business_id=str(uuid4()),
        user_id=employee_id,
        token_hash=token_hash,
        expires_at=expires,
        created_at=created,
        last_active_at=created,
        has_last_active_at=True,
        created_by=editor,
        updated_by=editor,
        **columns,
    )


def record_employee_audit(
    alias: str, action: str, *, editor: str, employee_id: str | None, target_id: str
) -> None:
    """用调用方当前事务登记账号操作、已验证主体与明确目标，允许尚无员工主体的已验证流程记录事实。"""
    record_domain_audit(alias, editor, action, target_id, actor_id=employee_id)


def invalidate_employee_sessions(alias: str, employee_id: str, editor: str) -> None:
    """单安装锁下同时失效旧 Cookie、已见 OAuth 授权和晚到的历史 OAuth 授权。"""
    EmployeeRow.objects.using(alias).filter(business_id=employee_id).update(
        oauth_revoked_before=Now(), has_oauth_revoked_before=True, updated_by=editor
    )
    GrantRow.objects.using(alias).filter(user_id=employee_id).update(
        revoked=True, updated_by=editor
    )
    SessionRow.objects.using(alias).filter(user_id=employee_id).delete()


def revoke_employee_session(alias: str, session_id: str, editor: str) -> None:
    """撤销与指定会话绑定的 OAuth 授权并移除现行会话行，两项写入共用调用方的数据库事务。"""
    GrantRow.objects.using(alias).filter(session_id=session_id).update(
        revoked=True, updated_by=editor
    )
    SessionRow.objects.using(alias).filter(business_id=session_id).delete()


def write_employee_session_activity(
    alias: str, session_id: str, observed: datetime, interval: timedelta, editor: str
) -> None:
    """只更新仍有效且需要刷新统计的原会话，整条更新在数据库内比较观察值。"""
    SessionRow.objects.using(alias).filter(
        business_id=session_id,
        expires_at__gt=Now(),
    ).filter(
        Q(has_last_active_at=False) | Q(last_active_at__lte=observed - interval)
    ).update(last_active_at=observed, has_last_active_at=True, updated_by=editor)


def issue_employee_reset(
    alias: str, user_id: str, editor: str, minutes: int
) -> tuple[str, datetime]:
    """在安装锁内使用 MySQL 当前时间签发一份新的重置令牌，保存摘要并撤销同一员工的旧链接。"""
    tokens = ResetTokenRow.objects.using(alias)
    tokens.filter(user_id=user_id).delete()
    token = token_urlsafe(32)
    issued = cast(
        datetime,
        EmployeeRow.objects.using(alias)
        .annotate(issued=Now())
        .values_list("issued", flat=True)
        .get(business_id=user_id),
    )
    expiry = issued + timedelta(minutes=minutes)
    tokens.create(
        business_id=str(uuid4()),
        user_id=user_id,
        token_hash=digest(token),
        issued_at=issued,
        has_issued_at=True,
        expires_at=expiry,
        consumed=False,
        created_by=editor,
        updated_by=editor,
    )
    return token, expiry
