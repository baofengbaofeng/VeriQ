"""将工作区资源的校验、进度与发布接入对话审阅，模型只收到业务标识与冻结摘要，真实编译继续由受管工作进程负责。"""

from typing import Any


from srv.accounts.auth.authorization import Permission
from srv.core.contracts import _schema, validate_schema
from srv.core.problem import Problem
from srv.agent.services.agent_context import UUID_IN_TEXT

from srv.agent.services.tool_contract import AgentTool, ToolHandler

RESOURCE_LIFECYCLE_ACTIONS = frozenset({"VALIDATE_RESOURCE", "PUBLISH_RESOURCE"})


def _invalid() -> Problem:
    return Problem(
        422, "AGENT_RESOURCE_INVALID", "Choose an exact resource draft and validation job"
    )


def _unavailable() -> Problem:
    return Problem(
        409, "VALIDATION_RECEIPT_UNAVAILABLE", "No matching managed validation receipt is available"
    )


def _permission(kind: str) -> Permission:
    if kind not in RESOURCE_LIFECYCLE_ACTIONS:
        raise _invalid()
    return Permission.PUBLISH if kind == "PUBLISH_RESOURCE" else Permission.EDIT


def _check_choice(action: dict[str, Any], context: dict[str, Any] | None) -> None:
    """模型只能选择目录里投影过的草稿、员工点名的资源或已确认的资源回执，目录中的基准修订不可自动更新。"""
    kind = action.get("type")
    if not isinstance(kind, str) or kind not in RESOURCE_LIFECYCLE_ACTIONS:
        raise _invalid()
    if validate_schema("AgentDraftOperations", action):
        raise _invalid()
    if context is None:
        return
    rid = action["resourceId"].lower()
    catalog = context.get("configurationCatalog", {})
    if rid in catalog:
        if action["revision"] != catalog[rid].get("revision"):
            raise _invalid()
        return
    named = {value.lower() for value in UUID_IN_TEXT.findall(context.get("request", ""))}
    previous = {
        (receipt.get("resourceId"), receipt.get("revision"))
        for item in context.get("history", [])
        if isinstance(receipt := item.get("receipt"), dict)
    }
    if rid not in named and (rid, action["revision"]) not in previous:
        raise _invalid()


def resource_lifecycle_tools(prepare: ToolHandler, progress: ToolHandler) -> dict[str, AgentTool]:
    """注册无副作用的准备与查询入口，供应商工具形状只包含必要标识，员工确认仍由独立的事务接口处理。"""
    defs = _schema()["$defs"]
    ref = {"$ref": "#/$defs/Id"}
    common = {
        "resourceId": ref,
        "revision": defs["AgentResourceDraftProposal"]["properties"]["revision"],
    }
    job = {"validationJobId": ref}

    def closed(fields: dict[str, Any]) -> dict[str, Any]:
        return {
            "type": "object",
            "properties": fields,
            "required": list(fields),
            "additionalProperties": False,
        }

    choices = [
        option
        for option in defs["AgentDraftOperations"]["oneOf"]
        if option.get("properties", {}).get("type", {}).get("const") in RESOURCE_LIFECYCLE_ACTIONS
    ]
    ids = {"Id": defs["Id"]}
    tools = (
        AgentTool(
            "prepare_resource_lifecycle_v1",
            "Prepare exact-revision validation or publication. Publication requires the successful validation job ID.",
            {**closed({"proposal": {"oneOf": choices}}), "$defs": ids},
            Permission.EDIT,
            prepare,
            "proposal",
        ),
        AgentTool(
            "get_validation_progress_v1",
            "Read one validation job or the current exact draft revision.",
            {
                "type": "object",
                "properties": {**job, **common},
                "additionalProperties": False,
                "oneOf": [closed(job), closed(common)],
                "$defs": ids,
            },
            Permission.VIEW,
            progress,
            "validation",
        ),
    )
    return {tool.name: tool for tool in tools}
