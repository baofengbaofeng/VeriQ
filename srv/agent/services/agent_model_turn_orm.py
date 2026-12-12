"""Use native transactions to admit and settle Agent normal and streaming model attempts.

One persistent fence coordinates the actual call and reply.
"""

import re
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from datetime import datetime
from hashlib import sha256
from typing import Any
from uuid import uuid4

from django.db.models import QuerySet
from jsonschema import ValidationError

from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.accounts.models import EmployeeRow
from srv.persistence.attachment_storage import attachment_fields, schedule_publication
from srv.agent.models import AgentAttachmentRow, AgentHistoryTurnRow, AgentSessionRow
from srv.agent.services.agent_attachments import (
    ATTACHMENT_PROMPT,
    AgentAttachments,
    read_attachments,
)
from srv.agent.services.agent_requirement_attachments import (
    PreparedOriginals,
    RequirementOriginals,
    include_selected,
    selected_ids,
    selected_originals,
)
from srv.agent.services.agent_context import UUID_IN_TEXT
from srv.agent.services.agent_context_orm import build_native_context
from srv.agent.services.domain_evidence import require_database_sources
from srv.agent.services.agent_domains import (
    Domain,
    DATABASE_RECEIPT,
    ROUTING_SOURCE,
    requires_evidence_view,
    route_domains,
    routing_reference,
)
from srv.agent.services.agent_model_orm import resolve_agent_model
from srv.agent.services.agent_reply_orm import (
    ReplyTarget,
    StreamReply,
    accept_reply,
    apply_stream,
    turn_data,
)
from srv.agent.services.agent_reply_stream import sanitize_stream_reply
from srv.agent.services.agent_response_policy import (
    REPORT_ANALYSIS,
    REPORT_DETAIL,
    agent_response_schema,
)
from srv.agent.services.agent_run_operations import format_run_report
from srv.agent.services.agent_sessions import (
    CONFIRMATION_SOURCE,
    MCP_CONFIRMATION_SOURCE,
    update_automatic_title,
)
from srv.agent.services.agent_tools import sanitize_proposal_output
from srv.agent.services.agent_turn_queries_orm import expire_turn, visible_form_fields
from srv.ai.models import AiGenerationRow, AiProviderRow
from srv.ai.providers import AGENT_ROUND_INPUT_LIMIT, DraftContext, ModelReply, ProviderGateway
from srv.ai.services.ai import AGENT_PURPOSE, settled_model_usage
from srv.ai.services.budget import micros, priced
from srv.ai.services.output_policy import sanitize
from srv.ai.services.provider_orm import model_provider_key, reserve_model_usage
from srv.config.settings import Settings
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.execution.services.run_queries_orm import get_workspace_run
from srv.quality.repair_context import repair_context
from srv.resources.services.requirement_documents import get_requirement_document
from srv.notifications.notification_write_orm import record_agent_reply
from srv.operations.audit_context import audit_actor
from srv.operations.domain_audit_orm import record_domain_audit
from srv.persistence.django_orm import database_utc
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.services.access_orm import authorize_workspace_member, workspace_actor


@dataclass(frozen=True)
# The frozen attempt record crosses the provider boundary with its original identity, budget and redacted inputs.
# pylint: disable-next=too-many-instance-attributes
class TurnReservation:
    """Freeze the paid attempt and original authorization scope.

    Only necessary fields cross external network stages, and keys and attachments are hidden from
    debug representations.
    """

    id: str
    session_id: str
    attempt_id: str
    employee_id: str
    provider_id: str
    provider_revision: int
    input_bound: int
    evidence_view: bool
    config: dict[str, Any] = field(repr=False)
    key: str = field(repr=False)
    context: dict[str, Any] = field(repr=False)
    draft: DraftContext = field(repr=False)
    start: dict[str, Any] = field(repr=False)


