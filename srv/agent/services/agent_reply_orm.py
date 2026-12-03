"""在原调用的结算事务内，根据当前授权及公开契约验证模型回复，确认整个结果可存储后再赋值。"""

from typing import Any

from jsonschema import Draft202012Validator, FormatChecker

from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.accounts.models import EmployeeRow
from srv.agent.models import AgentHistoryTurnRow
from srv.agent.services.agent_capabilities import workspace_form_payload, workspace_form_rule
from srv.agent.services.agent_context import UUID_IN_TEXT
from srv.agent.services.agent_proposals_orm import (
    lifecycle_proposal,
    load_run,
    plan_proposal,
    require_permission,
    resource_batch_proposal,
    resource_draft_proposal,
    run_operation_proposal,
)
from srv.agent.services.agent_resource_batch import RESOURCE_BATCH_ACTION
from srv.agent.services.agent_resource_drafts import RESOURCE_ACTION
from srv.agent.services.agent_resource_lifecycle import RESOURCE_LIFECYCLE_ACTIONS
from srv.agent.services.agent_response_policy import (
    RUN_REQUEST,
    agent_response_schema,
    asks_for_report,
)
from srv.agent.services.agent_run_operations import RUN_ACTIONS
from srv.agent.services.agent_sessions import turn_payload
from srv.config.settings import Settings
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.core.validation import validate_api
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.services.access_orm import workspace_actor


def turn_data(row: AgentHistoryTurnRow) -> dict[str, Any]:
    """公开已持久化的回复、工具步骤和脱敏思考摘要，并按存在标志省略并未实际记录的可选字段。"""
    return turn_payload(
        row.business_id,
        row.text,
        row.status,
        row.created_at,
        proposal=row.proposal,
        receipt=row.receipt,
        delegation_mode=row.delegation_mode if row.has_delegation_mode else None,
        reply=row.reply,
        errorCode=row.error_code if row.has_error_code else None,
        providerId=row.provider_id if row.has_provider_id else None,
        providerRevision=row.provider_revision if row.has_provider_revision else None,
        relatedRunId=row.related_run_id if row.has_related_run_id else None,
        thinking=row.reasoning_summary,
        steps=row.steps,
        attachments=row.attachments,
    )


def native_workspace_form(
    workspace: WorkspaceRow, employee: EmployeeRow, capability: str
) -> dict[str, str]:
    """按当前工作区角色与归档状态核对表单入口，员工只有保有该领域的操作能力时才能收到入口。"""
    permission, write = workspace_form_rule(capability, opening=True)
    scope = WorkspaceScope(workspace.business_id)
    Authorization.require(workspace_actor(employee.business_id, workspace), scope, permission)
    if write and workspace.archived:
        raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")
    return workspace_form_payload(workspace.business_id, capability)


def accept_stream(
    _alias: str,
    _settings: Settings,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    turn: AgentHistoryTurnRow,
    reply_text: object,
    proposal: dict[str, Any] | None,
    related_run_id: str | None,
    steps: list[dict[str, Any]] | None,
    thinking: str | None,
    capability: str | None = None,
) -> None:
    """在整个流式回复校验成功后一次赋值，契约拒绝时不留下部分回复、提议、报告编号或工具步骤。"""
    if not isinstance(reply_text, str) or not reply_text.strip():
        raise Problem(422, "AGENT_OUTPUT_INVALID", "Conversation reply is empty")
    form = native_workspace_form(workspace, employee, capability) if capability else None
    fields = {
        "proposal": proposal,
        "relatedRunId": related_run_id,
        "steps": steps,
        "thinking": thinking,
        "workspaceForm": form,
    }
    payload = {
        **turn_data(turn),
        "status": "COMPLETED",
        "reply": reply_text,
        **{field: value for field, value in fields.items() if value is not None},
    }
    canonical_bytes(payload)
    validate_api("AgentTurnDTO", payload)
    turn.reasoning_summary = thinking
    turn.steps = steps
    turn.workspace_capability = capability or ""
    turn.has_workspace_capability = capability is not None
    turn.reply = reply_text
    turn.proposal = proposal
    turn.related_run_id = related_run_id or ""
    turn.has_related_run_id = related_run_id is not None


