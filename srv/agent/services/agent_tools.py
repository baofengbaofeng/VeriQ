"""Define versioned model operation names, inputs, and server handlers.

Existing HTTP route parameters and implementations do not determine the model tool call shape.
"""

from typing import Any

from srv.accounts.auth.authorization import Permission
from srv.agent.services.agent_capabilities import workspace_form_tool
from srv.agent.services.agent_resource_batch import RESOURCE_BATCH_ACTION, resource_batch_tool
from srv.agent.services.agent_resource_drafts import RESOURCE_ACTION, find_configuration
from srv.agent.services.agent_resource_lifecycle import resource_lifecycle_tools
from srv.agent.services.agent_run_operations import project_run_report
from srv.agent.services.agent_validation_queries_orm import validation_progress
from srv.agent.services.domain_evidence import domain_evidence_tools
from srv.agent.services.tool_contract import AgentTool, ToolExecution
from srv.ai.services.output_policy import sanitize
from srv.core.contracts import _schema
from srv.core.problem import Problem


def _arguments(
    fields: dict[str, Any], required: list[str], definitions: dict[str, Any]
) -> dict[str, Any]:
    """Operations reuse one closed input shape.

    Shared definitions embed only the parts this operation needs, keeping the tool parameters sent
    to the provider bounded.
    """
    return {
        "type": "object",
        "properties": fields,
        "required": required,
        "additionalProperties": False,
        "$defs": definitions,
    }


def _run_status(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """Run queries return only statuses and conclusions the employee may read in this workspace.

    Reports and raw artifacts keep their independent entry points.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.agent.services.agent_proposals_orm import load_run, require_permission

    require_permission(call.workspace, call.employee, Permission.VIEW)
    run = load_run(call.alias, call.workspace, args["runId"].lower())
    return {"runId": run.business_id, "state": run.state, "outcome": run.outcome}


def _find(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """Resource discovery is handled by this workspace's catalog query.

    The tool provides only actually projected bounded candidates and safe draft structures for
    explicitly selected resources.
    """
    return find_configuration(
        call.alias, call.workspace.business_id, args, call.context, call.protected
    )


def _run_report(call: ToolExecution, args: dict[str, Any], *, diagnose: bool) -> dict[str, Any]:
    """Reuse the employee's official report retention and current gates.

    Then trim to the summary, state, and public evidence references allowed to be sent to the model.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.agent.services.agent_proposals_orm import load_run, require_permission

    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.reports.services.run_report_orm import RunReport

    require_permission(call.workspace, call.employee, Permission.VIEW)
    run = load_run(call.alias, call.workspace, args["runId"].lower())
    report = RunReport(call.alias, call.workspace, run).full()
    return project_run_report(report, diagnose=diagnose)


def _read_report(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """Choose the exact run's real result and gates.

    The model receives bounded statistics and recent attempt references; raw report evidence remains
    subject to independent access rights.
    """
    return _run_report(call, args, diagnose=False)


def _diagnose_report(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """Count anomalies from the same official report using full authorized facts.

    Failed cases and recent attempts are then emitted within limits for employee evidence review.
    """
    return _run_report(call, args, diagnose=True)


def _prepare_run(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """Recheck the run scope and actual rerun conditions.

    The employee-reviewed report reference is then frozen; run side effects only occur in an
    independent confirmation transaction.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.agent.services.agent_proposals_orm import run_operation_proposal

    return run_operation_proposal(
        call.alias, call.workspace, call.employee, args["proposal"], call.context
    )


def _execution_preview(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """Execution plan proposals reuse approved candidates and the latest revision.

    Actual confirmation still revalidates device permissions and the same case combination.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.agent.services.agent_proposals_orm import plan_proposal

    return plan_proposal(call.alias, call.workspace, call.employee, args["proposal"], call.context)


def _resource_preview(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """Reject the whole proposal when it contains the current provider key or its encoded value.

    A redacted, incomplete draft must not be mistaken as saveable.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.agent.services.agent_proposals_orm import resource_draft_proposal

    sanitized = sanitize_proposal_output(args, call.protected)
    return resource_draft_proposal(
        call.alias, call.workspace, call.employee, sanitized["proposal"], call.context
    )


def _open_form(call: ToolExecution, arguments: dict[str, Any]) -> dict[str, Any]:
    """Generate registered form entry points only from the employee's actual workspace permissions.

    The model cannot specify recipients or external addresses.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.agent.services.agent_reply_orm import native_workspace_form

    return native_workspace_form(call.workspace, call.employee, arguments["capability"])


def _prepare_batch(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """Reject the entire pending proposal when any draft uses protected values or unauthorized references.

    The preparation stage does not modify already persisted drafts.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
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
    """Prepare validation or publish actions at the exact revision.

    Frozen hashes and managed receipts come from domain queries for later employee confirmation.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.agent.services.agent_proposals_orm import lifecycle_proposal

    return lifecycle_proposal(
        call.alias, call.settings, call.workspace, call.employee, args["proposal"], call.context
    )


def _validation_progress(call: ToolExecution, args: dict[str, Any]) -> dict[str, Any]:
    """Let employees with workspace view permission query a single job or draft revision.

    The response contains only public business status and validation receipts.
    """
    # Defer model-dependent imports until Django has populated the app registry.
    # pylint: disable-next=import-outside-toplevel
    from srv.agent.services.agent_proposals_orm import require_permission

    require_permission(call.workspace, call.employee, Permission.VIEW)
    return validation_progress(call.alias, call.workspace, call.employee, args, call.settings)


def sanitize_proposal_output(output: object, protected: set[str]) -> dict[str, Any]:
    """Chat text and plans continue to use redacted copies.

    A full draft that was redacted must be rejected from saving so silently replaced configuration is
    never confirmed.
    """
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
    """List the versioned business capabilities currently registered.

    The provider sees only explicitly public tool names, parameters, and usage descriptions.
    """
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
        **{tool.name: tool for tool in domain_evidence_tools(definitions)},
    }


def resolve_tool(tools: dict[str, AgentTool], name: str) -> AgentTool:
    """Resolve only published versioned tool names.

    Unknown versions, old names, and unregistered commands are rejected with a fixed error.
    """
    tool = tools.get(name)
    if tool is None:
        raise Problem(400, "AGENT_TOOL_UNKNOWN", "Unknown agent tool")
    return tool
