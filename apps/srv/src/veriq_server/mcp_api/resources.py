"""提供资源搜索、精确详情和版本查询，列表以资产或版本标识供后续选择，详情按敏感性和大小裁剪正文。"""

from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import WorkspaceScope
from ..contracts import _schema, canonical_bytes
from ..repositories.resource import ResourceRepository
from ..service import Problem
from ..services.ai import sanitize
from ..services.mcp_operations import BusinessOperation, EmployeeCall, JsonObject
from ..services.resource import draft_dto, resource_dto, version_dto
from ..services.mcp_asset_operations import resource_editor_url
from ..services.resource_queries import (
    VERSION_OPTION_KINDS,
    ResourceFilters,
    list_resource_version_options,
    list_resources,
    list_resource_versions,
    resource_version,
)
from ..settings import Settings
from .queries import (
    IDENTIFIER,
    INTEGER,
    KEY,
    PAGE_FIELDS,
    page_args,
    paginated_query_operation,
    query_operation,
)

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


async def _search(session: AsyncSession, _call: EmployeeCall, args: JsonObject) -> JsonObject:
    """复用资源目录 SQL 的工作区范围、精确条件和分页规则，工具分派层再执行清单约束的字段投影。"""
    workspace = args["workspaceId"]
    return await list_resources(
        session,
        ResourceRepository(session, WorkspaceScope(workspace)),
        workspace,
        page_args(args),
        ResourceFilters(
            key=args.get("key"),
            kinds=(args["kind"],) if "kind" in args else (),
            statuses=(args["status"],) if "status" in args else (),
        ),
    )


async def _dependents(session: AsyncSession, _call: EmployeeCall, args: JsonObject) -> JsonObject:
    """先在当前工作区确认目标资源存在，再分页查询依赖其已发布版本的资产，保证依赖边与列表同域。"""
    workspace = args["workspaceId"]
    repo = ResourceRepository(session, WorkspaceScope(workspace))
    await repo.resource(args["resourceId"])
    return await list_resources(
        session,
        repo,
        workspace,
        page_args(args),
        ResourceFilters(),
        dependent_of=args["resourceId"],
    )


async def _versions(session: AsyncSession, _call: EmployeeCall, args: JsonObject) -> JsonObject:
    """确认父资源属于当前工作区后，只查询已发布版本的元数据，正文需通过明确版本的详情视图读取。"""
    workspace, resource_id = args["workspaceId"], args["resourceId"]
    await ResourceRepository(session, WorkspaceScope(workspace)).resource(resource_id)
    return await list_resource_versions(
        session, workspace, resource_id, page_args(args), include_content=False
    )


async def _version_options(
    session: AsyncSession, _call: EmployeeCall, args: JsonObject
) -> JsonObject:
    return await list_resource_version_options(
        session,
        args["workspaceId"],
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


def resource_operations(settings: Settings) -> list[BusinessOperation]:
    """登记资源目录、版本选项和依赖方查询，并为同一个资源详情工具声明头部、草稿和已发布版本的视图。"""

    async def get_resource(
        session: AsyncSession, _call: EmployeeCall, args: JsonObject
    ) -> JsonObject:
        """先校验工作区与父资源归属，再按选定视图读取头部、草稿或指定发布版本，正文统一应用大小和敏感限制。"""
        workspace, resource_id = args["workspaceId"], args["resourceId"]
        repo = ResourceRepository(session, WorkspaceScope(workspace))
        asset = await repo.resource(resource_id)
        view, version_id = args["view"], args.get("versionId")
        if (view == "VERSION") != (version_id is not None):
            raise Problem(400, "INVALID_ARGUMENTS", "versionId is required for VERSION only")
        if view == "METADATA":
            return resource_dto(asset)
        url = resource_editor_url(settings, workspace, asset.kind, resource_id)
        if view == "DRAFT":
            data = draft_dto(await repo.draft(resource_id))
        else:
            assert version_id is not None
            data = version_dto(await resource_version(repo, resource_id, version_id))
            data["versionId"] = data.pop("id")
        content = data.pop("content")
        return {**data, **_content_view(content, url)}

    return [
        paginated_query_operation(
            "listResources",
            _search,
            inputs={**PAGE_FIELDS, "kind": _KINDS, "status": _STATUS, "key": KEY},
            outputs=_HEADER,
        ),
        query_operation(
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
        paginated_query_operation(
            "listVersions",
            _versions,
            inputs={**PAGE_FIELDS, "resourceId": IDENTIFIER},
            required=("resourceId",),
            outputs=_VERSION,
        ),
        paginated_query_operation(
            "listResourceVersionOptions",
            _version_options,
            inputs={
                **PAGE_FIELDS,
                "kind": {"type": "string", "enum": sorted(VERSION_OPTION_KINDS)},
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
        paginated_query_operation(
            "listDependents",
            _dependents,
            inputs={**PAGE_FIELDS, "resourceId": IDENTIFIER},
            required=("resourceId",),
            outputs=_HEADER,
        ),
    ]
