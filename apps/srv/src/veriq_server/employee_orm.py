"""当前员工的资料投影、会话撤销和领域审计共用原生 MySQL 事务。"""

from collections.abc import Mapping
from datetime import datetime, timedelta
from secrets import token_urlsafe
from typing import cast
from uuid import uuid4

from asgiref.sync import async_to_sync
from django.db.models.functions import Now

from .control_orm import (
    AuditRow,
    EmployeePasswordRow,
    EmployeeRow,
    GrantRow,
    ResetTokenRow,
    SessionRow,
)
from .service import digest, hash_password, now, stamp


def employee_payload(employee: EmployeeRow | EmployeePasswordRow) -> dict[str, str | bool]:
    """账户的公共投影从不包含哈希及内部撤销时间。"""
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
    AuditRow.objects.using(alias).create(
        business_id=str(uuid4()),
        actor_id=employee_id or "",
        has_actor_id=employee_id is not None,
        target_id=target_id,
        has_target_id=True,
        workspace_id="",
        has_workspace_id=False,
        action=action,
        created_at=now(),
        created_by=editor,
        updated_by=editor,
    )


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
    GrantRow.objects.using(alias).filter(session_id=session_id).update(
        revoked=True, updated_by=editor
    )
    SessionRow.objects.using(alias).filter(business_id=session_id).delete()


def issue_employee_reset(
    alias: str, user_id: str, editor: str, minutes: int
) -> tuple[str, datetime]:
    """在安装锁下使用 MySQL UTC 时间签发一份新重置摘要，同时取消旧链接。"""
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
