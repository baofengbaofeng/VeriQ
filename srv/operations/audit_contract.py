"""原生及兼容审计入口共用筛选和补传规则，使同一认证主体提交的客户端事件能够稳定识别与重放。"""

from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
import re
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid5

from srv.transport.pagination import QueryArguments, argument, enums, identifier_filter
from srv.core.problem import Problem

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
    """保存审计流的主体、结果、来源和日期条件，调用方用授权范围内的记录应用同一筛选组合。"""

    actor_id: str | None = None
    source: str | None = None
    outcome: str | None = None
    start: date | None = None
    end: date | None = None

    @classmethod
    def read(cls, args: QueryArguments) -> "AuditFilters":
        """从请求解析已知来源和结果，并拒绝逆序日期窗口，保证列表和流程统计使用一致的筛选值。"""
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
        """按观测日截断日统计的结束边界，将起日限制在结束日前最多三十天，同时尊重显式请求的起日。"""
        end = min(self.end or date.max, observed.date() + timedelta(days=1))
        start = max(self.start or date.min, end - timedelta(days=min(30, end.toordinal() - 1)))
        return start, end


def client_event_record_ids(
    events: list[dict[str, Any]], source: str, actor_id: str
) -> dict[str, str]:
    """按提交顺序处理客户端事件，使用认证主体、事件来源与原编号派生可重放的持久化标识并拒绝重复编号。"""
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
    """保存准入后的客户端动作、发生时间与可选工作区，用于与实际已落库记录比较补传内容。"""

    action: str
    occurred_at: datetime
    workspace: str

    @classmethod
    def read(cls, event: dict[str, Any], source: str, latest: datetime) -> "ClientAuditEvent":
        """把客户端时间统一为数据库使用的 UTC 值并拒绝未来时间，工作区仅从网页事件的固定标识读取。"""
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
        """对补传记录复核认证主体、动作、原发生时间和已存工作区，内容冲突时保留原审计事件。"""
        if (stored_actor, action, occurred_at) != (actor_id, self.action, self.occurred_at) or (
            workspace is not None and workspace != self.workspace
        ):
            raise Problem(409, "AUDIT_EVENT_CONFLICT", "Audit event differs from its replay")