def owned_session(
    alias: str, workspace_id: str, employee_id: str, session_id: str
) -> AgentSessionRow:
    """Accept only the current employee's active session in the selected workspace.

    Cross-workspace and cross-employee lookups return the same result as a missing session.
    """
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
    """Public turns use the original persisted body.

    Still-openable form entry points and historical operation receipts are projected by the
    employee's currently effective role.
    """
    if (turn.receipt or {}).get(DATABASE_RECEIPT):
        require_database_sources(alias, workspace.business_id, turn.receipt[DATABASE_RECEIPT])
        Authorization.require(
            workspace_actor(owner.user_id, workspace),
            WorkspaceScope(workspace.business_id),
            Permission.VIEW_DATABASE_EVIDENCE,
        )
    return {**turn_data(turn), **visible_form_fields(alias, workspace, owner, turn)}


@dataclass(frozen=True)
class TurnModel:
    """The model instructions, offered operations and maximum rounds for one turn."""

    system: str
    tools: list[dict[str, Any]] | None = None
    max_rounds: int = 1


@dataclass(frozen=True)
class TurnRequest:
    """Retain the submitted body and original confirmation channel with its private session."""

    scope: WorkspaceScope
    session_id: str
    body: dict[str, Any]
    mcp_origin: bool
    originals: PreparedOriginals | None = None


@dataclass(frozen=True)
class _Intent:
    attachments: AgentAttachments
    references: dict[str, Any]
    fingerprint: str | None
    domains: tuple[Domain, ...]
    evidence_view: bool


def _intent(req: dict[str, Any], domains: tuple[Domain, ...], evidence_view: bool) -> _Intent:
    if req.get("expectedProposalId"):
        raise Problem(400, "INVALID_REQUEST", "Only a confirmation can target a proposal")
    identifiers = selected_ids(req)
    attachments = read_attachments(req.get("attachments"))
    document_id = req.get("requirementDocumentId")
    fingerprint = attachments.fingerprint
    if document_id:
        fingerprint = sha256(
            f"requirement:{document_id.lower()}:{fingerprint or ''}".encode()
        ).hexdigest()
    if "requirementAttachmentIds" in req:
        fingerprint = sha256(canonical_bytes([fingerprint, list(identifiers)])).hexdigest()
    references = routing_reference(req)
    extra = {
        field: value for field, value in references.items() if field != "requirementDocumentId"
    }
    if extra:
        fingerprint = sha256(canonical_bytes([fingerprint, extra])).hexdigest()
    return _Intent(attachments, references, fingerprint, domains, evidence_view)


