"""Workspace generation history pages in SQL by permission, purpose, state, and search.

Access barriers are revalidated on read.
"""

from collections.abc import Callable
from typing import Any

from django.db.models import CharField, F, Func, Q, QuerySet, Value
from django.db.models.functions import Collate, Lower
from django.db.models.lookups import Contains
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.ai.models import AiGenerationRow, AiProviderRow
from srv.ai.services.ai import AGENT_PURPOSE, generation_representation
from srv.ai.services.ai_endpoints import endpoint_allowed
from srv.ai.services.provider_orm import enabled_model_provider
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.resources.models import ResourceVersionRow
from srv.resources.native_drafts import create_draft_resource, update_draft_resource
from srv.resources.services.resource import asset_references
from srv.transport.native_control import DjangoQueryArguments, NativeAPIView, native_state
from srv.transport.pagination import Page, enums
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import authorize_workspace, record_workspace_audit

_STATUSES = {"RUNNING", "SUCCEEDED", "FAILED", "REVIEWED", "REJECTED", "CANCELLED"}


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


class GenerationHistory(NativeAPIView):
    """Read ordinary generation history for the current workspace.

    Private sessions stay behind their own authorized entry points.
    """

    configuration: Settings | None = None
    lock_installation_on_read = True

    def get(self, request: Request, workspace_id: str, item_id: str | None = None) -> Response:
        assert self.configuration is not None
        authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        statuses = enums(args, "status", _STATUSES)
        alias = native_state(request).alias
        query = _generations(alias, workspace_id)
        if item_id is not None:
            rows = [_generation(query, item_id)]
            total = 1
        else:
            if statuses:
                query = query.filter(status__in=statuses)
            if page.q:
                collation = "utf8mb4_0900_as_cs"
                needle = Lower(Collate(Value(page.q), collation))
                instant = Func(
                    F("created_at"),
                    Value("%Y-%m-%dT%H:%i:%s.%fZ"),
                    function="DATE_FORMAT",
                    output_field=CharField(),
                )
                query = query.filter(
                    Q(Contains(Lower(Collate(F("purpose"), collation)), needle))
                    | Q(Contains(Lower(Collate(F("status"), collation)), needle))
                    | Q(Contains(Lower(Collate(instant, collation)), needle))
                )
            total = query.count()
            offset = (page.page - 1) * page.size
            if offset >= total:
                return Response(page.result([], total))
            rows = list(query.order_by("business_id")[offset : offset + page.size])
        providers = {
            row.business_id: row
            for row in AiProviderRow.objects.using(alias)
            .filter(
                workspace_id=workspace_id,
                business_id__in={
                    row.provider_id for row in rows if not row.data.get("metadataExpiredAt")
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
                and endpoint_allowed(self.configuration, provider.config.get("baseURL"))
            )
            payload.append(_record_response(row, reveal=reveal))
        return Response(payload[0] if item_id is not None else page.result(payload, total))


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
        assert self.configuration is not None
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


class GenerationReview(NativeAPIView):
    """Allow manual draft acceptance only when the current provider revision and references are valid."""

    configuration: Settings | None = None
    body_limit = 128 * 1024

    def post(self, request: Request, workspace_id: str, item_id: str) -> Response:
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
    view = GenerationHistory.as_view(configuration=settings)
    return {
        ("ai-generations", "GET"): view,
        ("ai-generation", "GET"): view,
        ("ai-cancel", "POST"): GenerationCancel.as_view(configuration=settings),
        ("ai-review", "POST"): GenerationReview.as_view(configuration=settings),
    }
