"""定义模型可提交的资源草稿提议、资源类型和体积界限，实际资源文档仍由领域契约校验。"""

from typing import Any

from srv.core.contracts import _schema

CONFIGURABLE_KINDS = tuple(_schema()["$defs"]["AgentConfigurableResourceKind"]["enum"])
MAX_RESOURCE_PROPOSAL_BYTES = 32768


def resource_model_schema() -> dict[str, Any]:
    """模型侧只描述跨资源共用的提议结构，精确 DSL 由领域契约校验，避免每次规划把全部编译 Schema 传给供应商。"""
    model = _schema()["$defs"]["AgentResourceDraftProposal"]
    resource = model["properties"]["resource"]
    document = {
        "type": "object",
        "properties": {
            "kind": {"enum": list(CONFIGURABLE_KINDS)},
            "document": {"type": "object"},
        },
        "required": ["kind", "document"],
        "additionalProperties": False,
    }
    return {
        **model,
        "properties": {
            **model["properties"],
            "resource": {**resource, "properties": {**resource["properties"], "content": document}},
        },
    }