@dataclass(frozen=True)
class _Admission:
    alias: str
    settings: Settings
    request: TurnRequest
    employee: EmployeeRow
    workspace: WorkspaceRow
    owner: AgentSessionRow
    actor: str

    def replay(self, intent: _Intent) -> dict[str, Any] | None:
        """Return the persisted turn only after rechecking its original intent and access."""
        pending = expire_turn(self.alias, self.owner, self.actor)
        request_id = self.request.body["requestId"].lower()
        delegation = self.request.body.get("delegationMode", "AUTO")
        existing = (
            AgentHistoryTurnRow.objects.using(self.alias)
            .filter(session_id=self.owner.business_id, request_id=request_id)
            .first()
        )
        if existing is not None:
            if not intent.evidence_view and (existing.receipt or {}).get(ROUTING_SOURCE):
                Authorization.require(
                    workspace_actor(self.employee.business_id, self.workspace),
                    self.request.scope,
                    Permission.VIEW,
                )
            recorded_fingerprint = (
                existing.attachment_fingerprint if existing.has_attachment_fingerprint else None
            )
            recorded_delegation = (
                existing.delegation_mode if existing.has_delegation_mode else "AUTO"
            )
            if (
                existing.text != self.request.body["text"]
                or (existing.receipt or {}).get(CONFIRMATION_SOURCE) is not None
                or recorded_fingerprint != intent.fingerprint
                or recorded_delegation != delegation
            ):
                raise Problem(
                    409,
                    "IDEMPOTENCY_CONFLICT",
                    "This request ID already represents different intent",
                )
            return visible_turn(self.alias, self.workspace, self.owner, existing)
        if pending is not None:
            raise Problem(409, "AGENT_TURN_BUSY", "Wait for the current turn to finish")

        return None

    def reserve(self, model: TurnModel, intent: _Intent) -> TurnReservation:
        """Create the priced attempt and record its private turn under the same write lock."""
        identifier = str(uuid4())
        observed = database_utc(self.alias)
        model_input = self.prepare(model, intent)
        pending = model_input.reserve(self, model, identifier, observed)
        return self.persist(pending, intent, model_input)

    def context(self, intent: _Intent) -> dict[str, Any]:
        """Add the specific authorized run, defect or document to the session context."""
        context = build_native_context(
            self.alias,
            self.owner,
            self.workspace,
            self.request.body["text"],
            intent.attachments.materials,
        )
        if run_id := intent.references.get("runId"):
            run = get_workspace_run(self.alias, self.workspace.business_id, run_id)
            context["databaseRunId"] = run.business_id
            selected = {"runId": run.business_id, "state": run.state, "outcome": run.outcome}
            context["runs"] = [
                selected,
                *(item for item in context["runs"] if item["runId"] != run.business_id),
            ]
        if defect_id := intent.references.get("defectId"):
            context["defect"] = repair_context(
                self.alias, self.settings, self.workspace.business_id, defect_id
            )
            context["databaseRunId"] = context["defect"]["runId"]
        if document_id := self.request.body.get("requirementDocumentId"):
            document = get_requirement_document(
                self.alias, self.request.scope.workspace_id, document_id, for_agent=True
            )
            if "requirementAttachmentIds" in self.request.body:
                document.pop("source", None)
            context["requirementDocument"] = document
        return context

    def prepare(self, model: TurnModel, intent: _Intent) -> "_ModelInput":
        """Resolve the provider and construct the redacted prompt before reserving usage."""
        provider = resolve_agent_model(self.alias, self.request.scope.workspace_id, self.settings)
        config = dict(provider.config)
        originals = self.request.originals
        if originals and originals.files.images and not config.get("supportsImages"):
            # Parsed requirement Markdown supplies the image transcription for text-only models.
            # A separately uploaded image still requires the employee's selected vision model.
            embedded_count = len(originals.files.images)
            intent = replace(
                intent,
                attachments=replace(
                    intent.attachments, images=intent.attachments.images[:-embedded_count]
                ),
            )
        intent.attachments.require_vision(config)
        key = model_provider_key(self.settings, provider)
        context = self.context(intent)
        draft = DraftContext(
            sanitize(context, {key}),
            agent_response_schema(),
            config["maxOutputTokens"],
            (
                model.system + ATTACHMENT_PROMPT
                if intent.attachments.metadata or self.request.body.get("requirementDocumentId")
                else model.system
            ),
            intent.attachments.images,
        )
        return _ModelInput(provider, config, key, context, draft)

    def persist(
        self, pending: "_ReservedTurn", intent: _Intent, model_input: "_ModelInput"
    ) -> TurnReservation:
        """Write the turn, its fence and reservation audit as one business operation."""
        turn_id, observed, usage, input_bound = (
            pending.identifier,
            pending.observed,
            pending.usage,
            pending.input_bound,
        )
        provider = model_input.provider
        metadata: dict[str, Any] = {}
        if intent.references or intent.domains != (Domain.GENERAL,):
            metadata[ROUTING_SOURCE] = {**intent.references, "domains": list(intent.domains)}
        if self.request.mcp_origin:
            metadata[MCP_CONFIRMATION_SOURCE] = True
        attachments = intent.attachments.public_metadata(model_input.key) or []
        for item in attachments:
            item["attachmentId"] = str(uuid4())
        turn = AgentHistoryTurnRow.objects.using(self.alias).create(
            business_id=turn_id,
            session_id=self.owner.business_id,
            request_id=self.request.body["requestId"].lower(),
            text=self.request.body["text"],
            created_at=observed,
            status="RUNNING",
            receipt=metadata or None,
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
            delegation_mode=self.request.body.get("delegationMode", "AUTO"),
            has_delegation_mode=True,
            attachments=attachments or None,
            attachment_fingerprint=intent.fingerprint or "",
            has_attachment_fingerprint=intent.fingerprint is not None,
            created_by=self.actor,
            updated_by=self.actor,
        )
        for position, (item, original) in enumerate(
            zip(attachments, intent.attachments.originals, strict=True)
        ):
            identifier = str(item["attachmentId"])
            row = AgentAttachmentRow.objects.using(self.alias).create(
                turn=turn,
                position=position,
                business_id=identifier,
                name=str(item["name"]),
                **attachment_fields(
                    self.settings, self.workspace.business_id, "agent", identifier, original
                ),
                created_by=self.actor,
                updated_by=self.actor,
            )
            schedule_publication(self.alias, self.settings, row)
        record_domain_audit(
            self.alias,
            self.actor,
            "agent.call_reserved",
            turn_id,
            actor_id=self.employee.business_id,
            workspace_id=self.request.scope.workspace_id,
        )
        return TurnReservation(
            turn_id,
            self.owner.business_id,
            usage.business_id,
            self.employee.business_id,
            provider.business_id,
            provider.revision,
            input_bound,
            intent.evidence_view,
            model_input.config,
            model_input.key,
            model_input.context,
            model_input.draft,
            turn_data(turn),
        )


