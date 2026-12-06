"""Web review and the MCP service use the same catalog validation logic at startup.

The approval side can then recheck frozen requests against the current published configuration.
"""

from pathlib import Path

from srv.mcp_api.approval_rules import ApprovalBinding
from srv.config.settings import Settings
from srv.mcp_api.catalog import Tool, load_catalog, manifest_entries
from srv.mcp_api.operations import OrmApprovalOperation


def configured_tools(settings: Settings) -> dict[str, Tool]:
    """Load the published manifest from process startup configuration.

    It is validated item by item against business operations registered by the current version to
    determine the tool contracts this instance actually provides.
    """
    if settings.mcp is None:
        return {}

    # Domain operation modules use registered Django models.
    # pylint: disable-next=import-outside-toplevel
    from srv.mcp_api.registrations import builtin_operations

    custom_directory = settings.mcp.tool_manifest_dir
    return load_catalog(
        manifest_entries(Path(custom_directory) if custom_directory else None),
        builtin_operations(settings),
    )


def approval_bindings(tools: dict[str, Tool]) -> dict[str, ApprovalBinding]:
    """Bind only tools with approval policies in the current published catalog.

    Transport-layer request-ID constraints are removed so frozen business parameters can be
    rechecked.
    """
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
    """Load the same manifest snapshot as the model service for trusted Web review.

    Only business bindings able to preview and submit under the published input contract are kept.
    """
    return approval_bindings(configured_tools(settings))
