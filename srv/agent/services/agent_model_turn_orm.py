"""使用原生事务接纳并结算 Agent 的普通及流式模型尝试，以同一个持久围栏协调实际调用和回复。"""

import re
from collections.abc import Callable
from dataclasses import dataclass, field
from hashlib import sha256
from typing import Any
from uuid import uuid4

from django.db.models import QuerySet
from jsonschema import ValidationError

from srv.accounts.auth.authorization import Permission, WorkspaceScope
from srv.accounts.models import EmployeeRow
from srv.agent.models import AgentHistoryTurnRow, AgentSessionRow
from srv.agent.services.agent_attachments import ATTACHMENT_PROMPT, read_attachments
from srv.agent.services.agent_context import UUID_IN_TEXT
from srv.agent.services.agent_context_orm import build_native_context
from srv.agent.services.agent_model_orm import resolve_agent_model
from srv.agent.services.agent_reply_orm import accept_reply, accept_stream, turn_data
from srv.agent.services.agent_reply_stream import sanitize_stream_reply
from srv.agent.services.agent_response_policy import REPORT_DETAIL, agent_response_schema
from srv.agent.services.agent_run_operations import format_run_report
from srv.agent.services.agent_sessions import CONFIRMATION_SOURCE, update_automatic_title
from srv.agent.services.agent_tools import sanitize_proposal_output
from srv.agent.services.agent_turn_queries_orm import expire_turn, visible_form_fields
from srv.ai.models import AiGenerationRow
from srv.ai.providers import AGENT_ROUND_INPUT_LIMIT, DraftContext, ModelReply, ProviderGateway
from srv.ai.services.ai import AGENT_PURPOSE, settled_model_usage
from srv.ai.services.budget import micros, priced
from srv.ai.services.output_policy import sanitize
from srv.ai.services.provider_orm import model_provider_key, reserve_model_usage
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.notifications.notification_write_orm import record_agent_reply
from srv.operations.audit_context import audit_actor
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.services.access_orm import authorize_workspace_member


@dataclass(frozen=True)
class TurnReservation:
    """冻结付费尝试和原始授权范围，跨外部网络阶段仅携带必要字段，并在调试表示中隐藏密钥及附件。"""

    id: str
    session_id: str
    attempt_id: str
    employee_id: str
    provider_id: str
    provider_revision: int
    input_bound: int
    config: dict[str, Any] = field(repr=False)
    key: str = field(repr=False)
    context: dict[str, Any] = field(repr=False)
    draft: DraftContext = field(repr=False)
    start: dict[str, Any] = field(repr=False)


def owned_session(
    alias: str, workspace_id: str, employee_id: str, session_id: str
) -> AgentSessionRow:
    """只接受当前员工在已选工作区内的活动会话，跨工作区和跨员工查找返回与不存在相同的结果。"""
    owner = (
        AgentSessionRow.objects.using(alias)
        .filter(business_id=session_id.lower(), workspace_id=workspace_id, user_id=employee_id)
        .first()
    )
    if owner is None:
        raise Problem(404, "AGENT_SESSION_NOT_FOUND", "Conversation session not found")
    if owner.archived:
        raise Problem(409, "AGENT_SESSION_ARCHIVED", "Conversation session is archived")
    return owner


def visible_turn(
    alias: str, workspace: WorkspaceRow, owner: AgentSessionRow, turn: AgentHistoryTurnRow
) -> dict[str, Any]:
    """公开轮次使用原持久正文，并按员工当前有效角色投影仍可打开的表单入口及历史操作回执。"""
    return {**turn_data(turn), **visible_form_fields(alias, workspace, owner, turn)}


