"""Workspace generation history pages in SQL by permission, purpose, state, and search.

Access barriers are revalidated on read.
"""

import re
from collections.abc import Callable
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Any

from django.db.models import (
    BigIntegerField,
    Case,
    CharField,
    F,
    Func,
    Q,
    QuerySet,
    Subquery,
    Sum,
    Value,
    When,
)
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast, Collate, Lower, TruncDay, TruncHour, TruncMonth
from django.db.models.lookups import Contains
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.accounts.models import EmployeeRow
from srv.agent.models import AgentSessionRow, AgentTaskRow
from srv.ai.models import AiGenerationRow, AiProviderRow
from srv.ai.services.ai import AGENT_PURPOSE, generation_representation
from srv.ai.services.ai_endpoints import endpoint_allowed
from srv.ai.services.provider_orm import enabled_model_provider
from srv.config.settings import Settings
from srv.core.clock import stamp
from srv.core.problem import Problem
from srv.execution.models import RunRow
from srv.persistence.django_orm import database_utc
from srv.resources.models import ResourceVersionRow
from srv.resources.native_drafts import create_draft_resource, update_draft_resource
from srv.resources.services.resource import asset_references
from srv.transport.native_control import (
    DjangoQueryArguments,
    NativeAPIView,
    native_employee,
    native_state,
)
from srv.transport.pagination import Page, enums, identifier_filter, instant_filter, text_filter
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit

_PERIODS = {"ALL", "12M", "30D", "7D", "24H"}
_STATUSES = {"RUNNING", "SUCCEEDED", "FAILED", "REVIEWED", "REJECTED", "CANCELLED"}
_PURPOSES = {
    "CASE_DRAFT",
    "BOUNDARY_SUGGESTION",
    "FAILURE_ANALYSIS",
    "CONNECTION_TEST",
    "REQUIREMENT_PARSE",
}
_MAX_COST_MICROS = 2**63 - 1


def _generations(alias: str, workspace_id: str) -> QuerySet[AiGenerationRow]:
    return (
        AiGenerationRow.objects.using(alias)
        .filter(workspace_id=workspace_id)
        .exclude(purpose=AGENT_PURPOSE)
    )


def _generation(query: QuerySet[AiGenerationRow], item_id: str) -> AiGenerationRow:
    item = query.filter(business_id=item_id).first()
    if item is None:
        raise Problem(404, "AI_GENERATION_NOT_FOUND", "Generation not found")
    if item.data.get("metadataExpiredAt"):
        raise Problem(410, "AI_GENERATION_EXPIRED", "Generation metadata retention has expired")
    return item


def _record_response(row: AiGenerationRow, *, reveal: bool) -> dict[str, Any]:
    return generation_representation(
        row.business_id, row, row.cost_micros if row.has_cost_micros else None, reveal=reveal
    )


def _visible_history(
    alias: str, workspace_id: str, employee: str
) -> tuple[QuerySet[AiGenerationRow], QuerySet[AgentTaskRow]]:
    """Share workspace and private task ownership filters across the list and usage reads."""
    sessions = AgentSessionRow.objects.using(alias).filter(
        workspace_id=workspace_id, user_id=employee
    )
    runs = RunRow.objects.using(alias).filter(workspace_id=workspace_id)
    tasks = AgentTaskRow.objects.using(alias).filter(
        session_id__in=sessions.values("business_id"),
        run_id__in=runs.values("business_id"),
        has_analysis_attempt_id=True,
    )
    query = (
        AiGenerationRow.objects.using(alias)
        .filter(workspace_id=workspace_id)
        .filter(
            ~Q(purpose=AGENT_PURPOSE)
            | (
                Q(
                    purpose=AGENT_PURPOSE,
                    actor_id=employee,
                    business_id__in=tasks.values("analysis_attempt_id"),
                )
                & ~Q(data__has_key="metadataExpiredAt")
            )
        )
    )
    return query, tasks


