"""Project the trusted route, authentication context, and completion status into operation events without raw requests.
"""

import re
from dataclasses import dataclass
from enum import StrEnum


class OperationSource(StrEnum):
    """Mark the call source by the effective credential; the source does not affect audit coverage."""

    ANONYMOUS = "anonymous"
    COOKIE = "cookie"
    OAUTH = "oauth"
    DEVICE = "device"
    SERVICE = "service"
    MCP = "mcp"
    CLI = "cli"


@dataclass(frozen=True, slots=True)
class OperationAuditEvent:
    """Save the correlation ID assigned by the server and the authenticated and authorized event scope."""

    request_id: str
    actor_id: str | None
    workspace_id: str | None
    operation: str
    method: str
    status: int
    source: OperationSource

    @property
    def action(self) -> str:
        """Encode the outcome with a stable prefix, compatible with existing audit lists and searchable by source.

        Status.
        """
        prefix = (
            str(self.source)
            if self.source in {OperationSource.MCP, OperationSource.CLI}
            else f"http.{self.source}"
        )
        return f"{prefix}.{self.status}.{self.method}.{self.operation}"


def cli_operation_event(request_id: str, command: str, status: int) -> OperationAuditEvent:
    """Audit the server-side command name and result, excluding command arguments and local file paths."""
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
    """Input comes from the server-registered route, verified audit context, and final status, excluding request data.
    """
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
    """Record the published operation identifier.

    Unregistered names are converted by the dispatcher into a fixed unknown.
    """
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
    """Authentication failures carry no workspace.

    Permission denials use only the caller's verified workspace membership scope.
    """
    return OperationAuditEvent(
        request_id,
        actor_id,
        workspace_id if status != 401 else None,
        operation,
        method,
        status,
        source,
    )
