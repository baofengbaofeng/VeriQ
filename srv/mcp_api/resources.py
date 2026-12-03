"""Provide resource search, exact details, and version queries.

Lists expose asset or version IDs for later selection; details trim bodies by sensitivity and size.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from srv.core.contracts import _schema, canonical_bytes
from srv.core.problem import Problem
from srv.ai.services.output_policy import sanitize
from srv.mcp_api.operations import JsonObject, OrmReadOperation
from srv.mcp_api.asset_operations import resource_editor_url
from srv.config.settings import Settings
from srv.mcp_api.queries import (
    IDENTIFIER,
    INTEGER,
    KEY,
    PAGE_FIELDS,
    page_args,
    orm_query_operation,
)

if TYPE_CHECKING:
    from srv.workspaces.models import WorkspaceRow

_STRING = {"type": "string"}
_KINDS = _schema()["$defs"]["ResourceKind"]
_STATUS = {"type": "string", "enum": ["DRAFT", "PUBLISHED", "ARCHIVED"]}
_HEADER = {
    "id": IDENTIFIER,
    "kind": _KINDS,
    "key": KEY,
    "name": _STRING,
    "status": _STATUS,
    "latestVersionId": IDENTIFIER,
}
_VERSION = {
    "versionId": IDENTIFIER,
    "resourceId": IDENTIFIER,
    "versionNo": INTEGER,
    "sha256": _STRING,
    "publishedAt": _STRING,
}
_DOCUMENT_LIMIT = 64 * 1024


def _search(alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject) -> JsonObject:
    """Build the catalog with the same workspace scope, exact conditions, and paging as REST.

    The dispatch layer then trims fields exposed by the tool manifest.
    """
    from srv.resources.services.resource_queries import ResourceFilters, list_resources

    return list_resources(
        alias,
        workspace.business_id,
        page_args(args),
        ResourceFilters(
            key=args.get("key"),
            kinds=(args["kind"],) if "kind" in args else (),
            statuses=(args["status"],) if "status" in args else (),
        ),
    )


def _dependents(
    alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject
) -> JsonObject:
    """First confirm the target resource is in the current space.

    Resources depending on its published versions are then queried; counting and paging stay within
    the same workspace.
    """
    from srv.resources.services.resource_queries import (
        get_workspace_resource,
        list_resource_dependents,
    )

    workspace_id, resource_id = workspace.business_id, args["resourceId"]
    get_workspace_resource(alias, workspace_id, resource_id)
    return list_resource_dependents(alias, workspace_id, resource_id, page_args(args))


def _versions(
    alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject
) -> JsonObject:
    """After confirming parent resource ownership, page only fixed published version metadata.

    Bodies are read through the detail entry point for an explicitly specified version.
    """
    from srv.resources.services.resource_queries import (
        get_workspace_resource,
        list_resource_versions,
    )

    workspace_id, resource_id = workspace.business_id, args["resourceId"]
    get_workspace_resource(alias, workspace_id, resource_id)
    return list_resource_versions(
        alias, workspace_id, resource_id, page_args(args), include_content=False
    )


def _version_options(
    alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject
) -> JsonObject:
    """Query version options for the given kind and parent resource for an authorized tool.

    The archived-exclusion and single-resource summary rules are preserved.
    """
    from srv.resources.services.resource_queries import list_resource_version_options

    return list_resource_version_options(
        alias,
        workspace.business_id,
        page_args(args),
        kinds=(args["kind"],) if "kind" in args else (),
        resource_id=args.get("resourceId"),
        exclude_archived=args.get("excludeArchived", False),
    )


def _content_view(content: JsonObject, url: str) -> JsonObject:
    """An oversized or sensitive body returns an explicit omission state and edit link.

    Environments additionally expose only the role keys needed for later selection.
    """
    if len(canonical_bytes(content)) > _DOCUMENT_LIMIT:
        return {"contentStatus": "OMITTED_SIZE", "resourceUrl": url}
    doc = content["document"]
    if content["kind"] in {"ENVIRONMENT", "FIXTURE"} or (
        doc.get("source", {}).get("kind") == "HTTP"
    ):
        result: JsonObject = {"contentStatus": "OMITTED_SENSITIVE", "resourceUrl": url}
        if content["kind"] == "ENVIRONMENT":
            result["roleKeys"] = [role["roleKey"] for role in doc.get("roles", [])]
        return result
    if sanitize(content) != content:
        return {"contentStatus": "OMITTED_SENSITIVE", "resourceUrl": url}
    return {"contentStatus": "AVAILABLE", "content": content}


def resource_operations(settings: Settings) -> list[OrmReadOperation]:
    """Register the resource catalog, version options, and dependent queries.

    The same resource detail tool declares views for header, draft, and published version.
    """

    def get_resource(
        alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject
    ) -> JsonObject:
        """First validate workspace and parent resource ownership.

        The selected view reads the header, draft, or specified published version; size and
        sensitivity limits apply uniformly to bodies.
        """
        from srv.resources.services.resource_queries import (
            draft_representation,
            get_workspace_draft,
            get_workspace_resource,
            get_workspace_version,
            resource_metadata,
            resource_version_representation,
        )

        workspace_id, resource_id = workspace.business_id, args["resourceId"]
        asset = get_workspace_resource(alias, workspace_id, resource_id)
        view, version_id = args["view"], args.get("versionId")
        if (view == "VERSION") != (version_id is not None):
            raise Problem(400, "INVALID_ARGUMENTS", "versionId is required for VERSION only")
        if view == "METADATA":
            return resource_metadata(asset)
        url = resource_editor_url(settings, workspace_id, asset.kind, resource_id)
        if view == "DRAFT":
            data = draft_representation(get_workspace_draft(alias, workspace_id, resource_id))
        else:
            assert version_id is not None
            data = resource_version_representation(
                get_workspace_version(alias, workspace_id, resource_id, version_id)
            )
            data["versionId"] = data.pop("id")
        content = data.pop("content")
        return {**data, **_content_view(content, url)}

    return [
        orm_query_operation(
            "listResources",
            _search,
            paginated=True,
            inputs={**PAGE_FIELDS, "kind": _KINDS, "status": _STATUS, "key": KEY},
            outputs=_HEADER,
        ),
        orm_query_operation(
            "getResource",
            get_resource,
            inputs={
                "resourceId": IDENTIFIER,
                "versionId": IDENTIFIER,
                "view": {
                    "type": "string",
                    "enum": ["METADATA", "DRAFT", "VERSION"],
                },
            },
            required=("resourceId", "view"),
            outputs={
                **_HEADER,
                **_VERSION,
                "revision": INTEGER,
                "documentHash": _STRING,
                "content": {"type": "object"},
                "contentStatus": _STRING,
                "resourceUrl": _STRING,
                "roleKeys": {"type": "array", "items": _STRING},
            },
        ),
        orm_query_operation(
            "listVersions",
            _versions,
            paginated=True,
            inputs={**PAGE_FIELDS, "resourceId": IDENTIFIER},
            required=("resourceId",),
            outputs=_VERSION,
        ),
        orm_query_operation(
            "listResourceVersionOptions",
            _version_options,
            paginated=True,
            inputs={
                **PAGE_FIELDS,
                "kind": {"type": "string", "enum": sorted(_KINDS["enum"])},
                "resourceId": IDENTIFIER,
                "excludeArchived": {"type": "boolean"},
            },
            outputs={
                "id": IDENTIFIER,
                "resourceId": IDENTIFIER,
                "kind": _KINDS,
                "versionNo": INTEGER,
                "resourceName": _STRING,
                "resourceKey": KEY,
                "sha256": _STRING,
            },
        ),
        orm_query_operation(
            "listDependents",
            _dependents,
            paginated=True,
            inputs={**PAGE_FIELDS, "resourceId": IDENTIFIER},
            required=("resourceId",),
            outputs=_HEADER,
        ),
    ]
