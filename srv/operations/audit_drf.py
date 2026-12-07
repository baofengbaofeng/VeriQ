"""Perform native review and client event replay on the current MySQL audit table."""

from collections.abc import Callable
from datetime import datetime, time, timedelta
from typing import Any

from django.db.models import (
    BooleanField,
    Case,
    CharField,
    Count,
    F,
    Func,
    Max,
    Q,
    QuerySet,
    Subquery,
    Value,
    When,
)
from django.db.models.functions import Lower, TruncDate, TruncDay, TruncHour, TruncMonth
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.accounts.auth.role_policy import RolePolicy
from srv.core.clock import now, stamp
from srv.core.problem import Problem
from srv.operations.audit_contract import (
    DOMAIN_FAILURE_ACTIONS,
    HTTP_SOURCES,
    AuditFilters,
    ClientAuditEvent,
    client_event_record_ids,
)
from srv.operations.audit_labels import add_audit_labels, audit_actor_name
from srv.operations.models import AuditRow
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page, argument, identifier_filter
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import authorize_workspace, workspace_memberships


def _matches_action(pattern: str) -> Q:
    return Q(
        Func(
            F("action"),
            Value(pattern),
            arg_joiner=" LIKE ",
            template="%(expressions)s",
            output_field=BooleanField(),
        )
    )


def _status_segment(parts: int) -> Func:
    prefix = Func(F("action"), Value("."), Value(parts), function="SUBSTRING_INDEX")
    return Func(prefix, Value("."), Value(-1), function="SUBSTRING_INDEX", output_field=CharField())


def _audit_query(alias: str) -> QuerySet[AuditRow]:
    client_sources = (
        ("mcp.___.call.%", "mcp"),
        ("desktop.___.%", "desktop"),
        ("cli.___.run.%", "cli"),
        ("ui.___.%", "ui"),
    )
    source = Case(
        *(When(action__startswith=f"http.{name}.", then=Value(name)) for name in HTTP_SOURCES),
        *(When(_matches_action(pattern), then=Value(name)) for pattern, name in client_sources),
        default=Value("domain"),
        output_field=CharField(),
    )
    status = Case(
        When(category__in=[name for _, name in client_sources], then=_status_segment(2)),
        When(category__in=HTTP_SOURCES, then=_status_segment(3)),
        default=Value("200"),
        output_field=CharField(),
    )
    outcome = Case(
        When(action__in=DOMAIN_FAILURE_ACTIONS, then=Value("failure")),
        When(status__in=("401", "403"), then=Value("denied")),
        When(status="499", then=Value("aborted")),
        When(status__gte="400", then=Value("failure")),
        default=Value("success"),
        output_field=CharField(),
    )
    return AuditRow.objects.using(alias).alias(category=source, status=status, outcome=outcome)


def _query_page(
    alias: str,
    page: Page,
    filters: AuditFilters,
    workspace_id: str | None,
    security_detail: bool,
    observed: datetime,
) -> dict[str, Any]:
    query = _visible_audit(alias, workspace_id, security_detail)
    if filters.actors:
        query = query.filter(has_actor_id=True, actor_id__in=filters.actors)
    if filters.sources:
        query = query.filter(category__in=filters.sources)
    if filters.outcomes:
        query = query.filter(outcome__in=filters.outcomes)
    if filters.start is not None:
        query = query.filter(created_at__gte=filters.start)
    if filters.end is not None:
        query = query.filter(created_at__lt=filters.end)
    if page.q:
        term = page.q.lower()
        query = query.alias(
            folded_action=Lower("action"),
            folded_actor=Lower("actor_id"),
            folded_target=Lower("target_id"),
        ).filter(
            Q(folded_action__contains=term)
            | Q(has_actor_id=True, folded_actor__contains=term)
            | Q(has_target_id=True, folded_target__contains=term)
        )
    total = query.count()
    offset = (page.page - 1) * page.size
    rows = (
        query.order_by("created_at", "business_id")
        .annotate(
            audit_source=F("category"),
            audit_outcome=F("outcome"),
        )
        .values(
            "business_id",
            "actor_id",
            "has_actor_id",
            "target_id",
            "has_target_id",
            "workspace_id",
            "has_workspace_id",
            "action",
            "created_at",
            "audit_source",
            "audit_outcome",
        )
    )
    data = page.result(
        [
            {
                "id": row["business_id"],
                "actorId": row["actor_id"] if row["has_actor_id"] else None,
                "targetId": row["target_id"] if row["has_target_id"] else None,
                "workspaceId": row["workspace_id"] if row["has_workspace_id"] else None,
                "action": row["action"],
                "createdAt": stamp(row["created_at"]),
                "source": row["audit_source"],
                "outcome": row["audit_outcome"],
            }
            for row in (rows[offset : offset + page.size] if offset < total else ())
        ],
        total,
    )
    add_audit_labels(alias, data["items"])
    if filters.period is not None:
        data["trend"] = _audit_trend(query, filters)
    daily_from, daily_to = filters.daily_range(observed)
    counts = (
        dict(
            query.filter(
                created_at__gte=datetime.combine(daily_from, time.min),
                created_at__lt=datetime.combine(daily_to, time.min),
            )
            .annotate(day=TruncDate("created_at"))
            .values("day")
            .annotate(count=Count("pk"))
            .values_list("day", "count")
        )
        if daily_from < daily_to
        else {}
    )
    days = [daily_from + timedelta(days=offset) for offset in range((daily_to - daily_from).days)]
    data["daily"] = [{"date": day.isoformat(), "count": counts.get(day, 0)} for day in days]
    return data