def admit(
    alias: str,
    settings: Settings,
    scope: WorkspaceScope,
    session_id: str,
    req: dict[str, Any],
    employee: EmployeeRow,
    system: str,
    tools: list[dict[str, Any]] | None = None,
    max_rounds: int = 1,
) -> TurnReservation | dict[str, Any]:
    """安装事务复核会话归属、幂等意图和供应商预算，先持久化唯一尝试及审计，再允许发出网络请求。"""
    employee_id = employee.business_id
    workspace = authorize_workspace_member(
        alias, employee_id, scope.workspace_id, Permission.EDIT, write=True
    )
    owner = owned_session(alias, scope.workspace_id, employee_id, session_id)
    if req.get("expectedProposalId"):
        raise Problem(400, "INVALID_REQUEST", "Only a confirmation can target a proposal")
    attachments = read_attachments(req.get("attachments"))
    actor = audit_actor()
    pending = expire_turn(alias, owner, actor)
    request_id = req["requestId"].lower()
    delegation = req.get("delegationMode", "AUTO")
    existing = (
        AgentHistoryTurnRow.objects.using(alias)
        .filter(session_id=owner.business_id, request_id=request_id)
        .first()
    )
    if existing is not None:
        recorded_fingerprint = (
            existing.attachment_fingerprint if existing.has_attachment_fingerprint else None
        )
        recorded_delegation = existing.delegation_mode if existing.has_delegation_mode else "AUTO"
        if (
            existing.text != req["text"]
            or (existing.receipt or {}).get(CONFIRMATION_SOURCE) is not None
            or recorded_fingerprint != attachments.fingerprint
            or recorded_delegation != delegation
        ):
            raise Problem(
                409, "IDEMPOTENCY_CONFLICT", "This request ID already represents different intent"
            )
        return visible_turn(alias, workspace, owner, existing)
    if pending is not None:
        raise Problem(409, "AGENT_TURN_BUSY", "Wait for the current turn to finish")

    turn_id = str(uuid4())
    observed = database_utc(alias)
    provider = resolve_agent_model(alias, scope.workspace_id, settings)
    config = dict(provider.config)
    attachments.require_vision(config)
    key = model_provider_key(settings, provider)
    context = build_native_context(alias, owner, workspace, req["text"], attachments.materials)
    draft = DraftContext(
        sanitize(context, {key}),
        agent_response_schema(),
        config["maxOutputTokens"],
        system + ATTACHMENT_PROMPT if attachments.metadata else system,
        attachments.images,
    )
    bound = (
        draft.input_bound()
        if tools is None
        else ProviderGateway(config, key).agent_input_bound(draft, tools)
    )
    max_input = 262144 if tools is None else AGENT_ROUND_INPUT_LIMIT
    input_bound = bound * max_rounds
    output_bound = draft.max_output_tokens * max_rounds
    reserve = priced(input_bound, output_bound, config)
    if bound > max_input or reserve > micros(config["maxRequestUsd"]):
        raise Problem(
            422, "AI_REQUEST_LIMIT", "Conversation context exceeds the Provider request limit"
        )
    data = {"inputTokenBound": input_bound, "providerRevision": provider.revision}
    if tools is not None:
        data["outputTokenBound"] = output_bound
    usage = reserve_model_usage(
        alias,
        provider,
        employee_id,
        actor=actor,
        request_id=str(uuid4()),
        request_hash=sha256(turn_id.encode()).hexdigest(),
        purpose=AGENT_PURPOSE,
        reserve=reserve,
        data=data,
    )
    turn = AgentHistoryTurnRow.objects.using(alias).create(
        business_id=turn_id,
        session_id=owner.business_id,
        request_id=request_id,
        text=req["text"],
        created_at=observed,
        status="RUNNING",
        provider_id=provider.business_id,
        has_provider_id=True,
        provider_revision=provider.revision,
        has_provider_revision=True,
        attempt_id=usage.business_id,
        has_attempt_id=True,
        related_run_id="",
        has_related_run_id=False,
        error_code="",
        has_error_code=False,
        workspace_capability="",
        has_workspace_capability=False,
        delegation_mode=delegation,
        has_delegation_mode=True,
        attachments=attachments.public_metadata(key),
        attachment_fingerprint=attachments.fingerprint or "",
        has_attachment_fingerprint=attachments.fingerprint is not None,
        created_by=actor,
        updated_by=actor,
    )
    record_domain_audit(
        alias,
        actor,
        "agent.call_reserved",
        turn_id,
        actor_id=employee_id,
        workspace_id=scope.workspace_id,
    )
    return TurnReservation(
        turn_id,
        owner.business_id,
        usage.business_id,
        employee_id,
        provider.business_id,
        provider.revision,
        input_bound,
        config,
        key,
        context,
        draft,
        turn_data(turn),
    )


