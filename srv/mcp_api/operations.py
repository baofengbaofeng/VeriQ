"""将可执行领域操作与 MCP 可公开的输入、输出和副作用契约绑定，员工身份始终来自平台认证。"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Set
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal

from srv.accounts.auth.authorization import Permission
from srv.accounts.auth.oauth import OAuthIdentity
from srv.core.problem import Problem

if TYPE_CHECKING:
    from srv.persistence.db import Database

type JsonObject = dict[str, Any]
type Effect = Literal["query", "approval", "async"]

COMMIT_MCP_OPERATION = "commitMcpOperation"


type ReadOperation = Callable[[str, str, JsonObject], JsonObject]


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
    """以领域能力、可选资源范围和活动状态表达网页审阅及 MCP 协议应用共用的授权条件。"""

    permission: Permission
    resource_id: str | None = None
    kind: str | None = None
    active_resource: bool = False

    def resource_permission(self, kind: str) -> Permission:
        """按目标资源类型补足操作授权，环境资源采用环境管理权限，其余资源沿用已声明的领域权限。"""
        return Permission.MANAGE_ENVIRONMENT if kind == "ENVIRONMENT" else self.permission


@dataclass(frozen=True, kw_only=True)
class OperationContract:
    """由代码登记可公开字段及契约版本，部署清单只能在这些约束范围内选择工具公开的数据。"""

    operation_id: str
    input_schema: JsonObject
    output_schema: JsonObject
    allowed_output_fields: Set[str]
    allowed_item_fields: Set[str] = frozenset()
    mcp_eligible: bool = False
    contract_version: int = 1


@dataclass(frozen=True, kw_only=True)
class OrmReadOperation(OperationContract):
    """在调用方事务内使用已复核的员工标识查询当前业务数据，授权、计数及分页共用同一数据库快照。"""

    read: ReadOperation
    effect: Literal["query"] = field(default="query", init=False)


type QueueOperation = Callable[
    [str, str, Database, JsonObject], tuple[JsonObject, Callable[[], None] | None]
]


@dataclass(frozen=True, kw_only=True)
class OrmQueueOperation(OperationContract):
    """在安装锁内登记持久作业并返回安全回执，通过可选回调于事务提交后唤醒本进程工作器。"""

    enqueue: QueueOperation
    effect: Literal["async"] = field(default="async", init=False)


@dataclass(frozen=True)
class OrmApprovalCall:
    """标识已重新核验的原员工及授权，提交阶段另外携带同一事务加载的审批编号和冻结基准。"""

    alias: str
    employee_id: str
    grant: OAuthIdentity
    database: Database
    after_commit: Callable[[Callable[[], Awaitable[None]]], None]
    operation_id: str | None = None
    approval_base: JsonObject | None = None


@dataclass(frozen=True, kw_only=True)
class OrmApprovalPolicy:
    """为 Django 审批提供同步授权、预览、基准复核和变更函数，回执在同一外层事务验证和写入。"""

    authorize: Callable[[OrmApprovalCall, JsonObject], None]
    preview: Callable[[OrmApprovalCall, JsonObject], ApprovalPreview]
    is_current: Callable[[OrmApprovalCall, JsonObject, JsonObject], bool]
    execute: Callable[[OrmApprovalCall, JsonObject], JsonObject]
    receipt_schema: JsonObject
    access: Callable[[JsonObject], ApprovalAccess]


@dataclass(frozen=True, kw_only=True)
class OrmApprovalOperation(OperationContract):
    """声明需原员工确认的 Django 领域操作，准备与应用分别使用同一审批策略上的事务入口。"""

    approval: OrmApprovalPolicy
    effect: Literal["approval"] = field(default="approval", init=False)


@dataclass(frozen=True, kw_only=True)
class ApprovalLifecycleOperation(OperationContract):
    """声明查询或提交审批的协议契约，分派器直接调用共享状态机核对原授权和冻结操作。"""

    effect: Literal["query", "approval"]


type RegisteredOperation = (
    OrmApprovalOperation | OrmReadOperation | OrmQueueOperation | ApprovalLifecycleOperation
)


class StaleApproval(Problem):
    """领域基准发生变化时携带明确的冲突码，审批服务捕获此信号并在事务内将原操作标记为失效。"""

    def __init__(self, code: str, message: str):
        super().__init__(409, code, message)