def _audit_trend(query: QuerySet[AuditRow], filters: AuditFilters) -> dict[str, Any]:
    """Aggregate the filtered query independently of pagination."""
    period = filters.period
    if period == "24H":
        unit = "hour"
    elif period in {"7D", "30D"}:
        unit = "day"
    else:
        unit = "month"
    truncation = TruncHour if unit == "hour" else TruncDay if unit == "day" else TruncMonth
    counts = dict(
        query.order_by()
        .annotate(bucket=truncation("created_at"))
        .values("bucket")
        .annotate(count=Count("pk"))
        .values_list("bucket", "count")
    )
    if period != "ALL" and filters.start and filters.end:
        bucket = filters.start.replace(minute=0, second=0, microsecond=0)
        if unit != "hour":
            bucket = bucket.replace(hour=0)
        if unit == "month":
            bucket = bucket.replace(day=1)
        while bucket < filters.end:
            counts.setdefault(bucket, 0)
            if unit == "month":
                if bucket.year == 9999 and bucket.month == 12:
                    break
                bucket = bucket.replace(
                    year=bucket.year + (bucket.month == 12), month=bucket.month % 12 + 1
                )
            else:
                step = timedelta(hours=1) if unit == "hour" else timedelta(days=1)
                if filters.end - bucket <= step:
                    break
                bucket += step
    return {
        "unit": unit,
        "points": [{"at": stamp(bucket), "count": counts[bucket]} for bucket in sorted(counts)],
    }


def _visible_audit(
    alias: str, workspace_id: str | None, security_detail: bool
) -> QuerySet[AuditRow]:
    query = _audit_query(alias)
    if workspace_id is not None:
        query = query.filter(has_workspace_id=True, workspace_id=workspace_id)
    return query if security_detail else query.filter(outcome="success")


def _audit_scope(
    request: Request, args: DjangoQueryArguments, workspace_id: str | None
) -> tuple[str | None, bool]:
    if workspace_id is None:
        if not native_employee(request).system_admin:
            raise Problem(403, "ADMIN_REQUIRED", "System administrator permission required")
        return identifier_filter(args, "workspaceId"), True
    workspace = authorize_workspace(request, workspace_id, Permission.READ_AUDIT)
    grants = RolePolicy.load(workspace.role_policy).grants(workspace.member_role)
    return workspace.business_id, Permission.READ_SECURITY_AUDIT in grants


class AuditCollection(NativeAPIView):
    """Judge read permission within the same transaction and return the pages.

    Daily statistics visible to that permission.
    """

    def get(self, request: Request, workspace_id: str | None = None) -> Response:
        """Page through audit events visible in the requested installation or workspace scope."""
        args = DjangoQueryArguments(request.query_params)
        workspace_id, security_detail = _audit_scope(request, args, workspace_id)
        observed = now()
        filters = AuditFilters.read(args, observed)
        return Response(
            _query_page(
                native_state(request).alias,
                Page.read(args),
                filters,
                workspace_id,
                security_detail,
                observed,
            )
        )


