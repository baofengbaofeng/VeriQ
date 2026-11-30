"""登记共享业务操作及其 MCP 可公开的契约，调用主体由平台认证产生。"""

from collections.abc import Awaitable, Callable, Set
from dataclasses import dataclass
from typing import Any, Literal

from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.oauth import OAuthIdentity
from ..db import User
from ..service import Problem

type JsonObject = dict[str, Any]
type Effect = Literal["query", "approval", "async"]

COMMIT_MCP_OPERATION = "commitMcpOperation"


@dataclass(frozen=True)
class EmployeeCall:
    """调用期间经 VeriQ 校验的员工与授权家族。"""

    user: User
    request_id: str
    grant: OAuthIdentity
    operation_id: str | None = None
    approval_base: JsonObject | None = None


type AuthorizeOperation = Callable[[AsyncSession, User, JsonObject], Awaitable[None]]
type ExecuteOperation = Callable[[AsyncSession, EmployeeCall, JsonObject], Awaitable[JsonObject]]


@dataclass(frozen=True, kw_only=True)
class ApprovalPreview:
    """领域校验得出的可审阅差异与提交时需要复核的基准。"""

    action: str
    summary: str
    diff: list[JsonObject]
    reference_ids: list[str]
    base_revisions: JsonObject


@dataclass(frozen=True, kw_only=True)
class ApprovalPolicy:
    """登记审批操作的预览、基准检查与安全回执契约。"""

    preview: Callable[[AsyncSession, EmployeeCall, JsonObject], Awaitable[ApprovalPreview]]
    is_current: Callable[[AsyncSession, EmployeeCall, JsonObject, JsonObject], Awaitable[bool]]
    receipt_schema: JsonObject


@dataclass(frozen=True, kw_only=True)
class BusinessOperation:
    """固定操作绑定持有可执行函数，其公开字段和副作用约束由代码确定。"""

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
    """审批基准已改变，提交事务持久关闭原操作。"""

    def __init__(self, code: str, message: str):
        super().__init__(409, code, message)
