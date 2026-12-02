"""将可执行领域操作与 MCP 可公开的输入、输出和副作用契约绑定，员工身份始终来自平台认证。"""

from collections.abc import Awaitable, Callable, Set
from dataclasses import dataclass
from typing import Any, Literal

from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import Permission
from ..auth.oauth import OAuthIdentity
from ..db import User
from ..service import Problem

type JsonObject = dict[str, Any]
type Effect = Literal["query", "approval", "async"]

COMMIT_MCP_OPERATION = "commitMcpOperation"


@dataclass(frozen=True)
class EmployeeCall:
    """将平台校验的员工和 OAuth 授权家族传给领域执行函数，实际提交时还携带冻结的审批基准。"""

    user: User
    request_id: str
    grant: OAuthIdentity
    operation_id: str | None = None
    approval_base: JsonObject | None = None


type AuthorizeOperation = Callable[[AsyncSession, User, JsonObject], Awaitable[None]]
type ExecuteOperation = Callable[[AsyncSession, EmployeeCall, JsonObject], Awaitable[JsonObject]]


@dataclass(frozen=True, kw_only=True)
class ApprovalPreview:
    """领域预览分别产出面向人员的审阅差异和服务端需复核的版本基准，两者随输入冻结在同一审批记录中。"""

    action: str
    summary: str
    diff: list[JsonObject]
    reference_ids: list[str]
    base_revisions: JsonObject


@dataclass(frozen=True, kw_only=True)
class ApprovalAccess:
    """用领域权限和可选资源范围表达浏览器审阅与 MCP 执行共用的授权条件。"""

    permission: Permission
    resource_id: str | None = None
    kind: str | None = None
    active_resource: bool = False

    def resource_permission(self, kind: str) -> Permission:
        return Permission.MANAGE_ENVIRONMENT if kind == "ENVIRONMENT" else self.permission


@dataclass(frozen=True, kw_only=True)
class ApprovalPolicy:
    """审批策略分别指定领域预览、提交前基准复核和回执契约，供审批服务在事务内验证三个阶段的结果。"""

    preview: Callable[[AsyncSession, EmployeeCall, JsonObject], Awaitable[ApprovalPreview]]
    is_current: Callable[[AsyncSession, EmployeeCall, JsonObject, JsonObject], Awaitable[bool]]
    receipt_schema: JsonObject
    access: Callable[[JsonObject], ApprovalAccess]


@dataclass(frozen=True, kw_only=True)
class BusinessOperation:
    """由代码登记可执行函数及其公开字段、副作用和契约版本，部署清单只能在这些约束范围内派生工具。"""

    operation_id: str
    effect: Effect
    input_schema: JsonObject
    output_schema: JsonObject
    allowed_output_fields: Set[str]
    authorize: AuthorizeOperation
    execute: ExecuteOperation
    allowed_item_fields: Set[str] = frozenset()
    mcp_eligible: bool = False
    contract_version: int = 1
    approval: ApprovalPolicy | None = None


class StaleApproval(Problem):
    """领域基准发生变化时携带明确的冲突码，审批服务捕获此信号并在事务内将原操作标记为失效。"""

    def __init__(self, code: str, message: str):
        super().__init__(409, code, message)