class AuditOptions(NativeAPIView):
    """Search distinct filter values under the same audit visibility as the list."""

    def get(self, request: Request, workspace_id: str | None = None) -> Response:
        """Return filter options from the same authorization scope as the audit list."""
        args = DjangoQueryArguments(request.query_params)
        scope, security_detail = _audit_scope(request, args, workspace_id)
        alias = native_state(request).alias
        page = Page.read(args)
        field = argument(args, "field")
        records = _visible_audit(alias, scope, security_detail)
        query: QuerySet[WorkspaceRow | AuditRow, dict[str, Any]]
        if field == "workspace":
            query = (
                WorkspaceRow.objects.using(alias)
                .filter(
                    business_id__in=Subquery(
                        records.filter(has_workspace_id=True).values("workspace_id")
                    )
                )
                .values("name", option_id=F("business_id"))
            )
        elif field == "actor":
            query = (
                records.filter(has_actor_id=True)
                .values(option_id=F("actor_id"))
                .annotate(name=Max(audit_actor_name(alias)))
            )
        else:
            raise Problem(400, "INVALID_FILTER", "Invalid audit option field")
        if page.q:
            term = page.q.lower()
            query = query.alias(folded_name=Lower("name"), folded_id=Lower("option_id")).filter(
                Q(folded_name__contains=term) | Q(folded_id__contains=term)
            )
        total = query.count()
        offset = (page.page - 1) * page.size
        rows = (
            query.order_by("name", "option_id")[offset : offset + page.size]
            if offset < total
            else ()
        )
        return Response(
            page.result([{"id": row["option_id"], "name": row["name"]} for row in rows], total)
        )


class _DesktopBatch(RequestSerializer[Any]):
    events = serializers.ListField(child=serializers.JSONField(), min_length=1, max_length=50)


class _UiBatch(_DesktopBatch):
    accountId = serializers.CharField(trim_whitespace=False)


def _visible_event_workspaces(
    request: Request, events: list[dict[str, Any]], source: str
) -> set[str]:
    """Resolve workspace names in this event batch through the employee's current VIEW grants."""
    requested = (
        {event["workspaceId"].lower() for event in events if "workspaceId" in event}
        if source == "ui"
        else set()
    )
    return {
        workspace.business_id
        for workspace in workspace_memberships(request).filter(business_id__in=requested)
        if Permission.VIEW in RolePolicy.load(workspace.role_policy).grants(workspace.member_role)
    }


def _append_events(request: Request, events: list[dict[str, Any]], source: str) -> list[str]:
    state = native_state(request)
    employee = native_employee(request).business_id
    ids = client_event_record_ids(events, source, employee)
    existing = {
        record.business_id: record
        for record in AuditRow.objects.using(state.alias).filter(business_id__in=ids.values())
    }
    visible = _visible_event_workspaces(request, events, source)
    latest = now() + timedelta(minutes=5)
    new_rows = []
    for record_id, raw in zip(ids.values(), events, strict=True):
        event = ClientAuditEvent.read(raw, source, latest)
        if current := existing.get(record_id):
            event.check_replay(
                employee,
                current.actor_id if current.has_actor_id else None,
                current.action,
                current.created_at,
                current.workspace_id if current.has_workspace_id else None,
            )
            continue
        workspace = event.workspace if event.workspace in visible else ""
        new_rows.append(
            AuditRow(
                business_id=record_id,
                actor_id=employee,
                has_actor_id=True,
                action=event.action,
                created_at=event.occurred_at,
                target_id="",
                has_target_id=False,
                workspace_id=workspace,
                has_workspace_id=bool(workspace),
                created_by=state.actor,
                updated_by=state.actor,
            )
        )
    AuditRow.objects.using(state.alias).bulk_create(new_rows)
    return list(ids)


class DesktopAuditIngest(NativeAPIView):
    """Only a verified employee OAuth may deliver native desktop events."""

    def perform_authentication(self, request: Request) -> None:
        if native_state(request).oauth_identity is None:
            raise Problem(401, "EMPLOYEE_SESSION_REQUIRED", "Employee OAuth is required")
        super().perform_authentication(request)

    def post(self, request: Request) -> Response:
        """Validate the desktop event batch and record it under the current employee."""
        body = self.body(request, "DesktopAuditBatch", _DesktopBatch)
        return Response({"accepted": _append_events(request, body["events"], "desktop")})


class UiAuditIngest(NativeAPIView):
    """Accept limited browser operation observations based on the valid account.

    Workspace permission at submission time.
    """

    def post(self, request: Request) -> Response:
        """Validate an employee UI event batch and record the admitted operation identifiers."""
        body = self.body(request, "UiAuditBatch", _UiBatch)
        if body["accountId"].lower() != native_employee(request).business_id:
            raise Problem(409, "AUDIT_ACCOUNT_CHANGED", "Audit batch belongs to another account")
        return Response({"accepted": _append_events(request, body["events"], "ui")})


def audit_views() -> dict[tuple[str, str], Callable[..., Response]]:
    """Register audit queries and audit ingestion handlers by action and HTTP method."""
    return {
        ("admin-audit", "GET"): AuditCollection.as_view(),
        ("admin-audit-options", "GET"): AuditOptions.as_view(),
        ("desktop-audit-ingest", "POST"): DesktopAuditIngest.as_view(),
        ("ui-audit-ingest", "POST"): UiAuditIngest.as_view(),
    }