def _attempts(alias: str, reserved: TurnReservation) -> QuerySet[AgentHistoryTurnRow]:
    return AgentHistoryTurnRow.objects.using(alias).filter(
        business_id=reserved.id,
        session_id=reserved.session_id,
        has_attempt_id=True,
        attempt_id=reserved.attempt_id,
        provider_id=reserved.provider_id,
        has_provider_id=True,
        provider_revision=reserved.provider_revision,
        has_provider_revision=True,
    )


def _require_provider(
    alias: str, settings: Settings, scope: WorkspaceScope, reserved: TurnReservation
) -> None:
    provider = resolve_agent_model(alias, scope.workspace_id, settings)
    if (provider.business_id, provider.revision) != (
        reserved.provider_id,
        reserved.provider_revision,
    ):
        raise Problem(409, "AI_PROVIDER_CHANGED", "Provider selection changed during the call")


def authorize_attempt(
    alias: str,
    settings: Settings,
    scope: WorkspaceScope,
    reserved: TurnReservation,
    employee: EmployeeRow,
) -> None:
    """发送模型请求或任意流式增量前，在独立事务复核原身份、会话、尝试、模型修订及当前出口许可。"""
    if employee.business_id != reserved.employee_id:
        raise Problem(401, "AUTHENTICATION_REQUIRED", "Please sign in")
    authorize_workspace_member(alias, employee.business_id, scope.workspace_id, Permission.EDIT)
    owned_session(alias, scope.workspace_id, employee.business_id, reserved.session_id)
    require_active_attempt(alias, settings, scope, reserved)


def require_active_attempt(
    alias: str,
    settings: Settings,
    scope: WorkspaceScope,
    reserved: TurnReservation,
) -> None:
    """在已经复核会话和领域权限的工具事务内，比对已持久化的尝试编号、运行状态及当前供应商修订。"""
    if not _attempts(alias, reserved).filter(status="RUNNING").exists():
        raise Problem(409, "AGENT_ATTEMPT_CHANGED", "Conversation attempt is no longer active")
    _require_provider(alias, settings, scope, reserved)


def _accept_stream(
    alias: str,
    settings: Settings,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    turn: AgentHistoryTurnRow,
    reply: ModelReply,
    key: str,
    thinking: str | None,
    stream: dict[str, Any],
) -> None:
    reply_text = sanitize_stream_reply(reply.output, {key})
    report = stream.get("report")
    requested = UUID_IN_TEXT.findall(turn.text)
    if (
        report
        and not stream.get("proposal")
        and REPORT_DETAIL.search(turn.text)
        and report.get("runId") == stream.get("relatedRunId")
        and (not requested or {rid.lower() for rid in requested} == {report["runId"]})
    ):
        reply_text = format_run_report(
            report, chinese=bool(re.search(r"[\u3400-\u9fff]", turn.text))
        )
    accept_stream(
        alias,
        settings,
        workspace,
        employee,
        turn,
        reply_text,
        stream.get("proposal"),
        stream.get("relatedRunId"),
        stream.get("steps"),
        thinking,
        stream.get("workspaceCapability"),
    )


