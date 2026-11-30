"""面向 REST 和 MCP 的资源列表及准确版本查询，调用前由入口复核工作区查看权限。"""

from dataclasses import dataclass
from typing import Any

from sqlalchemy import and_, func, literal, or_, select
from sqlalchemy.dialects.mysql import CHAR
from sqlalchemy.ext.asyncio import AsyncSession

from ..db import Resource, ResourceDependency, ResourceVersion
from ..pagination import Page
from ..repositories.resource import ResourceRepository
from ..service import Problem
from .resource import resource_dto, version_dto


@dataclass(frozen=True)
class ResourceFilters:
    """只包含现有资产目录支持的精确资源条件。"""

    key: str | None = None
    kinds: tuple[str, ...] = ()
    statuses: tuple[str, ...] = ()
    excluded_kinds: tuple[str, ...] = ()
    excluded_statuses: tuple[str, ...] = ()


async def list_resources(
    session: AsyncSession,
    repo: ResourceRepository,
    workspace_id: str,
    page: Page,
    filters: ResourceFilters,
    *,
    dependent_of: str | None = None,
    dataset_summary: bool = False,
) -> dict[str, Any]:
    """只对当前工作区应用筛选、依赖边与搜索，计数和分页使用同一 SQL。"""
    query = select(Resource).where(Resource.workspace_id == workspace_id)
    if dependent_of is not None:
        targets = select(ResourceVersion.id).where(
            ResourceVersion.workspace_id == workspace_id,
            ResourceVersion.resource_id == dependent_of,
        )
        dependents = (
            select(ResourceVersion.resource_id)
            .join(
                ResourceDependency,
                and_(
                    ResourceDependency.version_id == ResourceVersion.id,
                    ResourceDependency.workspace_id == ResourceVersion.workspace_id,
                ),
            )
            .where(
                ResourceVersion.workspace_id == workspace_id,
                ResourceDependency.dependency_version_id.in_(targets),
            )
        )
        query = query.where(Resource.id.in_(dependents))
    if filters.key is not None:
        query = query.where(Resource.key == filters.key)
    if filters.kinds:
        query = query.where(Resource.kind.in_(filters.kinds))
    if filters.statuses:
        query = query.where(Resource.status.in_(filters.statuses))
    if filters.excluded_kinds:
        query = query.where(Resource.kind.not_in(filters.excluded_kinds))
    if filters.excluded_statuses:
        query = query.where(Resource.status.not_in(filters.excluded_statuses))
    if page.q:
        # 中文名称和 ASCII 键沿用同一规则，作为字面文本转义 LIKE 模式。
        text = page.q.replace("/", "//").replace("%", "/%").replace("_", "/_")
        collation = "utf8mb4_0900_as_cs"
        pattern = func.lower(literal(f"%{text}%").collate(collation))
        query = query.where(
            or_(
                func.lower(Resource.key.cast(CHAR(charset="utf8mb4")).collate(collation)).like(
                    pattern, escape="/"
                ),
                func.lower(Resource.name.collate(collation)).like(pattern, escape="/"),
            )
        )
    rows, total = await page.rows(session, query.order_by(Resource.key, Resource.id))
    items = [resource_dto(row) for (row,) in rows]
    if dataset_summary:
        summaries = await repo.dataset_summaries([item["id"] for item in items])
        for item in items:
            if item["id"] in summaries:
                item["datasetSummary"] = summaries[item["id"]]
    return page.result(items, total)


async def list_resource_versions(
    session: AsyncSession,
    workspace_id: str,
    resource_id: str,
    page: Page,
    *,
    include_content: bool = True,
) -> dict[str, Any]:
    """版本列表可只选择头部列，供不需要文档正文的工具使用。"""
    columns = (
        (ResourceVersion,)
        if include_content
        else (
            ResourceVersion.id,
            ResourceVersion.resource_id,
            ResourceVersion.version_no,
            ResourceVersion.sha256,
            ResourceVersion.published_at,
        )
    )
    query = (
        select(*columns)
        .where(
            ResourceVersion.workspace_id == workspace_id,
            ResourceVersion.resource_id == resource_id,
        )
        .order_by(ResourceVersion.version_no)
    )
    versions, total = await page.rows(
        session, query, ResourceVersion.id, ResourceVersion.version_no
    )
    if include_content:
        return page.result([version_dto(row[0]) for row in versions], total)

    from ..service import stamp

    return page.result(
        [
            {
                "versionId": identifier,
                "resourceId": parent,
                "versionNo": number,
                "sha256": digest,
                "publishedAt": stamp(published),
            }
            for identifier, parent, number, digest, published in versions
        ],
        total,
    )


async def resource_version(
    repo: ResourceRepository, resource_id: str, version_id: str
) -> ResourceVersion:
    """某资源的版本查询同时要求工作区和父资源绑定。"""
    version = await repo.version(version_id)
    if version.resource_id != resource_id:
        raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
    return version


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


async def list_resource_version_options(
    session: AsyncSession,
    workspace_id: str,
    page: Page,
    *,
    kinds: tuple[str, ...] = (),
    resource_id: str | None = None,
    exclude_archived: bool = False,
) -> dict[str, Any]:
    """为已授权的工作区分页查询发布版本候选，避免载入文档正文。"""
    statement = (
        select(
            ResourceVersion.id,
            ResourceVersion.resource_id,
            ResourceVersion.kind,
            ResourceVersion.version_no,
            Resource.name,
            Resource.key,
            ResourceVersion.sha256,
        )
        .join(Resource, Resource.id == ResourceVersion.resource_id)
        .where(ResourceVersion.workspace_id == workspace_id, Resource.workspace_id == workspace_id)
    )
    if resource_id:
        statement = statement.where(ResourceVersion.resource_id == resource_id.lower())
    if kinds:
        statement = statement.where(ResourceVersion.kind.in_(kinds))
    if exclude_archived:
        statement = statement.where(Resource.status != "ARCHIVED")
    records, total = await page.rows(
        session,
        statement.order_by(Resource.key, ResourceVersion.version_no, ResourceVersion.id),
        ResourceVersion.id,
        ResourceVersion.kind,
        ResourceVersion.version_no,
        Resource.name,
        Resource.key,
    )
    items = []
    for identifier, owner, kind, number, name, key, sha in records:
        item = version_option_header(identifier, owner, kind, number, name, key)
        if resource_id:
            item["sha256"] = sha
        items.append(item)
    return page.result(items, total)
