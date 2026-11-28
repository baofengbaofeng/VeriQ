"""对话 HTTP 接口复用员工 Cookie、同源写入和分页信封，将工作区及会话归属校验委托给短事务中的服务。"""

import json
from typing import Any

from tornado.iostream import StreamClosedError

from ..auth.authorization import Permission, WorkspaceScope
from ..pagination import Page, boolean_filter, enums, identifier_filter
from ..service import Problem
from ..services.agent_attachments import AGENT_TURN_BODY_LIMIT
from ..services.agent_capabilities import workspace_form_card
from ..services.agent_sessions import session_dto
from ..services.agent_tasks import follow_run, list_tasks, stop_task
from ..services.conversational_agent import ConversationalAgent
from .base import API


class AgentAPI(API):
    """设置、会话和轮次入口仅识别员工会话，设置写入要求管理权限，轮次处理始终在当前员工的私有会话下寻找目标。"""

    # 多个动作复用处理器时，Tornado 会看到类上全部方法；在业务调度之前用动作白名单阻止错误的动词进入其它分支。
    _methods = {
        "agent-settings": {"GET", "PUT"},
        "agent-sessions": {"GET", "POST"},
        "agent-session": {"GET", "PATCH", "DELETE"},
        "agent-turns": {"GET", "POST"},
        "agent-turn": {"GET"},
        "agent-turn-stream": {"POST"},
        "agent-confirm": {"POST"},
        "agent-tasks": {"GET", "POST"},
        "agent-task-stop": {"POST"},
        "agent-workspace-form": {"GET"},
    }

    def prepare(self) -> None:
        """拒绝未声明的动词和显式 Bearer 认证，浏览器写入继续遵循统一 CSRF 校验及操作正文长度限制。"""
        if self.request.method == "POST" and self.action in {"agent-turns", "agent-turn-stream"}:
            self.body_limit = AGENT_TURN_BODY_LIMIT
        super().prepare()
        if "Authorization" in self.request.headers:
            raise Problem(
                401, "EMPLOYEE_SESSION_REQUIRED", "Conversation requires an employee session"
            )
        if self.request.method not in self._methods[self.action]:
            raise Problem(405, "METHOD_NOT_ALLOWED", "Method not allowed")

    def _sessions(self) -> ConversationalAgent:
        """将当前请求的员工身份解析器传给存储服务，使更新和模型调用后的处理可重新查询有效登录状态。"""
        return ConversationalAgent(self.db, self.config, self.identity)

    def on_connection_close(self) -> None:
        """SSE 流断开时置位 disconnected，让 emit 停止向已关闭套接字写入；模型调用仍继续到结算落库，避免半份回复。"""
        self.disconnected = True

    async def _stream_turn(self, scope: WorkspaceScope, session_id: str) -> None:
        """SSE 流式提交：先解析正文并在 submit_stream 的短事务内完成授权、重放/确认分支与轮次创建，再设置 SSE 头并逐段
        下发 start/delta，最终以 done 事件返回权威轮次；事务内的业务错误统一写成 error 事件，客户端断开后停止写但保留
        模型调用到结算落库。
        """
        self.disconnected = False
        service = self._sessions()
        req = self.body("AgentTurnSubmit")

        async def emit(event: str, data: dict[str, Any]) -> None:
            if self.disconnected:
                return
            try:
                self.write(f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n")
                await self.flush()
            except StreamClosedError:
                self.disconnected = True

        self.set_header("Content-Type", "text/event-stream")
        self.set_header("X-Accel-Buffering", "no")
        self.set_header("Cache-Control", "no-cache")
        try:
            turn = await service.submit_stream(scope, session_id, req, emit)
        except StreamClosedError:
            return
        except Problem as problem:
            if not self.disconnected:
                try:
                    self.write(f"event: error\ndata: {json.dumps({'code': problem.code})}\n\n")
                    await self.flush()
                except StreamClosedError:
                    pass
            return
        if not self.disconnected:
            try:
                self.write(f"event: done\ndata: {json.dumps(turn, ensure_ascii=False)}\n\n")
                await self.flush()
            except StreamClosedError:
                return

    async def get(
        self, workspace_id: str, session_id: str | None = None, turn_id: str | None = None
    ) -> None:
        """设置仅返回选择和解析状态，列表仅返回本人会话，读取单个会话或其轮次都必须先校验当前成员与归属。

        先校验成员及具体会话归属，再读取页码使未授权的历史不能被枚举。默认归档筛选等价于显式传入 false；
        存储服务只接收已经验证的布尔值。
        """
        scope = WorkspaceScope(workspace_id)
        service = self._sessions()
        async with service.transaction(
            scope, lock=self.action in {"agent-turns", "agent-turn"}, snapshot=True
        ) as (
            session,
            user,
        ):
            if self.action == "agent-settings":
                data = await service.read_settings(session, scope)
            elif session_id is None:
                archived = bool(boolean_filter(self, "archived"))
                page = Page.read(self)
                data = await service.list_sessions(session, scope, user, page, archived=archived)
            else:
                owned = await service.require_owned_session(
                    session, scope, user, session_id, active=self.action == "agent-workspace-form"
                )
                if self.action == "agent-session":
                    data = session_dto(owned)
                elif self.action == "agent-turn":
                    assert turn_id is not None
                    await service.expire(session, owned)
                    turn = await service.require_owned_turn(session, owned, turn_id)
                    data = await service.visible_turn(
                        session, scope, user, turn, archived=owned.archived
                    )
                elif self.action == "agent-tasks":
                    statuses = enums(
                        self,
                        "status",
                        {"QUEUED", "FOLLOWING", "COMPLETED", "STOPPED", "FAILED", "ANALYZING"},
                    )
                    data = await list_tasks(
                        session,
                        owned,
                        user,
                        self.config,
                        Page.read(self),
                        statuses,
                        identifier_filter(self, "runId"),
                    )
                elif self.action == "agent-workspace-form":
                    if turn_id is None:
                        raise Problem(404, "AGENT_TURN_NOT_FOUND", "Conversation turn not found")
                    turn = await service.require_owned_turn(session, owned, turn_id)
                    if turn.status != "COMPLETED" or not turn.workspace_capability:
                        raise Problem(404, "AGENT_FORM_NOT_FOUND", "Workspace form not found")
                    data = await workspace_form_card(
                        session, scope, user, turn.workspace_capability
                    )
                else:
                    await service.expire(session, owned)
                    page = Page.read(self)
                    data = await service.list_turns(session, owned, user, page)
        self.respond(data)

    async def put(self, workspace_id: str) -> None:
        """设置更新使用显式可空引用作为整体替换，检查管理员权限后在与供应商变更相同的锁内校验并持久化。"""
        scope = WorkspaceScope(workspace_id)
        service = self._sessions()
        data = self.body("AgentSettingsWrite")
        async with service.transaction(scope, Permission.MANAGE_WORKSPACE, write=True) as (
            session,
            user,
        ):
            result = await service.write_settings(session, scope, user, data)
        self.respond(result)

    async def _post_task(self, scope: WorkspaceScope, session_id: str, task_id: str | None) -> None:
        """员工可为自己会话中的运行创建或停止后台跟踪；请求使用已授权的运行编号，停止不影响 Run。"""
        service = self._sessions()
        async with service.transaction(scope, write=True) as (session, user):
            owned = await service.require_owned_session(
                session, scope, user, session_id, active=True
            )
            if self.action == "agent-tasks":
                data = self.body("AgentTaskCreate")
                result = await follow_run(
                    session,
                    owned,
                    user,
                    data["requestId"],
                    data["runId"],
                    "MANUAL",
                    analyze=data.get("analyze", False),
                )
            else:
                if task_id is None or self.request.body:
                    raise Problem(
                        400, "INVALID_REQUEST", "The stop operation does not take a request body"
                    )
                result = await stop_task(session, owned, task_id)
        self.respond(result)

    async def patch(self, workspace_id: str, session_id: str) -> None:
        """重命名个人会话标题；正文只接受新的标题字段，归属校验沿用现有服务并返回更新后的会话 DTO。"""
        scope = WorkspaceScope(workspace_id)
        service = self._sessions()
        data = self.body("AgentSessionRename")
        async with service.transaction(scope, write=True) as (session, user):
            row = await service.rename_session(
                session, scope, user, session_id, data["title"].strip()
            )
        self.respond(session_dto(row))

    async def post(
        self, workspace_id: str, session_id: str | None = None, turn_id: str | None = None
    ) -> None:
        """创建会话只写入个人元数据；提交和确认基于同一员工身份，委托编排服务验证归属及当前业务操作权限。"""
        scope = WorkspaceScope(workspace_id)
        service = self._sessions()
        if self.action in {"agent-tasks", "agent-task-stop"} and session_id is not None:
            await self._post_task(scope, session_id, turn_id)
            return
        if self.action == "agent-turn-stream":
            if session_id is None:
                raise Problem(404, "NOT_FOUND", "Conversation session not found")
            await self._stream_turn(scope, session_id)
            return
        if session_id is None:
            data = self.body("AgentSessionCreate")
            async with service.transaction(scope, write=True) as (session, user):
                created = service.create_session(session, scope, user, data.get("title"))
                result = session_dto(created)
            self.respond(result, 201)
            return

        # 提交输入不携带服务端标识以外的操作参数；确认只定位已存提议，不能从确认请求注入新的模型正文或操作。
        if self.action == "agent-turns":
            result = await service.submit(scope, session_id, self.body("AgentTurnSubmit"))
        else:
            if self.request.body:
                raise Problem(
                    400, "INVALID_REQUEST", "Turn confirmation does not take a request body"
                )
            if turn_id is None:
                raise Problem(404, "NOT_FOUND", "Conversation turn not found")
            result = await service.confirm(scope, session_id, turn_id)
        self.respond(result)

    async def delete(self, workspace_id: str, session_id: str) -> None:
        """归档是可安全重试的状态更新，只隐藏默认列表中的会话，保留已经产生的轮次和执行回执供本人继续查看。"""
        scope = WorkspaceScope(workspace_id)
        service = self._sessions()
        async with service.transaction(scope, write=True) as (session, user):
            owned = await service.require_owned_session(session, scope, user, session_id)
            owned.archived = True
        self.respond({})
