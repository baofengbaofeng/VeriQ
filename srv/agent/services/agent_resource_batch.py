"""Let employees review independent resource drafts in one workspace at once.

Dependencies still reference published versions, and each write and confirmation receipt share the
original transaction.
"""

from typing import Any


from srv.accounts.auth.authorization import Permission
from srv.core.contracts import _schema, canonical_bytes, validate_schema
from srv.core.problem import Problem
from srv.agent.services.resource_proposal import MAX_RESOURCE_PROPOSAL_BYTES

from srv.agent.services.resource_proposal import resource_model_schema
from srv.agent.services.tool_contract import AgentTool, ToolHandler

RESOURCE_BATCH_ACTION = "SAVE_RESOURCE_DRAFTS"


def _items(value: object) -> list[dict[str, Any]]:
    """Limit the whole payload by serialized bytes, count, and the public contract.

    A resource ID or same-kind key may appear only once, eliminating execution-order ambiguity.
    """
    try:
        if not isinstance(value, dict) or len(canonical_bytes(value)) > MAX_RESOURCE_PROPOSAL_BYTES:
            raise ValueError
        if validate_schema("AgentResourceBatchProposal", value):
            raise ValueError
    except (ValueError, TypeError, RecursionError):
        raise Problem(
            422, "AGENT_RESOURCE_BATCH_INVALID", "Review two to five complete draft changes"
        ) from None
    items: list[dict[str, Any]] = value["items"]
    resources = [item["resourceId"].lower() for item in items if "resourceId" in item]
    keys = [(item["resource"]["kind"], item["resource"]["key"]) for item in items]
    if len(set(resources)) != len(resources) or len(set(keys)) != len(keys):
        raise Problem(
            422, "AGENT_RESOURCE_BATCH_DUPLICATE", "Choose distinct resources and draft keys"
        )
    return items


def resource_batch_tool(handler: ToolHandler) -> AgentTool:
    """Reuse the bounded document description and shared ID constraints of single model drafts.

    The tool only produces review cards; the model call itself does not modify any draft.
    """
    defs = _schema()["$defs"]
    definitions = {
        key: defs[key]
        for key in ("Id", "Key", "AgentConfigurableResourceKind", "AgentResourceBatchProposal")
    }
    definitions["AgentResourceDraftProposal"] = resource_model_schema()
    return AgentTool(
        "prepare_resource_batch_v1",
        "Prepare two to five complete related resource drafts for one atomic employee confirmation.",
        {
            "type": "object",
            "properties": {"proposal": {"$ref": "#/$defs/AgentResourceBatchProposal"}},
            "required": ["proposal"],
            "additionalProperties": False,
            "$defs": definitions,
        },
        Permission.EDIT,
        handler,
        "resource_batch_proposal",
    )