@dataclass(frozen=True)
class _ReservedTurn:
    identifier: str
    observed: datetime
    usage: AiGenerationRow
    input_bound: int


@dataclass(frozen=True)
class _ModelInput:
    provider: AiProviderRow
    config: dict[str, Any] = field(repr=False)
    key: str = field(repr=False)
    context: dict[str, Any] = field(repr=False)
    draft: DraftContext = field(repr=False)

    def reserve(
        self, admission: _Admission, model: TurnModel, turn_id: str, observed: datetime
    ) -> _ReservedTurn:
        """Reserve the combined input and output budget before contacting the provider."""
        bound = (
            self.draft.input_bound()
            if model.tools is None
            else ProviderGateway(self.config, self.key).agent_input_bound(self.draft, model.tools)
        )
        max_input = 262144 if model.tools is None else AGENT_ROUND_INPUT_LIMIT
        input_bound = bound * model.max_rounds
        output_bound = self.draft.max_output_tokens * model.max_rounds
        reserve = priced(input_bound, output_bound, self.config)
        if bound > max_input or reserve > micros(self.config["maxRequestUsd"]):
            raise Problem(
                422, "AI_REQUEST_LIMIT", "Conversation context exceeds the Provider request limit"
            )
        data = {"inputTokenBound": input_bound, "providerRevision": self.provider.revision}
        if model.tools is not None:
            data["outputTokenBound"] = output_bound
        usage = reserve_model_usage(
            admission.alias,
            self.provider,
            admission.employee.business_id,
            actor=admission.actor,
            request_id=str(uuid4()),
            request_hash=sha256(turn_id.encode()).hexdigest(),
            purpose=AGENT_PURPOSE,
            reserve=reserve,
            data=data,
        )
        return _ReservedTurn(turn_id, observed, usage, input_bound)


