"""提供资源搜索、精确详情和版本查询，列表以资产或版本标识供后续选择，详情按敏感性和大小裁剪正文。"""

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
    """按与 REST 相同的工作区范围、精确条件和分页规则构造目录，分派层再裁剪工具清单公开的字段。"""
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
    """先确认目标资源在当前空间，再查询依赖其已发布版本的资源，计数及取页均限定于相同工作区。"""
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
    """确认父资源归属后只分页读取已发布版本的固定元数据，正文由明确指定版本的详情入口读取。"""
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
    """为已授权工具查询指定类型和父资源的版本选择项，保留排除归档与单资源摘要规则。"""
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
    """超限或含敏感配置的正文返回明确的省略状态和编辑链接，环境仅额外公开后续选择所需的角色键。"""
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
    """登记资源目录、版本选项和依赖方查询，并为同一个资源详情工具声明头部、草稿和已发布版本的视图。"""

    def get_resource(
        alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject
    ) -> JsonObject:
        """先校验工作区与父资源归属，再按选定视图读取头部、草稿或指定发布版本，正文统一应用大小和敏感限制。"""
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