def _period(args: DjangoQueryArguments) -> str:
    return next(iter(enums(args, "period", _PERIODS)), "ALL")


def _month_starts(current: datetime, months: int) -> list[datetime]:
    ending = current.year * 12 + current.month - 1
    return [
        datetime(index // 12, index % 12 + 1, 1) for index in range(ending - months + 1, ending + 1)
    ]


def _usage_buckets(period: str, observed: datetime) -> list[datetime]:
    """Include the current UTC bucket and use calendar months for the 12-month window."""
    if period == "12M":
        return _month_starts(observed, 12)
    hour = observed.replace(minute=0, second=0, microsecond=0)
    if period == "24H":
        return [hour - timedelta(hours=offset) for offset in reversed(range(24))]
    day = hour.replace(hour=0)
    return [day - timedelta(days=offset) for offset in reversed(range(7 if period == "7D" else 30))]


def _cost_micros(args: DjangoQueryArguments, name: str) -> int | None:
    value = text_filter(args, name, maximum=20)
    if value is None:
        return None
    if not re.fullmatch(r"[0-9]{1,13}(?:\.[0-9]{1,6})?", value):
        raise Problem(400, "INVALID_FILTER", f"Invalid {name} filter")
    micros = int(Decimal(value) * 1_000_000)
    if micros > _MAX_COST_MICROS:
        raise Problem(400, "INVALID_FILTER", f"Invalid {name} filter")
    return micros


def _filter_history_caller(
    query: QuerySet[AiGenerationRow], alias: str, args: DjangoQueryArguments
) -> QuerySet[AiGenerationRow]:
    """Exclude expired caller metadata before matching employee identifiers or names."""
    actor_id = identifier_filter(args, "actorId")
    caller = text_filter(args, "caller", maximum=254)
    if actor_id or caller:
        query = query.exclude(data__has_key="metadataExpiredAt")
    if actor_id:
        query = query.filter(actor_id=actor_id)
    if caller:
        actors = EmployeeRow.objects.using(alias).alias(folded_name=Lower("display_name"))
        query = query.alias(folded_actor=Lower("actor_id")).filter(
            Q(folded_actor__contains=caller.lower())
            | Q(
                actor_id__in=Subquery(
                    actors.filter(folded_name__contains=caller.lower()).values("business_id")
                )
            )
        )
    return query


def _filter_history(
    query: QuerySet[AiGenerationRow], alias: str, args: DjangoQueryArguments, search: str
) -> QuerySet[AiGenerationRow]:
    statuses = enums(args, "statuses", _STATUSES, multiple=True)
    if len(statuses) > len(_STATUSES):
        raise Problem(400, "INVALID_FILTER", "Too many generation status filters")
    if statuses:
        query = query.filter(status__in=statuses)
    if status := enums(args, "status", _STATUSES):
        query = query.filter(status=status[0])
    purposes = enums(args, "purpose", _PURPOSES, multiple=True)
    if purposes:
        query = query.filter(
            purpose__in=([*purposes, AGENT_PURPOSE] if "FAILURE_ANALYSIS" in purposes else purposes)
        )
    query = _filter_history_caller(query, alias, args)
    start, end = instant_filter(args, "fromAt"), instant_filter(args, "toAt")
    if start is not None and end is not None and start >= end:
        raise Problem(400, "INVALID_FILTER", "The model call date range must be increasing")
    if start is not None:
        query = query.filter(created_at__gte=start)
    if end is not None:
        query = query.filter(created_at__lt=end)
    low, high = _cost_micros(args, "costMin"), _cost_micros(args, "costMax")
    if low is not None and high is not None and low > high:
        raise Problem(400, "INVALID_FILTER", "The model call cost range must be increasing")
    if low is not None:
        query = query.filter(has_cost_micros=True, cost_micros__gte=low)
    if high is not None:
        query = query.filter(has_cost_micros=True, cost_micros__lte=high)
    if search:
        collation = "utf8mb4_0900_as_cs"
        needle = Lower(Collate(Value(search), collation))
        instant = Func(
            F("created_at"),
            Value("%Y-%m-%dT%H:%i:%s.%fZ"),
            function="DATE_FORMAT",
            output_field=CharField(),
        )
        purpose = Case(
            When(purpose=AGENT_PURPOSE, then=Value("FAILURE_ANALYSIS")),
            default=F("purpose"),
        )
        query = query.filter(
            Q(Contains(Lower(Collate(purpose, collation)), needle))
            | Q(Contains(Lower(Collate(F("status"), collation)), needle))
            | Q(Contains(Lower(Collate(instant, collation)), needle))
        )
    return query


def _history_items(
    settings: Settings,
    alias: str,
    workspace_id: str,
    rows: list[AiGenerationRow],
    task_ids: dict[str, str],
) -> list[dict[str, Any]]:
    actors = dict(
        EmployeeRow.objects.using(alias)
        .filter(
            business_id__in={
                row.actor_id
                for row in rows
                if row.purpose != AGENT_PURPOSE and not row.data.get("metadataExpiredAt")
            }
        )
        .values_list("business_id", "display_name")
    )
    providers = {
        row.business_id: row
        for row in AiProviderRow.objects.using(alias)
        .filter(
            workspace_id=workspace_id,
            business_id__in={
                row.provider_id
                for row in rows
                if row.purpose != AGENT_PURPOSE and not row.data.get("metadataExpiredAt")
            },
            enabled=True,
            deleted=False,
        )
        .only("business_id", "revision", "config")
    }
    payload = []
    for row in rows:
        provider = providers.get(row.provider_id)
        reveal = bool(
            provider is not None
            and provider.revision == row.data.get("providerRevision")
            and endpoint_allowed(settings, provider.config.get("baseURL"))
        )
        item = _record_response(row, reveal=reveal)
        if task_id := task_ids.get(row.business_id):
            item.update(purpose="FAILURE_ANALYSIS", taskId=task_id)
        elif row.purpose != AGENT_PURPOSE and not row.data.get("metadataExpiredAt"):
            item["actorId"] = row.actor_id
            if name := actors.get(row.actor_id):
                item["actorName"] = name
        payload.append(item)
    return payload


def _filter_period(
    query: QuerySet[AiGenerationRow], alias: str, args: DjangoQueryArguments
) -> QuerySet[AiGenerationRow]:
    period = _period(args)
    if period != "ALL":
        observed = database_utc(alias)
        query = query.filter(
            created_at__gte=_usage_buckets(period, observed)[0], created_at__lte=observed
        )
    return query


class GenerationHistory(NativeAPIView):
    """Read workspace generation history and billing metadata for the employee's own analysis tasks.

    Private conversation turns and task analysis output stay behind their own authorized entry points.
    """

    configuration: Settings | None = None
    lock_installation_on_read = True

    def get(self, request: Request, workspace_id: str, item_id: str | None = None) -> Response:
        """Return the current employee’s generation history in the authorized workspace."""
        assert self.configuration is not None
        authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args, "calls")
        alias = native_state(request).alias
        query = _generations(alias, workspace_id)
        task_ids: dict[str, str] = {}
        if item_id is not None:
            rows = [_generation(query, item_id)]
            total = 1
        else:
            query, tasks = _visible_history(
                alias, workspace_id, native_employee(request).business_id
            )
            query = _filter_history(query, alias, args, page.q)
            query = _filter_period(query, alias, args)
            total = query.count()
            offset = (page.page - 1) * page.size
            if offset >= total:
                return Response(page.result([], total))
            query = query.alias(
                input_tokens=Cast(KeyTextTransform("inputTokens", "data"), BigIntegerField()),
                output_tokens=Cast(KeyTextTransform("outputTokens", "data"), BigIntegerField()),
            )
            rows = list(query.order_by(*page.ordering())[offset : offset + page.size])
            task_ids = dict(
                tasks.filter(
                    analysis_attempt_id__in=[
                        row.business_id for row in rows if row.purpose == AGENT_PURPOSE
                    ]
                ).values_list("analysis_attempt_id", "business_id")
            )
        payload = _history_items(self.configuration, alias, workspace_id, rows, task_ids)
        return Response(payload[0] if item_id is not None else page.result(payload, total))