def admit(
    alias: str, settings: Settings, request: TurnRequest, employee: EmployeeRow, model: TurnModel
) -> TurnReservation | dict[str, Any] | RequirementOriginals:
    """Check the original authorization, replay identity and budget under the installation lock."""
    employee_id = employee.business_id
    workspace = authorize_workspace_member(
        alias, employee_id, request.scope.workspace_id, Permission.EDIT, write=True
    )
    owner = owned_session(alias, request.scope.workspace_id, employee_id, request.session_id)
    domains = route_domains(request.body) if model.tools is not None else (Domain.GENERAL,)
    evidence_view = requires_evidence_view(request.body, domains)
    if evidence_view:
        Authorization.require(
            workspace_actor(employee_id, workspace), request.scope, Permission.VIEW
        )
    intent = _intent(request.body, domains, evidence_view)
    admission = _Admission(alias, settings, request, employee, workspace, owner, audit_actor())
    replay = admission.replay(intent)
    if ids := selected_ids(request.body):
        originals = selected_originals(
            alias,
            request.scope.workspace_id,
            request.body["requirementDocumentId"],
            ids,
            with_payload=replay is None and request.originals is None,
        )
        if replay is None:
            if request.originals is None:
                return originals
            if originals.identity != request.originals.identity:
                raise Problem(409, "REQUIREMENT_SOURCE_CHANGED", "Selected originals changed")
            intent = replace(
                intent, attachments=include_selected(intent.attachments, request.originals)
            )
    if replay is not None:
        return replay
    return admission.reserve(model, intent)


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
    """Before sending the model request or any streaming delta, recheck the original identity.

    Session, attempt, model revision, and current egress permission are also rechecked in an
    independent transaction.
    """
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
    """Compare the persisted attempt ID, running state, and current provider revision.

    This runs inside a tool transaction that already verified the session and domain permissions.
    """
    receipts = list(
        _attempts(alias, reserved).filter(status="RUNNING").values_list("receipt", flat=True)[:1]
    )
    if not receipts:
        raise Problem(409, "AGENT_ATTEMPT_CHANGED", "Conversation attempt is no longer active")
    if (receipts[0] or {}).get(DATABASE_RECEIPT):
        require_database_sources(alias, scope.workspace_id, receipts[0][DATABASE_RECEIPT])
        for permission in (
            Permission.VIEW_DATABASE_EVIDENCE,
            Permission.QUERY_DATABASE_EVIDENCE,
            Permission.AUTO_DATABASE_EVIDENCE,
        ):
            authorize_workspace_member(alias, reserved.employee_id, scope.workspace_id, permission)
    if reserved.evidence_view:
        authorize_workspace_member(alias, reserved.employee_id, scope.workspace_id, Permission.VIEW)
    _require_provider(alias, settings, scope, reserved)


@dataclass(frozen=True)
class TurnResult:
    """Hold the provider reply and private stream metadata until the fenced turn is settled."""

    reply: ModelReply | None
    denied: Problem | None
    thinking: str | None
    stream: dict[str, Any] | None


def _matches_requested_run(text: str, run_id: str) -> bool:
    requested = UUID_IN_TEXT.findall(text)
    return not requested or {rid.lower() for rid in requested} == {run_id}


def _accept_stream(target: ReplyTarget, reply: ModelReply, key: str, result: TurnResult) -> None:
    stream = result.stream
    assert stream is not None
    turn = target.turn
    reply_text = sanitize_stream_reply(reply.output, {key})
    report = stream.get("report")
    wants_detail = REPORT_DETAIL.search(turn.text) and not REPORT_ANALYSIS.search(turn.text)
    if (
        report
        and not stream.get("proposal")
        and wants_detail
        and report.get("runId") == stream.get("relatedRunId")
        and _matches_requested_run(turn.text, report["runId"])
    ):
        reply_text = format_run_report(
            report, chinese=bool(re.search(r"[\u3400-\u9fff]", turn.text))
        )
    apply_stream(
        target,
        StreamReply(
            reply_text,
            stream.get("proposal"),
            stream.get("relatedRunId"),
            stream.get("steps"),
            result.thinking,
            stream.get("workspaceCapability"),
        ),
    )


def _settle_reply(
    target: ReplyTarget, scope: WorkspaceScope, reserved: TurnReservation, result: TurnResult
) -> str | None:
    try:
        _require_provider(target.alias, target.settings, scope, reserved)
        reply = result.reply
        if reply is None or reply.error_code:
            raise Problem(
                502,
                (reply.error_code if reply else None) or "AI_PROVIDER_ERROR",
                "Provider call failed",
            )
        if result.stream is not None:
            _accept_stream(target, reply, reserved.key, result)
        else:
            accept_reply(
                target,
                sanitize_proposal_output(reply.output, {reserved.key}),
                reserved.draft.context,
                result.thinking,
            )
    except Problem as problem:
        return problem.code
    except (ValidationError, ValueError, RecursionError):
        return "AGENT_OUTPUT_INVALID"
    return None


