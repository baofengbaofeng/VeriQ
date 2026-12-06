"""Assemble MCP domain operations after the Django application registry is ready."""

from srv.config.settings import Settings
from srv.mcp_api.operations import RegisteredOperation
from srv.mcp_api.approvals import approval_operations
from srv.mcp_api.assets import asset_operations
from srv.mcp_api.execution import execution_operations
from srv.mcp_api.execution_actions import execution_action_operations
from srv.mcp_api.evidence import evidence_operations
from srv.mcp_api.reports import report_operations
from srv.mcp_api.resources import resource_operations
from srv.mcp_api.agent import agent_operations
from srv.mcp_api.workspaces import workspace_operation
from srv.mcp_api.quality import quality_operations
from srv.mcp_api.requirements import requirement_operations


def builtin_operations(settings: Settings) -> list[RegisteredOperation]:
    """Build the operations available to the published MCP manifest."""
    return [
        workspace_operation(),
        *resource_operations(settings),
        *execution_operations(),
        *execution_action_operations(settings),
        *report_operations(settings),
        *requirement_operations(),
        *quality_operations(),
        *evidence_operations(settings),
        *agent_operations(settings),
        *approval_operations(),
        *asset_operations(settings),
    ]
