"""将已认证主体或可信后台操作传入当前事务的写入审计。"""

import re
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Literal
from uuid import UUID

UNATTRIBUTED = "SYSTEM:UNATTRIBUTED"
_SYSTEM_OPERATION = re.compile(r"[A-Za-z][A-Za-z0-9_.-]{0,56}")
_UUID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
_scope: ContextVar[tuple[str, bool]] = ContextVar(
    "veriq_audit_scope", default=(UNATTRIBUTED, False)
)
_authorized_workspaces: ContextVar[frozenset[str]] = ContextVar(
    "veriq_audit_authorized_workspaces", default=frozenset()
)


def audit_actor() -> str:
    """取得当前任务的事务审计主体，缺少可信身份时返回明确的兜底值。"""
    actor, _ = _scope.get()
    return actor


def _validated_actor(actor: str) -> str:
    kind, _, value = actor.partition(":")
    if kind == "SYSTEM" and _SYSTEM_OPERATION.fullmatch(value):
        return actor
    if kind in {"USER", "SERVICE", "RUNTIME"} and _UUID.fullmatch(value):
        principal = UUID(value)
        if principal.int:
            return f"{kind}:{principal}"
    raise ValueError("Invalid audit actor")


@contextmanager
def use_audit_actor(actor: str) -> Iterator[None]:
    """为可信调用者指定主体，退出时恢复原作用域。"""
    token = _scope.set((_validated_actor(actor), False))
    try:
        yield
    finally:
        _scope.reset(token)


@contextmanager
def audit_request() -> Iterator[None]:
    """在认证之前开启独立作用域，同一任务内的认证结果可归因至事务提交。"""
    token = _scope.set((UNATTRIBUTED, True))
    workspaces = _authorized_workspaces.set(frozenset())
    try:
        yield
    finally:
        _authorized_workspaces.reset(workspaces)
        _scope.reset(token)


def bind_authenticated_actor(kind: Literal["USER", "SERVICE", "RUNTIME"], identifier: str) -> None:
    """在请求作用域接受已验证的数据库主体，旧数据无法归因时仍保留原认证结果。"""
    _, bindable = _scope.get()
    if bindable:
        try:
            actor = _validated_actor(f"{kind}:{identifier}")
        except ValueError:
            actor = UNATTRIBUTED
        _scope.set((actor, True))


def bind_audit_workspace(workspace_id: str) -> None:
    """授权流程认可范围后登记工作区，避免请求自报范围污染其他租户的审计。"""
    actor, bindable = _scope.get()
    if bindable and actor != UNATTRIBUTED and _UUID.fullmatch(workspace_id):
        _authorized_workspaces.set(_authorized_workspaces.get() | {workspace_id.lower()})


def authorized_audit_workspace(requested: str) -> str | None:
    """只返回本次请求已确认的同一工作区。"""
    workspace_id = requested.lower()
    return workspace_id if workspace_id in _authorized_workspaces.get() else None


def single_authorized_audit_workspace() -> str | None:
    """由服务器已核验的唯一授权范围归属请求审计。"""
    workspaces = _authorized_workspaces.get()
    return next(iter(workspaces)) if len(workspaces) == 1 else None
