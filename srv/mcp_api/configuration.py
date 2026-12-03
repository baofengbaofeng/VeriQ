"""Web 审阅与 MCP 服务在启动时使用同一套目录校验逻辑，使审批侧能按当前发布配置复核冻结请求。"""

from pathlib import Path

from srv.mcp_api.approval_rules import ApprovalBinding
from srv.config.settings import Settings
from srv.mcp_api.approvals import approval_operations
from srv.mcp_api.assets import asset_operations
from srv.mcp_api.catalog import Tool, load_catalog, manifest_entries
from srv.mcp_api.execution import execution_operations
from srv.mcp_api.execution_actions import execution_action_operations
from srv.mcp_api.operations import OrmApprovalOperation
from srv.mcp_api.reports import report_operations
from srv.mcp_api.resources import resource_operations
from srv.mcp_api.workspaces import workspace_operation


def configured_tools(settings: Settings) -> dict[str, Tool]:
    """按进程启动配置加载发布清单，并与当前版本登记的业务操作逐一校验，以确定本实例实际提供的工具契约。"""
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
    """只绑定当前发布目录中具备审批策略的工具，移除传输层的请求标识约束，以复核已冻结的业务参数。"""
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
        if isinstance(tool.operation, OrmApprovalOperation)
    }


def configured_approval_bindings(settings: Settings) -> dict[str, ApprovalBinding]:
    """为可信网页审阅加载与模型服务相同的清单快照，仅保留能够按已发布输入契约完成预览和提交的业务绑定。"""
    return approval_bindings(configured_tools(settings))
