"""Page resource catalogs, dependencies, and publish records in the current workspace.

Employee HTTP and MCP share the same data scope.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Any

from django.db.models import (
    CharField,
    Count,
    Expression,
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
_SUITE_CASE_PLACEHOLDER = "00000000-0000-4000-8000-000000000000"


@dataclass(frozen=True)
class ResourceFilters:
    """Express exact filters on asset key, kind, and state with fixed fields.

    The list service applies these query conditions uniformly within the workspace scope.
    """

    key: str | None = None
    kinds: tuple[str, ...] = ()
    statuses: tuple[str, ...] = ()
    excluded_kinds: tuple[str, ...] = ()
    excluded_statuses: tuple[str, ...] = ()


VERSION_OPTION_KINDS = {
    "CASE",
    "ELEMENT_CATALOG",
    "ASSERTION",
    "DATASET",
    "FLOW",
    "FIXTURE",
    "SUITE",
    "ENVIRONMENT",
}
RESOURCE_STATUSES = {"DRAFT", "PUBLISHED", "ARCHIVED"}


def version_option_header(
    identifier: str, resource_id: str, kind: str, number: int, label: tuple[str, str]
) -> dict[str, Any]:
    """The selector uses stable version IDs and the current resource display name.

    The summary does not copy the body or interpret a version reference as the workspace's latest
    version.
    """
    return {
        "id": identifier,
        "resourceId": resource_id,
        "kind": kind,
        "versionNo": number,
        "resourceName": label[0],
        "resourceKey": label[1],
    }


def _label(path: str) -> Func:
    value = Func(F("document_json"), Value(path), function="JSON_EXTRACT")
    return Func(value, function="JSON_UNQUOTE", output_field=CharField())


def _length(path: str) -> Func:
    return Func(
        F("document_json"), Value(path), function="JSON_LENGTH", output_field=IntegerField()
    )


def _datasets(alias: str, workspace_id: str, ids: list[str]) -> dict[str, dict[str, Any]]:
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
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
    return _dataset_summaries(rows)


def _dataset_summaries(rows: Iterable[tuple[Any, ...]]) -> dict[str, dict[str, Any]]:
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


def _published_counts(
    alias: str, workspace_id: str, kind: str, version_ids: dict[str, str], count_path: str
) -> dict[tuple[str, str], tuple[int, int, datetime, int]]:
    """Match only the published revision pinned by each resource, even if a newer draft exists."""
    versions = workspace_versions(alias, workspace_id).filter(
        kind=kind, resource_id__in=version_ids, business_id__in=version_ids.values()
    )
    return {
        (resource_id, version_id): (revision, version_no, published_at, count)
        for resource_id, version_id, revision, version_no, published_at, count in versions.annotate(
            item_count=Coalesce(_length(count_path), 0)
        ).values_list(
            "resource_id",
            "business_id",
            "draft_revision",
            "version_no",
            "published_at",
            "item_count",
        )
    }


def _draft_counts(
    alias: str, workspace_id: str, resources: list[ResourceRow], suite: bool, count_path: str
) -> Iterable[tuple[str, int, datetime, int]]:
    """Exclude the empty case placeholder when counting entries in a saved suite draft."""
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.resources.models import ResourceDraftRow

    draft_count: Expression = Coalesce(_length(count_path), 0)
    if suite:
        # Empty suite templates hold an unselected pinned-version placeholder.
        placeholders = Func(
            F("document_json"),
            Value("all"),
            Value(_SUITE_CASE_PLACEHOLDER),
            Value(None),
            Value("$.document.cases[*].versionId"),
            function="JSON_SEARCH",
        )
        draft_count = draft_count - Coalesce(
            Func(placeholders, function="JSON_LENGTH", output_field=IntegerField()), 0
        )
    return (
        ResourceDraftRow.objects.using(alias)
        .filter(workspace_id=workspace_id, resource_id__in=[row.business_id for row in resources])
        .annotate(item_count=draft_count)
        .values_list("resource_id", "revision", "updated_at", "item_count")
    )


def _ordered_resource_summaries(
    alias: str, workspace_id: str, resources: list[ResourceRow], kind: str
) -> dict[str, dict[str, Any]]:
    """Project counts from the saved draft and the exact current published version of each case or suite."""
    suite = kind == "SUITE"
    count_path = "$.document.cases" if suite else "$.document.steps"
    version_ids = {
        row.business_id: row.latest_version_id for row in resources if row.has_latest_version_id
    }
    published = _published_counts(alias, workspace_id, kind, version_ids, count_path)
    drafts = _draft_counts(alias, workspace_id, resources, suite, count_path)
    summaries = {}
    for resource_id, revision, updated_at, count in drafts:
        latest = (
            published.get((resource_id, version_ids[resource_id]))
            if resource_id in version_ids
            else None
        )
        summaries[resource_id] = _ordered_summary(suite, revision, updated_at, count, latest)
    return summaries


def _ordered_summary(
    suite: bool,
    revision: int,
    updated_at: datetime,
    count: int,
    latest: tuple[int, int, datetime, int] | None,
) -> dict[str, Any]:
    """Distinguish the saved draft from the version currently offered for selection."""
    summary: dict[str, Any] = {
        ("draftCaseCount" if suite else "draftStepCount"): count,
        "draftUpdatedAt": stamp(updated_at),
        "hasUnpublishedChanges": revision > (latest[0] if latest else 1),
    }
    if latest:
        _, version_no, published_at, version_count = latest
        summary["latestPublishedVersion"] = {
            "versionNo": version_no,
            "publishedAt": stamp(published_at),
            ("caseCount" if suite else "stepCount"): version_count,
        }
    return summary


def catalog_summaries(alias: str, workspace_id: str, ids: list[str]) -> dict[str, dict[str, Any]]:
    """Count stored draft summaries and references from different source resources.

    The scope is the same workspace element catalog; no draft body is queried.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.accounts.models import EmployeeRow

    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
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
    """Create a resource query by authorized workspace ID.

    Details, reverse dependencies, and catalogs use the same scope predicate.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.resources.models import ResourceRow

    return ResourceRow.objects.using(alias).filter(workspace_id=workspace_id)


def get_workspace_resource(alias: str, workspace_id: str, resource_id: str) -> ResourceRow:
    """Find the resource by business ID only in the currently authorized workspace.

    Records in other workspaces count as missing.
    """
    resource = workspace_resources(alias, workspace_id).filter(business_id=resource_id).first()
    if resource is None:
        raise Problem(404, "RESOURCE_NOT_FOUND", "Resource not found")
    return resource


def get_workspace_draft(alias: str, workspace_id: str, resource_id: str) -> ResourceDraftRow:
    """Read the current editable draft under one explicit workspace and parent resource.

    The caller checks parent ownership in the same transaction.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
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
    """Limit published versions by workspace including resources and dependencies.

    Exact reads are further matched by parent resource by the caller.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.resources.models import ResourceVersionRow

    return ResourceVersionRow.objects.using(alias).filter(workspace_id=workspace_id)


def get_workspace_version(
    alias: str, workspace_id: str, resource_id: str, version_id: str
) -> ResourceVersionRow:
    """Return the published record only when workspace, parent resource, and immutable version all match.

    Version IDs borrowed from other resources are rejected.
    """
    row = (
        workspace_versions(alias, workspace_id)
        .filter(resource_id=resource_id, business_id=version_id)
        .first()
    )
    if row is None:
        raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
    return row


def resource_metadata(resource: ResourceRow) -> dict[str, str]:
    """Export the current resource header's published version pointer and public metadata.

    Internal fields such as the creation idempotency key and request digest are hidden.
    """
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
    """Build the edit view from the current draft's editable content, revision, and update time.

    Compute a comparable digest from the same document.
    """
    return {
        "resourceId": row.resource_id,
        "revision": row.revision,
        "content": row.document_json,
        "updatedAt": stamp(row.updated_at),
        "documentHash": document_hash(row.document_json),
    }


def resource_version_representation(version: ResourceVersionRow) -> dict[str, Any]:
    """Export the immutable published version's public metadata and frozen body.

    It is provided to callers that verified the parent resource in the same transaction.
    """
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


def _filter_resources(
    resources: QuerySet[ResourceRow], filters: ResourceFilters
) -> QuerySet[ResourceRow]:
    """Filter within the authorized catalog or its dependency subset before counting and paging."""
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
    return resources


def list_resources(
    alias: str,
    workspace_id: str,
    page: Page,
    filters: ResourceFilters,
    *,
    summaries: bool = False,
) -> dict[str, Any]:
    """Compute the resource catalog and a stable page by space, kind, state, and literal keyword.

    Draft summaries may attach to the current page without reading bodies.
    """
    resources = workspace_resources(alias, workspace_id)
    resources = _filter_resources(resources, filters)
    return _resource_page(alias, workspace_id, resources, page, filters.kinds if summaries else ())


def _resource_page(
    alias: str,
    workspace_id: str,
    resources: QuerySet[ResourceRow],
    page: Page,
    summary_kinds: tuple[str, ...] = (),
) -> dict[str, Any]:
    if any(term.lstrip("-") in {"draft_time", "version_number"} for term in page.sort):
        # Load ORM-dependent code only after Django has populated the app registry.
        # pylint: disable-next=import-outside-toplevel
        from srv.resources.models import ResourceDraftRow, ResourceVersionRow

        drafts = ResourceDraftRow.objects.using(alias).filter(
            workspace_id=workspace_id, resource_id=OuterRef("business_id")
        )
        versions = ResourceVersionRow.objects.using(alias).filter(
            workspace_id=workspace_id, business_id=OuterRef("latest_version_id")
        )
        resources = resources.alias(
            draft_time=Subquery(drafts.values("updated_at")[:1]),
            version_number=Subquery(versions.values("version_no")[:1]),
        )
    query = _search_resources(resources, page.q).order_by(*page.ordering())
    rows, count = _page(query, page)
    items: list[dict[str, Any]] = [dict(resource_metadata(row)) for row in rows]
    ids = [item["id"] for item in items]
    if ids:
        if summary_kinds == ("DATASET",):
            _add_summaries(items, "datasetSummary", _datasets(alias, workspace_id, ids))
        elif summary_kinds == ("ELEMENT_CATALOG",):
            _add_summaries(items, "catalogSummary", catalog_summaries(alias, workspace_id, ids))
        elif summary_kinds in (("CASE",), ("SUITE",)):
            kind = summary_kinds[0]
            _add_summaries(
                items,
                "suiteSummary" if kind == "SUITE" else "caseSummary",
                _ordered_resource_summaries(alias, workspace_id, rows, kind),
            )
    return page.result(items, count)


def _add_summaries(
    items: list[dict[str, Any]], label: str, summaries: dict[str, dict[str, Any]]
) -> None:
    for item in items:
        if item["id"] in summaries:
            item[label] = summaries[item["id"]]


def list_resource_dependents(
    alias: str,
    workspace_id: str,
    resource_id: str,
    page: Page,
    *,
    filters: ResourceFilters = ResourceFilters(),
) -> dict[str, Any]:
    """Reverse-look up dependents from all published versions of the target resource in this workspace.

    Resources outside the space are kept out of search and paging results.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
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
    resources = _filter_resources(resources, filters)
    return _resource_page(alias, workspace_id, resources, page)


