"""定义版本化模型操作名称、入参和服务端处理函数，既有 HTTP 路由的参数及实现不会决定模型工具的调用形状。"""

from typing import Any


from srv.accounts.auth.authorization import Permission
from srv.agent.services.agent_capabilities import workspace_form_tool
from srv.agent.services.agent_resource_batch import RESOURCE_BATCH_ACTION, resource_batch_tool
from srv.agent.services.agent_resource_drafts import RESOURCE_ACTION, find_configuration
from srv.agent.services.agent_resource_lifecycle import resource_lifecycle_tools
from srv.agent.services.tool_contract import AgentTool, ToolExecution
from srv.ai.services.output_policy import sanitize
from srv.core.contracts import _schema
from srv.core.problem import Problem


def _arguments(
    fields: dict[str, Any], required: list[str], definitions: dict[str, Any]
) -> dict[str, Any]:
    """各操作复用同一封闭输入形状，公用定义只嵌入这一操作所需的部分以保持发给供应商的工具参数有界。"""
    return {
        "type": "object",
        "properties": fields,
        "required": required,
        "additionalProperties": False,
        "$defs": definitions,
    }


def _run_status(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """运行查询仅返回当前员工在本工作区实际有权读取的运行状态和结论，保持报告及原始制品的独立入口。"""
    from srv.agent.services.agent_proposals_orm import load_run, require_permission

    require_permission(call.workspace, call.employee, Permission.VIEW)
    run = load_run(call.alias, call.workspace, args["runId"].lower())
    return {"runId": run.business_id, "state": run.state, "outcome": run.outcome}


def _find(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """资源发现由本工作区目录查询处理，工具仅提供实际已投影的有界候选和明确选中资源的安全草稿结构。"""
    return find_configuration(
        call.alias, call.workspace.business_id, args, call.context, call.protected
    )


def _run_report(call: ToolExecution, args: dict[str, Any], *, diagnose: bool) -> dict[str, Any]:
    """复用员工正式报告的保留期与当前门禁，再裁剪只允许发送给模型的摘要、状态和公开证据引用。"""
    from srv.agent.services.agent_proposals_orm import load_run, require_permission
    from srv.agent.services.agent_run_operations import project_run_report
    from srv.reports.services.run_report_orm import RunReport

    require_permission(call.workspace, call.employee, Permission.VIEW)
    run = load_run(call.alias, call.workspace, args["runId"].lower())
    report = RunReport(call.alias, call.workspace, run).full()
    return project_run_report(report, diagnose=diagnose)


def _read_report(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """选择确切运行的真实结果和门禁，向模型交付有界统计和最近尝试引用，原始报告证据仍受独立访问权约束。"""
    return _run_report(call, args, diagnose=False)


def _diagnose_report(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """从同一正式报告按完整授权事实统计异常，再按限额输出失败用例和近期尝试，以供员工回查证据。"""
    return _run_report(call, args, diagnose=True)


def _prepare_run(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """复核运行范围和实际可重跑条件，再冻结员工审阅的原报告引用，运行副作用只发生于独立确认事务。"""
    from srv.agent.services.agent_proposals_orm import run_operation_proposal

    return run_operation_proposal(
        call.alias, call.workspace, call.employee, args["proposal"], call.context
    )


def _execution_preview(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """执行计划提议沿用获准候选和最新修订，实际确认仍重新验证设备权限与同一组用例组合。"""
    from srv.agent.services.agent_proposals_orm import plan_proposal

    return plan_proposal(call.alias, call.workspace, call.employee, args["proposal"], call.context)


def _resource_preview(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """提议中出现当前供应商密钥或其编码值时整份拒绝，避免替换敏感字符串后还把残缺草稿误认为可以保存。"""
    from srv.agent.services.agent_proposals_orm import resource_draft_proposal

    sanitized = sanitize_proposal_output(args, call.protected)
    return resource_draft_proposal(
        call.alias, call.workspace, call.employee, sanitized["proposal"], call.context
    )


def _open_form(call: ToolExecution, arguments: dict[str, Any]) -> dict[str, Any]:
    """仅按当前员工在本工作区的实际权限生成已登记表单入口，模型无法指定接收人或外部地址。"""
    from srv.agent.services.agent_reply_orm import native_workspace_form

    return native_workspace_form(call.workspace, call.employee, arguments["capability"])


def _prepare_batch(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """在任何草稿使用保护值或未经授权引用时拒绝整组待审提议，准备阶段不修改已持久草稿。"""
    from srv.agent.services.agent_proposals_orm import resource_batch_proposal

    proposal = args["proposal"]
    if sanitize(proposal, call.protected) != proposal:
        raise Problem(
            422, "AGENT_RESOURCE_INVALID", "Remove secrets from the proposed configuration"
        )
    return resource_batch_proposal(
        call.alias, call.workspace, call.employee, proposal, call.context
    )


def _prepare_lifecycle(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """准备准确修订的校验或发布动作，冻结摘要和受管回执由领域查询生成供后续员工确认。"""
    from srv.agent.services.agent_proposals_orm import lifecycle_proposal

    return lifecycle_proposal(
        call.alias, call.settings, call.workspace, call.employee, args["proposal"], call.context
    )


def _validation_progress(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """允许具备工作区查看权的员工查询单一作业或草稿修订，响应只包含可公开的业务状态及校验回执。"""
    from srv.agent.services.agent_proposals_orm import require_permission
    from srv.agent.services.agent_validation_queries_orm import validation_progress

    require_permission(call.workspace, call.employee, Permission.VIEW)
    return validation_progress(call.alias, call.workspace, call.employee, args, call.settings)


def sanitize_proposal_output(output: object, protected: set[str]) -> dict[str, Any]:
    """聊天文本与计划继续使用脱敏副本，完整草稿发生脱敏时须拒绝保存，避免确认经过静默替换的配置值。"""
    sanitized = sanitize(output, protected)
    proposal = output.get("proposal") if isinstance(output, dict) else None
    if (
        isinstance(proposal, dict)
        and proposal.get("type") in {RESOURCE_ACTION, RESOURCE_BATCH_ACTION}
        and (not isinstance(sanitized, dict) or sanitized.get("proposal") != proposal)
    ):
        raise Problem(
            422, "AGENT_RESOURCE_INVALID", "Remove secrets from the proposed configuration"
        )
    if not isinstance(sanitized, dict):
        raise Problem(422, "AGENT_OUTPUT_INVALID", "Expected an object for agent output")
    return sanitized


def configuration_tools(definitions: dict[str, Any]) -> dict[str, AgentTool]:
    """列出目前已登记的版本化业务能力，供应商只看到明确公开的工具名称、参数和用途说明。"""
    ids = {"Id": definitions["Id"]}
    plan_defs = {
        k: definitions[k] for k in ("Id", "Browser", "AgentRunSelection", "DraftPlanProposal")
    }
    resource_defs = {
        k: definitions[k]
        for k in ("Id", "Key", "AgentConfigurableResourceKind", "AgentResourceDraftProposal")
    }
    tools = (
        workspace_form_tool(_open_form),
        resource_batch_tool(_prepare_batch),
        AgentTool(
            "get_run_report_v1",
            "Read the bounded authoritative report and gate for an exact Run.",
            _arguments({"runId": {"$ref": "#/$defs/Id"}}, ["runId"], ids),
            Permission.VIEW,
            _read_report,
            "run",
        ),
        AgentTool(
            "diagnose_run_v1",
            "Read bounded failing cases, attempts and assertion evidence for an exact Run.",
            _arguments({"runId": {"$ref": "#/$defs/Id"}}, ["runId"], ids),
            Permission.VIEW,
            _diagnose_report,
            "run",
        ),
        AgentTool(
            "prepare_run_operation_v1",
            "Prepare cancellation or a repeat of a supported completed Run for review.",
            _arguments(
                {"proposal": _schema()["$defs"]["AgentDraftOperations"]["oneOf"][0]},
                ["proposal"],
                ids,
            ),
            Permission.EXECUTE,
            _prepare_run,
            "proposal",
        ),
        AgentTool(
            "get_run_status_v1",
            "读取指定运行的当前状态和结果摘要。",
            _arguments({"runId": {"$ref": "#/$defs/Id"}}, ["runId"], ids),
            Permission.VIEW,
            _run_status,
            "run",
        ),
        AgentTool(
            "find_configuration_v1",
            "按资源种类、名称子串或精确资源 ID 查找当前空间的配置候选和草稿修订，返回安全结构。",
            _arguments(
                {
                    "kind": _schema()["$defs"]["ResourceKind"],
                    "query": {"type": "string", "minLength": 1, "maxLength": 120},
                    "resourceId": {"$ref": "#/$defs/Id"},
                },
                [],
                ids,
            ),
            Permission.EDIT,
            _find,
            "catalog",
        ),
        AgentTool(
            "prepare_execution_action_v1",
            "为员工准备待确认的保存计划或运行提议，工具只校验候选和内容，不执行写入。",
            _arguments(
                {"proposal": {"$ref": "#/$defs/DraftPlanProposal"}}, ["proposal"], plan_defs
            ),
            Permission.EDIT,
            _execution_preview,
            "proposal",
        ),
        AgentTool(
            "prepare_resource_draft_v1",
            "准备完整资源草稿，已有草稿要求 resourceId 和 revision。仅员工确认后才保存。",
            _arguments(
                {"proposal": {"$ref": "#/$defs/AgentResourceDraftProposal"}},
                ["proposal"],
                resource_defs,
            ),
            Permission.EDIT,
            _resource_preview,
            "resource_proposal",
        ),
    )
    return {
        **{tool.name: tool for tool in tools},
        **resource_lifecycle_tools(_prepare_lifecycle, _validation_progress),
    }


def resolve_tool(tools: dict[str, AgentTool], name: str) -> AgentTool:
    """仅解析已公开的版本化工具名称，未知版本、旧名称和没有登记的命令均以固定错误拒绝。"""
    tool = tools.get(name)
    if tool is None:
        raise Problem(400, "AGENT_TOOL_UNKNOWN", "Unknown agent tool")
    return tool