class GenerationUsage(NativeAPIView):
    """Sum known costs and token usage for the same visible history, without pagination."""

    lock_installation_on_read = True

    def get(self, request: Request, workspace_id: str) -> Response:
        """Authorize workspace viewing and return aggregated model usage."""
        authorize_workspace(request, workspace_id, Permission.VIEW)
        alias = native_state(request).alias
        args = DjangoQueryArguments(request.query_params)
        period = _period(args)
        observed = database_utc(alias)
        query, _ = _visible_history(alias, workspace_id, native_employee(request).business_id)
        query = _filter_history(query, alias, args, Page.read(args).q).filter(
            created_at__lte=observed
        )
        buckets = [] if period == "ALL" else _usage_buckets(period, observed)
        if buckets:
            query = query.filter(created_at__gte=buckets[0])
        truncate = (
            TruncMonth if period in {"ALL", "12M"} else TruncHour if period == "24H" else TruncDay
        )
        values = {
            row["bucket"]: row
            for row in query.order_by()
            .annotate(bucket=truncate("created_at"))
            .values("bucket")
            .annotate(
                known_cost=Sum("cost_micros", filter=Q(has_cost_micros=True), default=0),
                input_tokens=Sum(
                    Cast(KeyTextTransform("inputTokens", "data"), BigIntegerField()), default=0
                ),
                output_tokens=Sum(
                    Cast(KeyTextTransform("outputTokens", "data"), BigIntegerField()), default=0
                ),
            )
        }
        if period == "ALL":
            first = min(values, default=observed)
            months = (observed.year - first.year) * 12 + observed.month - first.month + 1
            buckets = _month_starts(observed, months)
        return Response(
            {
                "period": period,
                "points": [
                    {
                        "at": stamp(bucket),
                        "costUsd": values.get(bucket, {}).get("known_cost", 0) / 1_000_000,
                        "inputTokens": int(values.get(bucket, {}).get("input_tokens", 0)),
                        "outputTokens": int(values.get(bucket, {}).get("output_tokens", 0)),
                    }
                    for bucket in buckets
                ],
            }
        )


