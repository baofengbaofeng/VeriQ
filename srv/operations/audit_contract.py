"""Native and compatibility audit entries share filtering and replay rules.

Client events submitted by the same authenticated subject can be reliably identified and replayed.
"""

from dataclasses import dataclass
from calendar import monthrange
from datetime import UTC, date, datetime, time, timedelta
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid5

from srv.transport.pagination import (
    QueryArguments,
    date_filter,
    enums,
    identifier_filter,
    identifiers_filter,
    instant_filter,
)
from srv.core.problem import Problem

HTTP_SOURCES = ("anonymous", "cookie", "oauth", "device", "service")
SOURCES = {"domain", *HTTP_SOURCES, "mcp", "desktop", "cli", "ui"}
OUTCOMES = {"success", "failure", "denied", "aborted"}
PERIODS = {"ALL", "12M", "30D", "7D", "24H"}
CLIENT_INGEST_ACTIONS = frozenset({"desktop-audit-ingest", "ui-audit-ingest"})
PROBE_ACTIONS = frozenset({"public-live", "public-ready", "live", "health", "build-info"})
DOMAIN_FAILURE_ACTIONS = ("agent.task_worker_failed", "resource.server_compilation_failed")
_CLIENT_STATUS = {"success": 200, "failure": 400, "denied": 403, "aborted": 499}


@dataclass(frozen=True)
class AuditFilters:
    """Save the subject, outcome, source, and date conditions of the audit stream.

    Callers apply the same filter combination to records within the authorized scope.
    """

    actors: tuple[str, ...] = ()
    sources: tuple[str, ...] = ()
    outcomes: tuple[str, ...] = ()
    start: datetime | None = None
    end: datetime | None = None
    period: str | None = None

    @classmethod
    def read(cls, args: QueryArguments, observed: datetime) -> "AuditFilters":
        """Parse known sources and outcomes from the request and reject reversed date windows, ensuring lists.

        Flow statistics use consistent filter values.
        """
        first, last = date_filter(args, "from"), date_filter(args, "to")
        start_at, end_at = instant_filter(args, "fromAt"), instant_filter(args, "toAt")
        actor = identifier_filter(args, "actorId")
        source, outcome = enums(args, "source", SOURCES), enums(args, "outcome", OUTCOMES)
        actors = identifiers_filter(args, "actorIds")
        sources = enums(args, "sources", SOURCES, multiple=True)
        outcomes = enums(args, "outcomes", OUTCOMES, multiple=True)
        if any(
            (left and right)
            for left, right in (
                (first, start_at),
                (last, end_at),
                (actor, actors),
                (source, sources),
                (outcome, outcomes),
            )
        ):
            raise Problem(400, "INVALID_FILTER", "Use one form of each audit filter")
        period = next(iter(enums(args, "period", PERIODS)), None)
        bounds = _audit_range(
            start_at or (datetime.combine(first, time.min) if first else None),
            end_at or (datetime.combine(last, time.min) if last else None),
            period,
            observed,
        )
        return cls(
            actors=actors or ((actor,) if actor else ()),
            sources=tuple(sources or source),
            outcomes=tuple(outcomes or outcome),
            start=bounds[0],
            end=bounds[1],
            period=period,
        )

    def daily_range(self, observed: datetime) -> tuple[date, date]:
        """Truncate the daily statistics end boundary by the observation day.

        Limit the start day to at most thirty days before the end, while respecting an explicitly requested start day.
        """
        exclusive_day = self.end.date() if self.end else date.max
        if self.end and self.end.time() != time.min and exclusive_day < date.max:
            exclusive_day += timedelta(days=1)
        end = min(exclusive_day, observed.date() + timedelta(days=1))
        start = max(
            self.start.date() if self.start else date.min,
            end - timedelta(days=min(30, end.toordinal() - 1)),
        )
        return start, end


def _audit_range(
    start: datetime | None, end: datetime | None, period: str | None, observed: datetime
) -> tuple[datetime | None, datetime | None]:
    """Resolve relative boundaries against one observation time and enforce the requested period."""
    if period in {"12M", "30D", "7D", "24H"}:
        end = end or observed
        start = start or _period_start(period, end)
        maximum_days = {"12M": 367, "30D": 31, "7D": 8, "24H": 1}[period]
        if end - start > timedelta(days=maximum_days):
            raise Problem(400, "INVALID_FILTER", "The audit range exceeds the selected period")
    if start is not None and end is not None and start >= end:
        raise Problem(400, "INVALID_FILTER", "The audit date range must be increasing")
    return start, end


def _period_start(period: str, end: datetime) -> datetime:
    floor = datetime(1000, 1, 1)
    if period == "12M":
        if end.year == floor.year:
            return floor
        day = min(end.day, monthrange(end.year - 1, end.month)[1])
        return end.replace(year=end.year - 1, day=day)
    return max(floor, end - timedelta(days={"30D": 30, "7D": 7, "24H": 1}[period]))


def client_event_record_ids(
    events: list[dict[str, Any]], source: str, actor_id: str
) -> dict[str, str]:
    """Process client events in submission order.

    Derive a replayable persistent identifier from the authenticated subject, event source, and original ID, and reject
    duplicate IDs.
    """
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
    """Save the admitted client action, occurrence time.

    Optional workspace for comparison with actually persisted records during replay.
    """

    action: str
    occurred_at: datetime
    workspace: str

    @classmethod
    def read(cls, event: dict[str, Any], source: str, latest: datetime) -> "ClientAuditEvent":
        """Normalize client time to the UTC value used by the database and reject future times.

        The workspace is read only from the fixed identifier of web events.
        """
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
        """For replay records, re-check the authenticated subject, action, original occurrence time.

        Stored workspace; keep the original audit event on content conflict.
        """
        if (stored_actor, action, occurred_at) != (actor_id, self.action, self.occurred_at) or (
            workspace is not None and workspace != self.workspace
        ):
            raise Problem(409, "AUDIT_EVENT_CONFLICT", "Audit event differs from its replay")
