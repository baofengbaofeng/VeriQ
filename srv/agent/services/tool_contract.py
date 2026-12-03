"""定义模型工具登记与输入校验，目录和领域回调共享已授权员工、短事务及契约规定的参数结构。"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from jsonschema import Draft202012Validator, FormatChecker, ValidationError

from srv.accounts.auth.authorization import Permission
from srv.agent.services.resource_proposal import MAX_RESOURCE_PROPOSAL_BYTES
from srv.config.settings import Settings
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem

if TYPE_CHECKING:
    from srv.accounts.models import EmployeeRow
    from srv.workspaces.models import WorkspaceRow


@dataclass(frozen=True)
class ToolExecution:
    """绑定本次工具调用所在的短事务、当前授权身份与获准候选，避免模型为业务执行提供任何额外权限或秘密。"""

    alias: str
    workspace: WorkspaceRow
    employee: EmployeeRow
    context: dict[str, Any]
    settings: Settings
    protected: set[str]


type ToolHandler = Callable[[ToolExecution, dict[str, Any]], dict[str, Any]]


@dataclass(frozen=True)
class AgentTool:
    """集中绑定模型可见的稳定操作定义到唯一的服务端处理函数，并在启动事务前拒绝不符合版本契约的输入。"""

    name: str
    description: str
    parameters: dict[str, Any]
    permission: Permission
    handler: ToolHandler
    result_kind: str

    def advertised(self) -> dict[str, Any]:
        """供应商只看到版本化函数名称、说明和参数形状，控制面用的权限、实现和结果分类保留在进程内。"""
        return {"name": self.name, "description": self.description, "parameters": self.parameters}

    def validate_arguments(self, arguments: dict[str, Any]) -> None:
        """先限制参数的真实序列化字节，再校验结构与 UUID 格式，错误消息省略模型提供的原始数据和值。"""
        try:
            if len(canonical_bytes(arguments)) > MAX_RESOURCE_PROPOSAL_BYTES + 256:
                raise ValueError("Tool arguments exceed limit")
            Draft202012Validator(self.parameters, format_checker=FormatChecker()).validate(
                arguments
            )
        except (ValidationError, ValueError, RecursionError):
            raise Problem(
                422, "AGENT_TOOL_ARGUMENTS_INVALID", "Review the tool's accepted parameters"
            ) from None
