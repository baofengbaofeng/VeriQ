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
    """用固定字段表达资产键、类型与状态的精确筛选，列表服务根据工作区范围统一应用这些查询条件。"""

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
    catalog_summary: bool = False,
) -> dict[str, Any]:
    """先按工作区限定资产及已发布依赖边，再查询匹配总数和稳定排序的一页，使二者使用同一过滤集合。"""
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
        # 对中文名称和 ASCII 键均使用字面子串搜索，先转义模式中的斜杠和通配符，再按同一排序规则比较。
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
    if catalog_summary:
        summaries = await repo.catalog_summaries([item["id"] for item in items])
        for item in items:
            if item["id"] in summaries:
                item["catalogSummary"] = summaries[item["id"]]
    return page.result(items, total)


async def list_resource_versions(
    session: AsyncSession,
    workspace_id: str,
    resource_id: str,
    page: Page,
    *,
    include_content: bool = True,
) -> dict[str, Any]:
    """为只需要版本摘要的调用方选择版本号、摘要及发布日期等列，避免查询侧读取不可变文档正文。"""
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
    """先通过工作区仓储加载版本，再核对路径指定的父资源，借用同空间另一资源的版本标识也返回未找到。"""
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
    """联接已发布版本与其父资源后按空间和条件分页，只读取选择器需要的标识、显示名及版本元数据。"""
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
