"""让员工一次审阅同一空间内相互独立的资源草稿，依赖仍引用已发布版本，各项写入和确认回执共用原有事务。"""

from typing import Any


from srv.accounts.auth.authorization import Permission
from srv.core.contracts import _schema, canonical_bytes, validate_schema
from srv.core.problem import Problem
from srv.agent.services.resource_proposal import MAX_RESOURCE_PROPOSAL_BYTES

from srv.agent.services.resource_proposal import resource_model_schema
from srv.agent.services.tool_contract import AgentTool, ToolHandler

RESOURCE_BATCH_ACTION = "SAVE_RESOURCE_DRAFTS"


def _items(value: object) -> list[dict[str, Any]]:
    """按整组序列化字节、数量和公开契约限制全文；同一资源标识或同一类型的键只能出现一次，消除执行顺序歧义。"""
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
    """沿用单项模型草稿的有界文档描述和公用标识约束，工具只能产生审阅卡，模型调用本身不修改任何草稿。"""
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
