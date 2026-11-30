"""跨资源版本选择器在当前工作区查询摘要，只有用户明确选择的版本才单独读取完整不可变正文。"""

from sqlalchemy import select

from ..auth.authorization import WorkspaceScope
from ..db import Resource, ResourceVersion
from ..pagination import Page, boolean_filter, enums, identifier_filter
from ..service import Problem
from ..services.resource_queries import (
    VERSION_OPTION_KINDS,
    list_resource_version_options,
    version_option_header,
)
from ..services.workspace import WorkspaceRepository
from .base import API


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
                        **version_option_header(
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
            self.respond(
                await list_resource_version_options(
                    session,
                    workspace_id,
                    Page.read(self),
                    kinds=tuple(enums(self, "kind", VERSION_OPTION_KINDS)),
                    resource_id=identifier_filter(self, "resourceId"),
                    exclude_archived=boolean_filter(self, "excludeArchived") is True,
                )
            )
