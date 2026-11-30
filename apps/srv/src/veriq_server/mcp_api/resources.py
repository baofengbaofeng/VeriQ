"""面向模型的资产搜索、精确详情和版本查询，不把未获准的正文作为工具结果。"""

from urllib.parse import quote, urlencode

from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import WorkspaceScope
from ..contracts import _schema, canonical_bytes
from ..repositories.resource import ResourceRepository
from ..service import Problem
from ..services.ai import sanitize
from ..services.mcp_operations import BusinessOperation, EmployeeCall, JsonObject
from ..services.resource import draft_dto, resource_dto, version_dto
from ..services.resource_queries import (
    VERSION_OPTION_KINDS,
    ResourceFilters,
    list_resource_version_options,
    list_resources,
    list_resource_versions,
    resource_version,
)
from ..settings import Settings
from .queries import IDENTIFIER, INTEGER, KEY, PAGE_FIELDS, page_args, query_operation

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
_RESOURCE_PATHS = {
    "ELEMENT_CATALOG": "element-catalogs",
    "DATASET": "datasets",
    "FIXTURE": "fixtures",
    "ASSERTION_TEMPLATE": "assertion",
    "ENVIRONMENT": "environments",
    "FLOW": "flows",
    "CASE": "cases",
    "SUITE": "suites",
}
_DOCUMENT_LIMIT = 64 * 1024


async def _search(session: AsyncSession, _call: EmployeeCall, args: JsonObject) -> JsonObject:
    """复用资源目录 SQL，字段投影在工具层限定。"""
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
    """限定准确资源后查询当前工作区的已发布版本依赖方。"""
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
    """只读取版本元数据，完整文档需要显式请求指定版本。"""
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
    """涉及敏感类型、字段或超限正文时返回状态和稳定的编辑链接。"""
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
    """注册与 REST 对等的领域查询以及一个组合的精确资源详情工具。"""

    async def get_resource(
        session: AsyncSession, _call: EmployeeCall, args: JsonObject
    ) -> JsonObject:
        """根据所选视图返回头部、草稿修订或不可变版本，核对父资源。"""
        workspace, resource_id = args["workspaceId"], args["resourceId"]
        repo = ResourceRepository(session, WorkspaceScope(workspace))
        asset = await repo.resource(resource_id)
        view, version_id = args["view"], args.get("versionId")
        if (view == "VERSION") != (version_id is not None):
            raise Problem(400, "INVALID_ARGUMENTS", "versionId is required for VERSION only")
        if view == "METADATA":
            return resource_dto(asset)
        path = _RESOURCE_PATHS[asset.kind]
        query = urlencode({"workspaceId": workspace})
        url = f"{settings.public_url}/resources/{path}/{quote(resource_id, safe='')}?{query}"
        if view == "DRAFT":
            data = draft_dto(await repo.draft(resource_id))
        else:
            assert version_id is not None
            data = version_dto(await resource_version(repo, resource_id, version_id))
            data["versionId"] = data.pop("id")
        content = data.pop("content")
        return {**data, **_content_view(content, url)}

    return [
        query_operation(
            "listResources",
            _search,
            inputs={**PAGE_FIELDS, "kind": _KINDS, "status": _STATUS, "key": KEY},
            required=(),
            outputs=_HEADER,
            items=True,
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
        query_operation(
            "listVersions",
            _versions,
            inputs={**PAGE_FIELDS, "resourceId": IDENTIFIER},
            required=("resourceId",),
            outputs=_VERSION,
            items=True,
        ),
        query_operation(
            "listResourceVersionOptions",
            _version_options,
            inputs={
                **PAGE_FIELDS,
                "kind": {"type": "string", "enum": sorted(VERSION_OPTION_KINDS)},
                "resourceId": IDENTIFIER,
                "excludeArchived": {"type": "boolean"},
            },
            required=(),
            outputs={
                "id": IDENTIFIER,
                "resourceId": IDENTIFIER,
                "kind": _KINDS,
                "versionNo": INTEGER,
                "resourceName": _STRING,
                "resourceKey": KEY,
                "sha256": _STRING,
            },
            items=True,
        ),
        query_operation(
            "listDependents",
            _dependents,
            inputs={**PAGE_FIELDS, "resourceId": IDENTIFIER},
            required=("resourceId",),
            outputs=_HEADER,
            items=True,
        ),
    ]