@dataclass(frozen=True)
class SettlementAuthority:
    """Resolve the employee and workspace on the original installation connection."""

    alias: str
    settings: Settings
    scope: WorkspaceScope
    current_employee: Callable[[str], EmployeeRow]


def _settlement_access(
    authority: SettlementAuthority,
    reserved: TurnReservation,
    turn: AgentHistoryTurnRow,
    result: TurnResult,
) -> tuple[EmployeeRow | None, AgentSessionRow | None, WorkspaceRow | None, Problem | None]:
    employee = None
    owner = None
    workspace = None
    denied = result.denied
    if denied is None:
        try:
            employee = authority.current_employee(authority.alias)
            if employee.business_id != reserved.employee_id:
                raise Problem(401, "AUTHENTICATION_REQUIRED", "Please sign in")
            workspace = authorize_workspace_member(
                authority.alias,
                employee.business_id,
                authority.scope.workspace_id,
                Permission.EDIT,
                write=True,
            )
            if (turn.receipt or {}).get(DATABASE_RECEIPT):
                require_database_sources(
                    authority.alias, authority.scope.workspace_id, turn.receipt[DATABASE_RECEIPT]
                )
                for permission in (
                    Permission.VIEW_DATABASE_EVIDENCE,
                    Permission.QUERY_DATABASE_EVIDENCE,
                    Permission.AUTO_DATABASE_EVIDENCE,
                ):
                    Authorization.require(
                        workspace_actor(employee.business_id, workspace),
                        authority.scope,
                        permission,
                    )
            if reserved.evidence_view:
                Authorization.require(
                    workspace_actor(employee.business_id, workspace),
                    authority.scope,
                    Permission.VIEW,
                )
            owner = owned_session(
                authority.alias, authority.scope.workspace_id, employee.business_id, turn.session_id
            )
        except Problem as problem:
            denied = problem
    return employee, owner, workspace, denied


def finish(
    authority: SettlementAuthority, reserved: TurnReservation, result: TurnResult
) -> tuple[dict[str, Any], Problem | None]:
    """Settle usage, turn, title, notification, and audit under the same installation write lock.

    After employee deauthorization, known cost is still recorded without delivering the reply.
    """
    alias = authority.alias
    turn = _attempts(alias, reserved).first()
    usage = (
        AiGenerationRow.objects.using(alias)
        .filter(
            business_id=reserved.attempt_id,
            workspace_id=authority.scope.workspace_id,
            actor_id=reserved.employee_id,
            provider_id=reserved.provider_id,
            purpose=AGENT_PURPOSE,
        )
        .first()
    )
    if turn is None or usage is None:
        raise Problem(409, "AGENT_ATTEMPT_CHANGED", "Conversation attempt was replaced")
    data = dict(usage.data)
    cost = settled_model_usage(result.reply, data, reserved.config)
    if cost is not None:
        usage.cost_micros, usage.has_cost_micros = cost, True
        usage.data = data
    employee, owner, workspace, denied = _settlement_access(authority, reserved, turn, result)
    actor = audit_actor()
    if turn.status == "RUNNING":
        error = denied.code if denied else None
        if denied is None:
            assert workspace is not None and employee is not None and owner is not None
            target = ReplyTarget(alias, authority.settings, workspace, employee, turn)
            error = _settle_reply(target, authority.scope, reserved, result)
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
            _update_title(alias, actor, owner, sanitize(turn.text, {reserved.key}))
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
            workspace_id=authority.scope.workspace_id,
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


def _update_title(alias: str, actor: str, owner: AgentSessionRow, text: str) -> None:
    was_locked = owner.title_locked
    update_automatic_title(owner, text)
    if owner.title_locked and not was_locked:
        owner.updated_by = actor
        owner.save(using=alias, update_fields=["title", "title_locked", "updated_by"])
