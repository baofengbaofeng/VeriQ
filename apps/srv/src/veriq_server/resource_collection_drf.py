"""在已授权范围内检索资源头，并为当前页查询不包含文档正文的草稿摘要。"""

from collections.abc import Callable
from typing import Any

from django.db.models import CharField, Count, F, Func, IntegerField, OuterRef, Q, Subquery, Value
from django.db.models.functions import Cast, Coalesce, Collate, Lower
from django.db.models.lookups import Contains
from rest_framework.request import Request
from rest_framework.response import Response

from .auth.authorization import Permission
from .control_orm import (
    EmployeeRow,
    ResourceDependencyRow,
    ResourceDraftRow,
    ResourceRow,
    ResourceVersionRow,
)
from .native_control import DjangoQueryArguments, NativeAPIView, native_state
from .pagination import Page, enums, text_filter
from .resource_drf import resource_metadata
from .service import stamp
from .services.resource_queries import VERSION_OPTION_KINDS, ResourceFilters
from .workspace_drf import authorize_workspace

_STATUSES = {"DRAFT", "PUBLISHED", "ARCHIVED"}
_SEARCH_COLLATION = "utf8mb4_0900_as_cs"


def _label(path: str) -> Func:
    value = Func(F("document_json"), Value(path), function="JSON_EXTRACT")
    return Func(value, function="JSON_UNQUOTE", output_field=CharField())


def _length(path: str) -> Func:
    return Func(
        F("document_json"), Value(path), function="JSON_LENGTH", output_field=IntegerField()
    )


def _datasets(alias: str, workspace_id: str, ids: list[str]) -> dict[str, dict[str, Any]]:
    latest = (
        ResourceRow.objects.using(alias)
        .filter(
            workspace_id=workspace_id,
            business_id=OuterRef("resource_id"),
            has_latest_version_id=True,
        )
        .values("latest_version_id")[:1]
    )
    published = (
        ResourceVersionRow.objects.using(alias)
        .filter(
            workspace_id=workspace_id,
            resource_id=OuterRef("resource_id"),
            business_id=OuterRef("latest"),
        )
        .values("draft_revision")[:1]
    )
    rows = (
        ResourceDraftRow.objects.using(alias)
        .filter(workspace_id=workspace_id, resource_id__in=ids)
        .alias(latest=Subquery(latest))
        .annotate(
            source_kind=_label("$.document.source.kind"),
            shape=_label("$.document.shape"),
            field_count=Coalesce(_length("$.document.fields"), _length("$.document.columns")),
            entry_count=Coalesce(_length("$.document.source.rows"), _length("$.document.rows")),
            published_revision=Subquery(published),
        )
        .values_list(
            "resource_id",
            "source_kind",
            "shape",
            "field_count",
            "entry_count",
            "revision",
            "updated_at",
            "published_revision",
        )
    )
    result = {}
    for identifier, source, shape, field_count, entry_count, revision, saved, baseline in rows:
        summary = {
            "format": f"{source or 'STATIC'}_{shape or 'TABLE'}",
            "fieldCount": field_count,
            "lastSavedAt": stamp(saved),
            "hasUnpublishedChanges": revision > (baseline if baseline is not None else 1),
        }
        if source != "HTTP":
            summary["entryCount"] = entry_count
        result[identifier] = summary
    return result


def _catalogs(alias: str, workspace_id: str, ids: list[str]) -> dict[str, dict[str, Any]]:
    references = dict(
        ResourceDependencyRow.objects.using(alias)
        .filter(
            workspace_id=workspace_id,
            dependency_version__workspace_id=workspace_id,
            version__workspace_id=workspace_id,
            dependency_version__resource_id__in=ids,
        )
        .values("dependency_version__resource_id")
        .annotate(source_count=Count("version__resource_id", distinct=True))
        .values_list("dependency_version__resource_id", "source_count")
    )
    editor = (
        EmployeeRow.objects.using(alias)
        .filter(business_id=OuterRef("last_editor_user_id"))
        .values("display_name")[:1]
    )
    rows = (
        ResourceDraftRow.objects.using(alias)
        .filter(workspace_id=workspace_id, resource_id__in=ids)
        .annotate(elements=Coalesce(_length("$.document.elements"), 0), editor=Subquery(editor))
        .filter(editor__isnull=False)
        .values_list("resource_id", "elements", "updated_at", "last_editor_user_id", "editor")
    )
    return {
        identifier: {
            "elementCount": elements,
            "referenceCount": references.get(identifier, 0),
            "lastSavedAt": stamp(saved),
            "lastModifiedBy": {"id": editor_id, "displayName": name},
        }
        for identifier, elements, saved, editor_id, name in rows
    }


class ResourceCollection(NativeAPIView):
    """用同一次查询快照授权、计数与定位页码，仅为已选资源计算摘要。"""

    def get(self, request: Request, workspace_id: str) -> Response:
        authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        filters = ResourceFilters(
            key=text_filter(args, "key", key=True),
            kinds=tuple(enums(args, "kind", VERSION_OPTION_KINDS)),
            statuses=tuple(enums(args, "status", _STATUSES)),
            excluded_kinds=tuple(enums(args, "excludeKind", VERSION_OPTION_KINDS, multiple=True)),
            excluded_statuses=tuple(enums(args, "excludeStatus", _STATUSES, multiple=True)),
        )
        alias = native_state(request).alias
        resources = ResourceRow.objects.using(alias).filter(workspace_id=workspace_id)
        if filters.key is not None:
            resources = resources.filter(key=filters.key)
        if filters.kinds:
            resources = resources.filter(kind__in=filters.kinds)
        if filters.statuses:
            resources = resources.filter(status__in=filters.statuses)
        if filters.excluded_kinds:
            resources = resources.exclude(kind__in=filters.excluded_kinds)
        if filters.excluded_statuses:
            resources = resources.exclude(status__in=filters.excluded_statuses)
        if page.q:
            pattern = Lower(Collate(Value(page.q), _SEARCH_COLLATION))
            key = Lower(Collate(Cast("key", CharField()), _SEARCH_COLLATION))
            name = Lower(Collate(F("name"), _SEARCH_COLLATION))
            resources = resources.filter(Q(Contains(key, pattern)) | Q(Contains(name, pattern)))
        count = resources.count()
        start = (page.page - 1) * page.size
        if start >= count:
            return Response(page.result([], count))
        rows = resources.order_by("key", "business_id")[start : start + page.size]
        items: list[dict[str, Any]] = [dict(resource_metadata(row)) for row in rows]
        ids = [item["id"] for item in items]
        if filters.kinds == ("DATASET",):
            label, summaries = "datasetSummary", _datasets(alias, workspace_id, ids)
        elif filters.kinds == ("ELEMENT_CATALOG",):
            label, summaries = "catalogSummary", _catalogs(alias, workspace_id, ids)
        else:
            return Response(page.result(items, count))
        for item in items:
            if item["id"] in summaries:
                item[label] = summaries[item["id"]]
        return Response(page.result(items, count))


def resource_collection_views() -> dict[tuple[str, str], Callable[..., Response]]:
    return {("resources", "GET"): ResourceCollection.as_view()}
