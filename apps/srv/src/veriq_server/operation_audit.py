"""将可信路由、认证上下文和完成状态投影为不含原始请求的操作事件。"""

import re
from dataclasses import dataclass
from enum import StrEnum


class OperationSource(StrEnum):
    """按有效凭据标明调用来源，来源不影响审计覆盖。"""

    ANONYMOUS = "anonymous"
    COOKIE = "cookie"
    OAUTH = "oauth"
    DEVICE = "device"
    SERVICE = "service"
    MCP = "mcp"
    CLI = "cli"


@dataclass(frozen=True, slots=True)
class OperationAuditEvent:
    """保存由服务端分配的关联号，以及经认证和授权的事件范围。"""

    request_id: str
    actor_id: str | None
    workspace_id: str | None
    operation: str
    method: str
    status: int
    source: OperationSource

    @property
    def action(self) -> str:
        """按稳定前缀编码结果，兼容已有审计列表并可按来源、状态搜索。"""
        prefix = (
            str(self.source)
            if self.source in {OperationSource.MCP, OperationSource.CLI}
            else f"http.{self.source}"
        )
        return f"{prefix}.{self.status}.{self.method}.{self.operation}"


def cli_operation_event(request_id: str, command: str, status: int) -> OperationAuditEvent:
    """审计服务端命令名和结果，排除命令参数及本地文件路径。"""
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,47}", command):
        raise ValueError("Invalid registered CLI operation")
    return OperationAuditEvent(request_id, None, None, command, "run", status, OperationSource.CLI)


def http_operation_event(
    *,
    request_id: str,
    actor: str,
    operation: str,
    method: str,
    status: int,
    workspace_id: str | None,
    oauth: bool,
) -> OperationAuditEvent:
    """输入取自服务端注册路由、已验证审计上下文及最终状态，排除请求数据。"""
    kind, _, identifier = actor.partition(":")
    sources = {
        "USER": OperationSource.OAUTH if oauth else OperationSource.COOKIE,
        "RUNTIME": OperationSource.DEVICE,
        "SERVICE": OperationSource.SERVICE,
    }
    source = sources.get(kind, OperationSource.ANONYMOUS)
    method = method.lower()
    if method not in {"get", "head", "post", "put", "patch", "delete", "options"}:
        method = "unknown"
    if len(operation) > 48 or not re.fullmatch(r"[a-z][a-z0-9-]*(?:/[a-z][a-z0-9-]*)*", operation):
        raise ValueError("Invalid registered audit operation")
    if source == OperationSource.ANONYMOUS:
        workspace_id = None
    return _with_outcome(
        request_id,
        identifier if source != OperationSource.ANONYMOUS else None,
        workspace_id,
        operation,
        method,
        status,
        source,
    )


def mcp_operation_event(
    *,
    request_id: str,
    actor: str,
    operation: str,
    status: int,
    workspace_id: str | None,
) -> OperationAuditEvent:
    """记录已公开的操作标识，未登记名称由分派器转换成固定的 unknown。"""
    kind, _, identifier = actor.partition(":")
    actor_id = identifier if kind == "USER" else None
    operation = operation.lower()
    if not re.fullmatch(r"[a-z][a-z0-9_-]{0,47}", operation):
        operation = "invalid-operation-id"
    return _with_outcome(
        request_id,
        actor_id,
        workspace_id if actor_id else None,
        operation,
        "call",
        status,
        OperationSource.MCP,
    )


def _with_outcome(
    request_id: str,
    actor_id: str | None,
    workspace_id: str | None,
    operation: str,
    method: str,
    status: int,
    source: OperationSource,
) -> OperationAuditEvent:
    """认证失败不带工作区，权限拒绝仅使用调用方已验证的工作区成员范围。"""
    return OperationAuditEvent(
        request_id,
        actor_id,
        workspace_id if status != 401 else None,
        operation,
        method,
        status,
        source,
    )