def list_resource_versions(
    alias: str, workspace_id: str, resource_id: str, page: Page, *, include_content: bool
) -> dict[str, Any]:
    """Search and page version numbers and business IDs for the specified resource in this workspace.

    Tool summaries query only fixed metadata columns and skip bodies.
    """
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
    """The published option's version row and its linked parent resource must share one workspace."""
    return workspace_versions(alias, workspace_id).filter(resource__workspace_id=workspace_id)


# MCP and HTTP version selectors use these named paging and filtering options.
# pylint: disable-next=too-many-arguments
def list_resource_version_options(
    alias: str,
    workspace_id: str,
    page: Page,
    *,
    kinds: tuple[str, ...] = (),
    resource_id: str | None = None,
    exclude_archived: bool = False,
) -> dict[str, Any]:
    """Filter version options by current workspace and parent resource scope.

    Stable paging applies, and summaries attach only when filtering by an exact parent resource.
    """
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
    return page.result(_option_items(rows, resource_id), total)


def _option_items(rows: Iterable[tuple[Any, ...]], resource_id: str | None) -> list[dict[str, Any]]:
    items = []
    for identifier, owner, kind, number, name, key, sha in rows:
        item = version_option_header(identifier, owner, kind, number, (name, key))
        if resource_id:
            item["sha256"] = sha
        items.append(item)
    return items
