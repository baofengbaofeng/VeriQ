"""Web 审阅与 MCP 服务在启动时装载同一套已校验的业务绑定。"""

from pathlib import Path

from ..services.mcp_approval import ApprovalBinding
from ..settings import Settings
from .approvals import approval_operations
from .assets import asset_operations
from .catalog import Tool, load_catalog, manifest_entries
from .execution import execution_operations
from .execution_actions import execution_action_operations
from .reports import report_operations
from .resources import resource_operations
from .workspaces import workspace_operation


def configured_tools(settings: Settings) -> dict[str, Tool]:
    if settings.mcp is None:
        return {}
    custom_directory = settings.mcp.tool_manifest_dir
    return load_catalog(
        manifest_entries(Path(custom_directory) if custom_directory else None),
        [
            workspace_operation(),
            *resource_operations(settings),
            *execution_operations(),
            *execution_action_operations(settings),
            *report_operations(settings),
            *approval_operations(),
            *asset_operations(settings),
        ],
    )


def approval_bindings(tools: dict[str, Tool]) -> dict[str, ApprovalBinding]:
    """只接收当前发布目录中已配置预览和提交规则的业务操作。"""
    return {
        name: ApprovalBinding(
            name=name,
            operation=tool.operation,
            input_schema={
                **tool.input_schema,
                "properties": {
                    key: value
                    for key, value in tool.input_schema["properties"].items()
                    if key != "clientRequestId"
                },
                "required": [
                    key for key in tool.input_schema["required"] if key != "clientRequestId"
                ],
            },
        )
        for name, tool in tools.items()
        if tool.operation.effect == "approval" and tool.operation.approval is not None
    }


def configured_approval_bindings(settings: Settings) -> dict[str, ApprovalBinding]:
    return approval_bindings(configured_tools(settings))