def finish(
    alias: str,
    settings: Settings,
    scope: WorkspaceScope,
    reserved: TurnReservation,
    current_employee: Callable[[str], EmployeeRow],
    reply: ModelReply | None,
    denied: Problem | None,
    thinking: str | None = None,
    stream: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], Problem | None]:
    """在同一安装写锁内结算用量、轮次、标题、通知与审计，员工撤权后仍记录已知费用而不交付回复。"""
    turn = _attempts(alias, reserved).first()
    usage = (
        AiGenerationRow.objects.using(alias)
        .filter(
            business_id=reserved.attempt_id,
            workspace_id=scope.workspace_id,
            actor_id=reserved.employee_id,
            provider_id=reserved.provider_id,
            purpose=AGENT_PURPOSE,
        )
        .first()
    )
    if turn is None or usage is None:
        raise Problem(409, "AGENT_ATTEMPT_CHANGED", "Conversation attempt was replaced")
    data = dict(usage.data)
    cost = settled_model_usage(reply, data, reserved.config)
    if cost is not None:
        usage.cost_micros, usage.has_cost_micros = cost, True
        usage.data = data
    employee = None
    owner = None
    workspace = None
    if denied is None:
        try:
            employee = current_employee(alias)
            if employee.business_id != reserved.employee_id:
                raise Problem(401, "AUTHENTICATION_REQUIRED", "Please sign in")
            workspace = authorize_workspace_member(
                alias, employee.business_id, scope.workspace_id, Permission.EDIT, write=True
            )
            owner = owned_session(alias, scope.workspace_id, employee.business_id, turn.session_id)
        except Problem as problem:
            denied = problem
    actor = audit_actor()
    if turn.status == "RUNNING":
        error = denied.code if denied else None
        if denied is None:
            assert workspace is not None and employee is not None and owner is not None
            try:
                _require_provider(alias, settings, scope, reserved)
                if reply is None or reply.error_code:
                    raise Problem(
                        502,
                        (reply.error_code if reply else None) or "AI_PROVIDER_ERROR",
                        "Provider call failed",
                    )
                if stream is not None:
                    _accept_stream(
                        alias,
                        settings,
                        workspace,
                        employee,
                        turn,
                        reply,
                        reserved.key,
                        thinking,
                        stream,
                    )
                else:
                    accept_reply(
                        alias,
                        settings,
                        workspace,
                        employee,
                        turn,
                        sanitize_proposal_output(reply.output, {reserved.key}),
                        reserved.draft.context,
                        thinking,
                    )
            except Problem as problem:
                error = problem.code
            except (ValidationError, ValueError, RecursionError):
                error = "AGENT_OUTPUT_INVALID"
        turn.status = "FAILED" if error else "COMPLETED"
        turn.error_code = error or ""
        turn.has_error_code = error is not None
        turn.updated_by = actor
        turn.save(
            using=alias,
            update_fields=[
                "status",
                "error_code",
                "has_error_code",
                "updated_by",
                "reply",
                "proposal",
                "related_run_id",
                "has_related_run_id",
                "steps",
                "reasoning_summary",
                "workspace_capability",
                "has_workspace_capability",
            ],
        )
        usage.status = "FAILED" if error else "SUCCEEDED"
        if not error and owner is not None:
            previous = owner.title
            update_automatic_title(owner, sanitize(turn.text, {reserved.key}))
            if owner.title != previous:
                owner.updated_by = actor
                owner.save(using=alias, update_fields=["title", "updated_by"])
            record_agent_reply(
                alias,
                actor,
                owner.workspace_id,
                owner.user_id,
                owner.business_id,
                turn.business_id,
                turn.reply,
            )
        record_domain_audit(
            alias,
            actor,
            "agent.call_finished",
            turn.business_id,
            actor_id=usage.actor_id,
            workspace_id=scope.workspace_id,
        )
    usage.updated_by = actor
    usage.save(
        using=alias,
        update_fields=["status", "cost_micros", "has_cost_micros", "data", "updated_by"],
    )
    if denied is None:
        assert workspace is not None and owner is not None
        return visible_turn(alias, workspace, owner, turn), None
    return turn_data(turn), denied