class _Review(RequestSerializer[dict[str, Any]]):
    decision = serializers.CharField(trim_whitespace=False)
    key = serializers.CharField(required=False, trim_whitespace=False)
    name = serializers.CharField(required=False, trim_whitespace=False)
    revision = serializers.IntegerField(required=False)


def _save(request: Request, workspace: WorkspaceRow, row: AiGenerationRow, action: str) -> None:
    row.updated_by = native_state(request).actor
    row.save(update_fields=["status", "data", "updated_by"])
    record_workspace_audit(request, workspace, action, row.business_id)


class GenerationCancel(NativeAPIView):
    """Record cancellation for an in-progress generation while retaining unconfirmed cost."""

    configuration: Settings | None = None
    body_limit = 128 * 1024

    def post(self, request: Request, workspace_id: str, item_id: str) -> Response:
        """Validate and cancel the selected generation within the current workspace."""
        assert self.configuration is not None
        self.require_no_body(request)
        workspace = authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        alias = native_state(request).alias
        row = _generation(_generations(alias, workspace_id), item_id)
        if row.status == "RUNNING":
            row.status = "CANCELLED"
            row.data = {**row.data, "errorCode": "AI_CANCELLED_UPSTREAM_UNKNOWN"}
            _save(request, workspace, row, "ai.cancelled")
        try:
            provider = enabled_model_provider(
                alias, workspace_id, row.provider_id, self.configuration
            )
            reveal = provider.revision == row.data.get("providerRevision")
        except Problem:
            reveal = False
        return Response(_record_response(row, reveal=reveal))


