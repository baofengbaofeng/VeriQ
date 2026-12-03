"""在当前工作区对资源目录、依赖与发布记录查询取页，供员工 HTTP 和 MCP 共享同一数据范围。"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from django.db.models import (
    CharField,
    Count,
    F,
    Func,
    IntegerField,
    OuterRef,
    Q,
    QuerySet,
    Subquery,
    Value,
)
from django.db.models.functions import Cast, Coalesce, Collate, Lower
from django.db.models.lookups import Contains

from srv.core.clock import stamp
from srv.core.problem import Problem
from srv.resources.services.resource import document_hash
from srv.transport.pagination import Page

if TYPE_CHECKING:
    from srv.resources.models import ResourceDraftRow, ResourceRow, ResourceVersionRow

_SEARCH_COLLATION = "utf8mb4_0900_as_cs"


@dataclass(frozen=True)
class ResourceFilters:
    """用固定字段表达资产键、类型与状态的精确筛选，列表服务根据工作区范围统一应用这些查询条件。"""

    key: str | None = None
    kinds: tuple[str, ...] = ()
    statuses: tuple[str, ...] = ()
    excluded_kinds: tuple[str, ...] = ()
    excluded_statuses: tuple[str, ...] = ()


VERSION_OPTION_KINDS = {
    "CASE",
    "ELEMENT_CATALOG",
    "ASSERTION_TEMPLATE",
    "DATASET",
    "FLOW",
    "FIXTURE",
    "SUITE",
    "ENVIRONMENT",
}


def version_option_header(
    identifier: str, resource_id: str, kind: str, number: int, name: str, key: str
) -> dict[str, Any]:
    """选择器使用稳定版本标识和当前资源显示名，摘要不复制正文或把版本引用解释成工作区最新版本。"""
    return {
        "id": identifier,
        "resourceId": resource_id,
        "kind": kind,
        "versionNo": number,
        "resourceName": name,
        "resourceKey": key,
    }


def _label(path: str) -> Func:
    value = Func(F("document_json"), Value(path), function="JSON_EXTRACT")
    return Func(value, function="JSON_UNQUOTE", output_field=CharField())


def _length(path: str) -> Func:
    return Func(
        F("document_json"), Value(path), function="JSON_LENGTH", output_field=IntegerField()
    )


def _datasets(alias: str, workspace_id: str, ids: list[str]) -> dict[str, dict[str, Any]]:
    from srv.resources.models import ResourceDraftRow, ResourceRow, ResourceVersionRow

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


def catalog_summaries(alias: str, workspace_id: str, ids: list[str]) -> dict[str, dict[str, Any]]:
    """计算同工作区元素目录的已存草稿摘要与不同来源资源的引用数，不查询任何草稿正文。"""
    from srv.accounts.models import EmployeeRow
    from srv.resources.models import ResourceDependencyRow, ResourceDraftRow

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


def workspace_resources(alias: str, workspace_id: str) -> QuerySet[ResourceRow]:
    """按已授权的工作区编号创建资源查询，供详情、反向依赖和目录使用相同的范围谓词。"""
    from srv.resources.models import ResourceRow

    return ResourceRow.objects.using(alias).filter(workspace_id=workspace_id)


def get_workspace_resource(alias: str, workspace_id: str, resource_id: str) -> ResourceRow:
    """仅在当前已获授权的工作区按业务编号查找资源，其他工作区记录等同于缺失。"""
    resource = workspace_resources(alias, workspace_id).filter(business_id=resource_id).first()
    if resource is None:
        raise Problem(404, "RESOURCE_NOT_FOUND", "Resource not found")
    return resource


def get_workspace_draft(alias: str, workspace_id: str, resource_id: str) -> ResourceDraftRow:
    """在一个明确工作区及父资源下读取当前可编辑草稿，父资源归属由调用方在同一事务内核对。"""
    from srv.resources.models import ResourceDraftRow

    row = (
        ResourceDraftRow.objects.using(alias)
        .filter(workspace_id=workspace_id, resource_id=resource_id)
        .first()
    )
    if row is None:
        raise Problem(404, "DRAFT_NOT_FOUND", "Draft not found")
    return row


def workspace_versions(alias: str, workspace_id: str) -> QuerySet[ResourceVersionRow]:
    """按包含资源和依赖的工作区限定已发布版本，精确读取时由调用方进一步按父资源匹配。"""
    from srv.resources.models import ResourceVersionRow

    return ResourceVersionRow.objects.using(alias).filter(workspace_id=workspace_id)


def get_workspace_version(
    alias: str, workspace_id: str, resource_id: str, version_id: str
) -> ResourceVersionRow:
    """工作区、父资源和不可变版本三者同时匹配时返回已发布记录，拒绝借用其他资源的版本编号。"""
    row = (
        workspace_versions(alias, workspace_id)
        .filter(resource_id=resource_id, business_id=version_id)
        .first()
    )
    if row is None:
        raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
    return row


def resource_metadata(resource: ResourceRow) -> dict[str, str]:
    """导出当前资源头的已发布版本指针和公开元数据，隐藏创建幂等键和请求摘要等内部字段。"""
    result = {
        "id": resource.business_id,
        "workspaceId": resource.workspace_id,
        "kind": resource.kind,
        "key": resource.key,
        "name": resource.name,
        "status": resource.status,
    }
    if resource.has_latest_version_id:
        result["latestVersionId"] = resource.latest_version_id
    return result


def draft_representation(row: ResourceDraftRow) -> dict[str, Any]:
    """以当前草稿的可编辑内容、修订和更新时间构造编辑视图，并按同一个文档计算可比对的摘要。"""
    return {
        "resourceId": row.resource_id,
        "revision": row.revision,
        "content": row.document_json,
        "updatedAt": stamp(row.updated_at),
        "documentHash": document_hash(row.document_json),
    }


def resource_version_representation(version: ResourceVersionRow) -> dict[str, Any]:
    """导出不可变发布版本的公开元数据和冻结正文，提供给在同一事务内验证过父资源的调用方。"""
    return {
        "id": version.business_id,
        "resourceId": version.resource_id,
        "workspaceId": version.workspace_id,
        "versionNo": version.version_no,
        "schemaVersion": "1.0",
        "sha256": version.sha256,
        "content": version.document_json,
        "publishedAt": stamp(version.published_at),
    }


def _page[Row](query: QuerySet[Any, Row], page: Page) -> tuple[list[Row], int]:
    count = query.count()
    start = (page.page - 1) * page.size
    return (list(query[start : start + page.size]) if start < count else []), count


def _search_resources(query: QuerySet[ResourceRow], term: str) -> QuerySet[ResourceRow]:
    if not term:
        return query
    pattern = Lower(Collate(Value(term), _SEARCH_COLLATION))
    key = Lower(Collate(Cast("key", CharField()), _SEARCH_COLLATION))
    name = Lower(Collate(F("name"), _SEARCH_COLLATION))
    return query.filter(Q(Contains(key, pattern)) | Q(Contains(name, pattern)))


def list_resources(
    alias: str,
    workspace_id: str,
    page: Page,
    filters: ResourceFilters,
    *,
    summaries: bool = False,
) -> dict[str, Any]:
    """按空间、类型、状态和字面关键词计算资源目录及稳定页，可为当前页附加草稿汇总而不读取正文。"""
    resources = workspace_resources(alias, workspace_id)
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
    return _resource_page(alias, workspace_id, resources, page, filters.kinds if summaries else ())


def _resource_page(
    alias: str,
    workspace_id: str,
    resources: QuerySet[ResourceRow],
    page: Page,
    summary_kinds: tuple[str, ...] = (),
) -> dict[str, Any]:
    query = _search_resources(resources, page.q).order_by("key", "business_id")
    rows, count = _page(query, page)
    items: list[dict[str, Any]] = [dict(resource_metadata(row)) for row in rows]
    ids = [item["id"] for item in items]
    if ids:
        if summary_kinds == ("DATASET",):
            _add_summaries(items, "datasetSummary", _datasets(alias, workspace_id, ids))
        elif summary_kinds == ("ELEMENT_CATALOG",):
            _add_summaries(items, "catalogSummary", catalog_summaries(alias, workspace_id, ids))
    return page.result(items, count)


def _add_summaries(
    items: list[dict[str, Any]], label: str, summaries: dict[str, dict[str, Any]]
) -> None:
    for item in items:
        if item["id"] in summaries:
            item[label] = summaries[item["id"]]


def list_resource_dependents(
    alias: str, workspace_id: str, resource_id: str, page: Page
) -> dict[str, Any]:
    """以本工作区目标资源的全部发布版本反查依赖方，避免在搜索和分页结果中显示空间外的资源。"""
    from srv.resources.models import ResourceDependencyRow

    versions = workspace_versions(alias, workspace_id)
    targets = versions.filter(resource_id=resource_id).values("business_id")
    source_versions = (
        ResourceDependencyRow.objects.using(alias)
        .filter(workspace_id=workspace_id, dependency_version_id__in=Subquery(targets))
        .values("version_id")
    )
    source_resources = versions.filter(business_id__in=Subquery(source_versions)).values(
        "resource_id"
    )
    resources = workspace_resources(alias, workspace_id).filter(
        business_id__in=Subquery(source_resources)
    )
    return _resource_page(alias, workspace_id, resources, page)


def list_resource_versions(
    alias: str, workspace_id: str, resource_id: str, page: Page, *, include_content: bool
) -> dict[str, Any]:
    """对本工作区指定资源的版本号和业务标识搜索分页，工具摘要只查固定元数据列且跳过正文。"""
    versions = workspace_versions(alias, workspace_id).filter(resource_id=resource_id)
    versions = _search_versions(versions, page.q, "business_id", "version_no").order_by(
        "version_no"
    )
    if include_content:
        rows, total = _page(versions, page)
        return page.result([resource_version_representation(row) for row in rows], total)
    headers, total = _page(
        versions.values_list("business_id", "resource_id", "version_no", "sha256", "published_at"),
        page,
    )
    return page.result(
        [
            {
                "versionId": identifier,
                "resourceId": parent,
                "versionNo": number,
                "sha256": digest,
                "publishedAt": stamp(published),
            }
            for identifier, parent, number, digest, published in headers
        ],
        total,
    )


def _search_versions(
    query: QuerySet[ResourceVersionRow], term: str, *fields: str
) -> QuerySet[ResourceVersionRow]:
    if not term:
        return query
    aliases = {
        f"search_value_{index}": Lower(Cast(field, CharField()))
        for index, field in enumerate(fields)
    }
    matches = Q()
    for expression in aliases:
        matches |= Q(**{f"{expression}__contains": term.lower()})
    return query.alias(**aliases).filter(matches)


def workspace_version_options(alias: str, workspace_id: str) -> QuerySet[ResourceVersionRow]:
    """已发布选项的版本行与其外键关联的父资源均需位于同一个已获授权的工作区。"""
    return workspace_versions(alias, workspace_id).filter(resource__workspace_id=workspace_id)


def list_resource_version_options(
    alias: str,
    workspace_id: str,
    page: Page,
    *,
    kinds: tuple[str, ...] = (),
    resource_id: str | None = None,
    exclude_archived: bool = False,
) -> dict[str, Any]:
    """以当前工作区和父资源范围筛选版本选择项，使用稳定分页且仅在精确父资源筛选时附带摘要。"""
    versions = workspace_version_options(alias, workspace_id)
    if resource_id:
        versions = versions.filter(resource_id=resource_id.lower())
    if kinds:
        versions = versions.filter(kind__in=kinds)
    if exclude_archived:
        versions = versions.exclude(resource__status="ARCHIVED")
    versions = _search_versions(
        versions, page.q, "business_id", "kind", "version_no", "resource__name", "resource__key"
    )
    rows, total = _page(
        versions.order_by("resource__key", "version_no", "business_id").values_list(
            "business_id",
            "resource_id",
            "kind",
            "version_no",
            "resource__name",
            "resource__key",
            "sha256",
        ),
        page,
    )
    items = []
    for identifier, owner, kind, number, name, key, sha in rows:
        item = version_option_header(identifier, owner, kind, number, name, key)
        if resource_id:
            item["sha256"] = sha
        items.append(item)
    return page.result(items, total)
