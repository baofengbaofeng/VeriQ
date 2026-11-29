"""跨资源版本选择器在当前工作区查询摘要，只有用户明确选择的版本才单独读取完整不可变正文。"""

from typing import Any

from sqlalchemy import select

from ..auth.authorization import WorkspaceScope
from ..db import Resource, ResourceVersion
from ..pagination import Page, boolean_filter, enums, identifier_filter
from ..service import Problem
from ..services.workspace import WorkspaceRepository
from .base import API

_VERSION_KINDS = {
    "CASE",
    "ELEMENT_CATALOG",
    "ASSERTION_TEMPLATE",
    "DATASET",
    "FLOW",
    "FIXTURE",
    "SUITE",
    "ENVIRONMENT",
}


def _header(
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


class ResourceVersionOptionsAPI(API):
    """工作区级选项查询只在授权后联查版本头，精确详情同样验证版本所属，防止前端通过标识跨空间取正文。"""

    async def get(self, workspace_id: str, version_id: str | None = None) -> None:
        """列表支持搜索、类型筛选和指定页读取，详情按固定版本单独返回正文，不需要预先遍历资源或版本页。"""
        workspace_id = workspace_id.lower()
        async with self.db.page_sessions() as session:
            user, _ = await self.identity(session)
            await WorkspaceRepository(session, WorkspaceScope(workspace_id)).authorize(user)
            filters = [
                ResourceVersion.workspace_id == workspace_id,
                Resource.workspace_id == workspace_id,
            ]
            if version_id is not None:
                result = (
                    await session.execute(
                        select(ResourceVersion, Resource.name, Resource.key)
                        .join(Resource, Resource.id == ResourceVersion.resource_id)
                        .where(*filters, ResourceVersion.id == version_id.lower())
                    )
                ).one_or_none()
                if result is None:
                    raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
                version, name, key = result
                self.respond(
                    {
                        **_header(
                            version.id,
                            version.resource_id,
                            version.kind,
                            version.version_no,
                            name,
                            key,
                        ),
                        "content": version.document_json,
                    }
                )
                return
            page = Page.read(self)
            kinds = enums(self, "kind", _VERSION_KINDS)
            resource_id = identifier_filter(self, "resourceId")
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
                .where(*filters)
            )
            if resource_id:
                statement = statement.where(ResourceVersion.resource_id == resource_id.lower())
            if kinds:
                statement = statement.where(ResourceVersion.kind.in_(kinds))
            if boolean_filter(self, "excludeArchived") is True:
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
                item = _header(identifier, owner, kind, number, name, key)
                if resource_id:
                    item["sha256"] = sha
                items.append(item)
            self.respond(page.result(items, total))
