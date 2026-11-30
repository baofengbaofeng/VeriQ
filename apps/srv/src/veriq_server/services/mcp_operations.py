"""登记共享业务操作及其 MCP 可公开的契约，调用主体由平台认证产生。"""

from collections.abc import Awaitable, Callable, Set
from dataclasses import dataclass
from typing import Any, Literal

from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.oauth import OAuthIdentity
from ..db import User

type JsonObject = dict[str, Any]
type Effect = Literal["query", "approval", "async"]


@dataclass(frozen=True)
class EmployeeCall:
    """调用期间经 VeriQ 校验的员工与授权家族。"""

    user: User
    request_id: str
    grant: OAuthIdentity


type ReadAuthorization = Callable[[AsyncSession, EmployeeCall, JsonObject], Awaitable[None]]
type ExecuteOperation = Callable[[AsyncSession, EmployeeCall, JsonObject], Awaitable[JsonObject]]


@dataclass(frozen=True, kw_only=True)
class BusinessOperation:
    """固定操作绑定持有可执行函数，其公开字段和副作用约束由代码确定。"""

    operation_id: str
    effect: Effect
    input_schema: JsonObject
    output_schema: JsonObject
    allowed_output_fields: Set[str]
    authorize: ReadAuthorization
    execute: ExecuteOperation
    allowed_item_fields: Set[str] = frozenset()
    mcp_eligible: bool = False
    contract_version: int = 1
