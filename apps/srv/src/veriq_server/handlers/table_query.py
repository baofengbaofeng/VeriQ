"""临时表格接口只接受类型化工作副本和页码条件，使用当前员工身份执行每次读取、更新与关闭。"""

from ..auth.authorization import WorkspaceScope
from ..pagination import Page, argument
from ..service import Problem
from ..services.table_query import TABLE_QUERY_BYTES, TableQueryService
from ..services.dataset_preview import preflight_dataset
from ..services.workspace import WorkspaceRepository
from .base import API

TABLE_QUERY_BODY_LIMIT = TABLE_QUERY_BYTES + 4096


class TableQueryAPI(API):
    """服务端托管 Web 与云端桌面的查询上下文，本地桌面采集数据继续使用独立可信宿主而不上传。"""

    body_limit = TABLE_QUERY_BODY_LIMIT

    async def post(self, workspace_id: str) -> None:
        """创建只返回身份与修订号的私有工作副本，JSON 结构和容量校验在写入前完成且不会保存资源。"""
        if self.action == "table-import-preview":
            body = self.body("TableImportPreviewRequest")
            async with self.db.sessions() as session:
                user, _ = await self.identity(session)
                await WorkspaceRepository(session, WorkspaceScope(workspace_id)).authorize(user)
                result = preflight_dataset(body["dataset"], body["columns"])
            self.respond(result)
            return
        body = self.body("TableQueryCreate")
        async with self.db.sessions.begin() as session:
            user, _ = await self.identity(session)
            result = await TableQueryService(session, user, WorkspaceScope(workspace_id)).create(
                body["kind"], body["rows"]
            )
        self.application.settings["table_query_sweeper"].start()
        self.respond(result, 201)

    async def get(self, workspace_id: str, query_id: str) -> None:
        """查询必须绑定调用方已同步的工作副本修订，旧修订返回冲突并由界面显式恢复当前编辑状态。"""
        raw = argument(self, "revision")
        if raw is None or not raw.isascii() or not raw.isdecimal() or len(raw) > 16 or int(raw) < 1:
            raise Problem(400, "INVALID_FILTER", "A positive table revision is required")
        index = argument(self, "stepIndex")
        if index is not None and (
            not index.isascii() or not index.isdecimal() or len(index) > 6 or int(index) > 500000
        ):
            raise Problem(400, "INVALID_FILTER", "Invalid step index")
        exact = argument(self, "exactChoice")
        if exact is not None and (not exact or len(exact) > 65535):
            raise Problem(400, "INVALID_FILTER", "Invalid exact choice")
        page = Page.read(self)
        async with self.db.sessions.begin() as session:
            user, _ = await self.identity(session)
            result = await TableQueryService(session, user, WorkspaceScope(workspace_id)).query(
                query_id,
                int(raw),
                page,
                field=argument(self, "choiceField"),
                index=int(index) if index is not None else None,
                exact=exact,
            )
        self.respond(result)

    async def put(self, workspace_id: str, query_id: str) -> None:
        """对当前私有修订执行原子替换，拒绝重复或迟到的编辑，返回下一修订供后续分页查询绑定。"""
        body = self.body("TableQueryReplace")
        async with self.db.sessions.begin() as session:
            user, _ = await self.identity(session)
            result = await TableQueryService(session, user, WorkspaceScope(workspace_id)).replace(
                query_id, body["revision"], body["rows"]
            )
        self.respond(result)

    async def delete(self, workspace_id: str, query_id: str) -> None:
        """关闭操作只删除当前员工在指定工作区的临时上下文，不删除源数据或替用户执行草稿保存。"""
        async with self.db.sessions.begin() as session:
            user, _ = await self.identity(session)
            await TableQueryService(session, user, WorkspaceScope(workspace_id)).close(query_id)
        self.set_status(204)
        self.finish()