def _review_references(alias: str, workspace_id: str, output: dict[str, Any]) -> None:
    references = asset_references(output)
    versions = {
        identifier: (kind, status)
        for identifier, kind, status in ResourceVersionRow.objects.using(alias)
        .filter(
            workspace_id=workspace_id,
            resource__workspace_id=workspace_id,
            business_id__in={identifier for identifier, _ in references},
        )
        .values_list("business_id", "resource__kind", "resource__status")
    }
    for identifier, kind in references:
        actual = versions.get(identifier)
        if actual is None:
            raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
        if actual[0] != kind or actual[1] == "ARCHIVED":
            raise Problem(422, "INVALID_REFERENCE", "Referenced version is unavailable")


class GenerationReview(NativeAPIView):
    """Allow manual draft acceptance only when the current provider revision and references are valid."""

    configuration: Settings | None = None
    body_limit = 128 * 1024

    def post(self, request: Request, workspace_id: str, item_id: str) -> Response:
        """Validate the review action and update the selected generation outcome."""
        assert self.configuration is not None
        data = self.body(request, "GenerationReview", _Review)
        workspace = authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        alias = native_state(request).alias
        row = _generation(_generations(alias, workspace_id), item_id)
        provider = enabled_model_provider(alias, workspace_id, row.provider_id, self.configuration)
        if provider.revision != row.data.get("providerRevision"):
            raise Problem(409, "AI_PROVIDER_CHANGED", "Provider changed since generation")
        if row.status != "SUCCEEDED":
            raise Problem(
                409, "AI_REVIEW_STATE", "Only successful unreviewed output can be reviewed"
            )
        if data["decision"] == "REJECT":
            row.status = "REJECTED"
        else:
            if row.purpose != "CASE_DRAFT":
                raise Problem(
                    422,
                    "AI_ADVICE_ONLY",
                    "Analysis and boundary suggestions cannot be applied automatically",
                )
            output = row.data["output"]
            _review_references(alias, workspace_id, output)
            if resource_id := row.data.get("resourceId"):
                if data.get("revision") != row.data["revision"]:
                    raise Problem(
                        409, "STALE_REVISION", "Review must match the original candidate revision"
                    )
                draft = update_draft_resource(
                    request,
                    workspace,
                    resource_id,
                    data["revision"],
                    output,
                    self.configuration,
                )
                revision = draft.revision
            else:
                if not data.get("key") or not data.get("name"):
                    raise Problem(422, "AI_DRAFT_NAME_REQUIRED", "Provide a resource key and name")
                created = create_draft_resource(
                    request,
                    workspace,
                    {"kind": "CASE", "key": data["key"], "name": data["name"], "content": output},
                    self.configuration,
                )
                resource_id, revision = created.business_id, 1
            row.data = {
                **row.data,
                "resourceId": resource_id,
                "revision": revision,
                "resourceState": "DRAFT",
            }
            row.status = "REVIEWED"
        _save(request, workspace, row, "ai.reviewed")
        return Response(_record_response(row, reveal=True))


def ai_history_views(settings: Settings) -> dict[tuple[str, str], Callable[..., Response]]:
    """Register the generation history, usage, cancellation and review operations."""
    view = GenerationHistory.as_view(configuration=settings)
    return {
        ("ai-generations", "GET"): view,
        ("ai-generation", "GET"): view,
        ("ai-generation-usage", "GET"): GenerationUsage.as_view(),
        ("ai-cancel", "POST"): GenerationCancel.as_view(configuration=settings),
        ("ai-review", "POST"): GenerationReview.as_view(configuration=settings),
    }