def _run_reply(
    alias: str, workspace: WorkspaceRow, employee: EmployeeRow, identifiers: list[str]
) -> str:
    """报告简述仅采用同一事务下当前授权的真实运行状态，避免模型提供替代编号或虚构执行结论。"""
    require_permission(workspace, employee, Permission.VIEW)
    lines = []
    for identifier in identifiers:
        run = load_run(alias, workspace, identifier)
        lines.append(f"Run {identifier} · {run.state} · {run.outcome or '—'}")
    return "\n".join(lines)


def _requested_report(
    alias: str,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    prompt: str,
    available: set[str],
) -> tuple[str, str | None]:
    """员工点名的运行必须在本轮可见报告范围，历史只有一个可见目标时才允许用它补全未明确的标识。"""
    chinese = any("\u4e00" <= character <= "\u9fff" for character in prompt)
    unavailable = (
        "无法核实指定运行。请核对运行 ID 和工作区访问权限。"
        if chinese
        else "I could not verify the requested Run. Check the Run ID and Workspace access."
    )
    requested = list(dict.fromkeys(match.lower() for match in UUID_IN_TEXT.findall(prompt)))
    if requested and not set(requested) <= available:
        return unavailable, None
    if not requested and len(available) != 1:
        return (
            (
                "要查看哪次运行？请提供运行 ID。"
                if chinese
                else "Which Run do you want to inspect? Include its Run ID."
            ),
            None,
        )
    identifiers = requested or list(available)
    try:
        return _run_reply(alias, workspace, employee, identifiers), identifiers[0]
    except Problem as problem:
        if problem.status not in {403, 404, 410}:
            raise
        return unavailable, None


def accept_reply(
    alias: str,
    settings: Settings,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    turn: AgentHistoryTurnRow,
    output: dict[str, Any],
    context: dict[str, Any],
    thinking: str | None,
) -> None:
    """根据原模型上下文、当前授权和持久业务事实准备完整答复，全部字段通过契约前不改写现有轮次。"""
    canonical_bytes(output)
    Draft202012Validator(agent_response_schema(), format_checker=FormatChecker()).validate(output)
    if not output["reply"].strip():
        raise Problem(422, "AGENT_OUTPUT_INVALID", "Conversation reply is empty")
    available = {item["runId"] for item in context["runs"]}
    candidate = output.get("proposal")
    kind = candidate["type"] if candidate else None
    launching = kind in ({"RUN_ONCE", "TRIGGER_PLAN"} | RUN_ACTIONS) and RUN_REQUEST.search(
        turn.text.lstrip()
    )
    wants_report = not launching and asks_for_report(turn.text)
    reply = output["reply"]
    if wants_report:
        reply, related = _requested_report(alias, workspace, employee, turn.text, available)
    else:
        related = output.get("relatedRunId")
        if related is not None and related not in available:
            raise Problem(
                422,
                "AGENT_RUN_UNAVAILABLE",
                "The selected Run is outside this conversation context",
            )
        if related and candidate is None:
            reply = _run_reply(alias, workspace, employee, [related])
    proposal = None
    if candidate and (not wants_report or related):
        if kind == RESOURCE_ACTION:
            proposal = resource_draft_proposal(alias, workspace, employee, candidate, context)
        elif kind == RESOURCE_BATCH_ACTION:
            proposal = resource_batch_proposal(alias, workspace, employee, candidate, context)
        elif kind in RESOURCE_LIFECYCLE_ACTIONS:
            proposal = lifecycle_proposal(alias, settings, workspace, employee, candidate, context)
        elif kind in RUN_ACTIONS:
            proposal = run_operation_proposal(alias, workspace, employee, candidate, context)
        else:
            try:
                proposal = plan_proposal(alias, workspace, employee, candidate, context)
            except Problem as problem:
                if problem.code != "AGENT_NO_MATCHING_CASE":
                    raise
                if not wants_report:
                    reply = problem.message
    form = output.get("workspaceForm")
    accept_stream(
        alias,
        settings,
        workspace,
        employee,
        turn,
        reply,
        proposal,
        related,
        None,
        thinking,
        form["capability"] if form else None,
    )
