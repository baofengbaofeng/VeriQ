"""定义原生及兼容审计入口共用的请求规则。"""

from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
import re
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid5

from .pagination import QueryArguments, argument, enums, identifier_filter
from .service import Problem

HTTP_SOURCES = ("anonymous", "cookie", "oauth", "device", "service")
SOURCES = {"domain", *HTTP_SOURCES, "mcp", "desktop", "cli", "ui"}
OUTCOMES = {"success", "failure", "denied", "aborted"}
CLIENT_INGEST_ACTIONS = frozenset({"desktop-audit-ingest", "ui-audit-ingest"})
PROBE_ACTIONS = frozenset({"public-live", "public-ready", "live", "health", "build-info"})
DOMAIN_FAILURE_ACTIONS = ("agent.task_worker_failed", "resource.server_compilation_failed")
_CLIENT_STATUS = {"success": 200, "failure": 400, "denied": 403, "aborted": 499}


def _date(args: QueryArguments, parameter: str) -> date | None:
    value = argument(args, parameter)
    if value is None:
        return None
    try:
        if re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value) is None:
            raise ValueError
        parsed = date.fromisoformat(value)
        if parsed.year < 1000:
            raise ValueError
        return parsed
    except ValueError:
        raise Problem(400, "INVALID_FILTER", f"Invalid {parameter} date") from None


@dataclass(frozen=True)
class AuditFilters:
    actor_id: str | None = None
    source: str | None = None
    outcome: str | None = None
    start: date | None = None
    end: date | None = None

    @classmethod
    def read(cls, args: QueryArguments) -> "AuditFilters":
        start, end = _date(args, "from"), _date(args, "to")
        if start is not None and end is not None and start >= end:
            raise Problem(400, "INVALID_FILTER", "The audit date range must be increasing")
        return cls(
            actor_id=identifier_filter(args, "actorId"),
            source=next(iter(enums(args, "source", SOURCES)), None),
            outcome=next(iter(enums(args, "outcome", OUTCOMES)), None),
            start=start,
            end=end,
        )

    def daily_range(self, observed: datetime) -> tuple[date, date]:
        end = min(self.end or date.max, observed.date() + timedelta(days=1))
        start = max(self.start or date.min, end - timedelta(days=min(30, end.toordinal() - 1)))
        return start, end


def client_event_record_ids(
    events: list[dict[str, Any]], source: str, actor_id: str
) -> dict[str, str]:
    """保持提交顺序，由已认证主体与来源确定可重放的持久化编号。"""
    ids = {}
    for event in events:
        identifier = str(UUID(event["id"]))
        if identifier in ids:
            raise Problem(400, "INVALID_REQUEST", "Audit batch contains duplicate identifiers")
        ids[identifier] = str(
            uuid5(NAMESPACE_URL, f"veriq://{source}-audit/{actor_id}/{identifier}")
        )
    return ids


@dataclass(frozen=True)
class ClientAuditEvent:
    action: str
    occurred_at: datetime
    workspace: str

    @classmethod
    def read(cls, event: dict[str, Any], source: str, latest: datetime) -> "ClientAuditEvent":
        try:
            timestamp = datetime.fromisoformat(event["occurredAt"]).astimezone(UTC)
        except ValueError:
            raise Problem(400, "INVALID_REQUEST", "Invalid audit event time") from None
        occurred_at = timestamp.replace(tzinfo=None)
        if occurred_at > latest or occurred_at.year < 1000:
            raise Problem(400, "INVALID_REQUEST", "Invalid audit event time")
        return cls(
            f"{source}.{_CLIENT_STATUS[event['outcome']]}.{event['action']}",
            occurred_at,
            event.get("workspaceId", "").lower() if source == "ui" else "",
        )

    def check_replay(
        self,
        actor_id: str,
        stored_actor: str | None,
        action: str,
        occurred_at: datetime,
        workspace: str | None,
    ) -> None:
        if (stored_actor, action, occurred_at) != (actor_id, self.action, self.occurred_at) or (
            workspace is not None and workspace != self.workspace
        ):
            raise Problem(409, "AUDIT_EVENT_CONFLICT", "Audit event differs from its replay")
