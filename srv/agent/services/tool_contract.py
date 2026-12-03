"""Define model tool registration and input validation.

The catalog and domain callbacks share the authorized employee, short transaction, and
contract-defined parameter shapes.
"""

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
    """Bind the short transaction, authorized identity, and approved candidates for this tool call.

    This prevents the model from supplying any extra permission or secret for business execution.
    """

    alias: str
    workspace: WorkspaceRow
    employee: EmployeeRow
    context: dict[str, Any]
    settings: Settings
    protected: set[str]


type ToolHandler = Callable[[ToolExecution, dict[str, Any]], dict[str, Any]]


@dataclass(frozen=True)
class AgentTool:
    """Centrally bind model-visible operation definitions to a single server handler.

    Input that violates the version contract is rejected before a transaction starts.
    """

    name: str
    description: str
    parameters: dict[str, Any]
    permission: Permission
    handler: ToolHandler
    result_kind: str

    def advertised(self) -> dict[str, Any]:
        """Providers only see the versioned function name, description, and parameter shape.

        Control-plane permissions, implementation, and result classification stay inside the process.
        """
        return {"name": self.name, "description": self.description, "parameters": self.parameters}

    def validate_arguments(self, arguments: dict[str, Any]) -> None:
        """First limit the actual serialized bytes of the arguments.

        Structure and UUID formats are then validated, and error messages omit model-supplied raw
        data and values.
        """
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
