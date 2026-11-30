"""可信浏览器会话审阅和决定审批，实际操作由原 MCP 授权提交。"""

from ..service import Problem, lock_installation
from ..services.mcp_approval import ApprovalService
from .base import API


class McpReviewAPI(API):
    def employee_bearer(self) -> bool:
        """与通用 REST 不同，此入口仅接受浏览器会话。"""
        return False

    async def prepare(self) -> None:
        if "Authorization" in self.request.headers:
            raise Problem(
                401, "WEB_SESSION_REQUIRED", "Sign in to VeriQ Web to review the operation"
            )
        await super().prepare()

    async def get(self, workspace_id: str, operation_id: str) -> None:
        async with self.db.sessions.begin() as session:
            await lock_installation(session)
            user, _ = await self.identity(session)
            result = await ApprovalService(
                session, self.application.settings["mcp_approval_bindings"]
            ).review_operation(user, workspace_id.lower(), operation_id.lower())
        result.pop("receipt", None)
        self.respond(result)

    async def post(self, workspace_id: str, operation_id: str) -> None:
        data = self.body("McpOperationDecision")
        async with self.db.sessions.begin() as session:
            await lock_installation(session)
            user, _ = await self.identity(session)
            result = await ApprovalService(
                session, self.application.settings["mcp_approval_bindings"]
            ).decide_operation(
                user,
                workspace_id.lower(),
                operation_id.lower(),
                data["decision"],
                data["payloadHash"],
            )
        result.pop("receipt", None)
        self.respond(result)
