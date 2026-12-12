"""Recheck employee and workspace permissions in one installation transaction.

The original proposal is applied, and the confirmation receipt, business result, and followed tasks
commit together.
"""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from django.db import transaction

from srv.accounts.auth.authorization import Permission
from srv.accounts.models import EmployeeRow
from srv.agent.models import AgentHistoryTurnRow, AgentSessionRow
from srv.agent.services.agent_proposals_orm import (
    editable_resource,
    writable_resource,
    load_run,
    repeat_selection,
    require_permission,
    resource_draft_proposal,
)
from srv.agent.services.agent_resource_batch import RESOURCE_BATCH_ACTION, _items
from srv.agent.services.agent_resource_drafts import RESOURCE_ACTION
from srv.agent.services.agent_resource_lifecycle import (
    RESOURCE_LIFECYCLE_ACTIONS,
    _permission,
    _unavailable,
)
from srv.agent.services.agent_run_operations import RUN_ACTIONS
from srv.agent.services.agent_sessions import (
    CONFIRMATION_SOURCE,
    MCP_CONFIRMATION_SOURCE,
    receipt_dto,
)
from srv.agent.services.agent_task_commands import FollowRequest, create_follow_task
from srv.config.settings import Settings
from srv.core.problem import Problem
from srv.core.validation import validate_api
from srv.execution.run_queue_orm import RunQueue
from srv.execution.services.local_compiler import local_compiler_for
from srv.execution.services.plan_commands_orm import write_workspace_plan
from srv.execution.services.plan_queries_orm import get_workspace_plan
from srv.execution.services.run_commands_orm import (
    cancel_workspace_run,
    enqueue_employee_run,
    trigger_workspace_plan,
)
from srv.execution.services.selection import invalid_selection
from srv.execution.services.selection_orm import check_published_selection
from srv.notifications.notification_write_orm import record_agent_reply
from srv.persistence.db import Database
from srv.persistence.django_orm import database_utc
from srv.resources.models import ResourceDraftRow, ResourceRow, ValidationReceiptRow
from srv.resources.services.draft_commands_orm import create_resource_draft, save_resource_draft
from srv.resources.services.publication_orm import (
    publish_verified_resource,
    verify_resource_publication,
)
from srv.resources.services.resource import SnapshotTarget, require_draft_revision
from srv.resources.services.resource_queries import get_workspace_draft
from srv.resources.services.validation_orm import (
    enqueue_resource_validation,
    freeze_validation_draft,
)
from srv.workspaces.models import WorkspaceRow


@dataclass(frozen=True)
# The confirmation transaction carries the authenticated caller, database and post-commit notification callback.
# pylint: disable-next=too-many-instance-attributes
class AgentConfirmation:
    """The caller already holds the installation lock and revalidated the current employee's session.

    Cross-domain writes and replays in this method reuse that authorization.
    """

    alias: str
    settings: Settings
    database: Database
    workspace: WorkspaceRow
    employee: EmployeeRow
    owned: AgentSessionRow
    after_commit: Callable[[Callable[[], Awaitable[None]]], None]
    web_confirmation: bool = False

    @property
    def actor(self) -> str:
        """Use the verified employee's public business ID as the write attribution.

        The confirmation receipt, domain audit, and followed tasks use the same identity.
        """
        return "USER:" + self.employee.business_id

    def turn(self, identifier: str) -> AgentHistoryTurnRow:
        """Read the target turn by current workspace and private session.

        A public turn ID therefore cannot bypass session ownership or access records in other
        workspaces.
        """
        row = (
            AgentHistoryTurnRow.objects.using(self.alias)
            .filter(
                session_id=self.owned.business_id,
                business_id=identifier.lower(),
            )
            .first()
        )
        if row is None:
            raise Problem(404, "AGENT_TURN_NOT_FOUND", "Conversation turn not found")
        return row

    def confirm(self, identifier: str) -> AgentHistoryTurnRow:
        """Preserve replay for confirmed turns while rejecting turns superseded by a newer proposal.

        This prevents accidentally applying an earlier choice.
        """
        turn = self.turn(identifier)
        if turn.proposal and receipt_dto(turn.receipt) is None:
            latest = (
                AgentHistoryTurnRow.objects.using(self.alias)
                .filter(
                    session_id=self.owned.business_id, status="COMPLETED", proposal__isnull=False
                )
                .exclude(proposal=None)
                .order_by("-created_at", "-business_id")
                .values_list("business_id", flat=True)
                .first()
            )
            if latest != turn.business_id:
                raise Problem(
                    409, "AGENT_PROPOSAL_SUPERSEDED", "Review and confirm the most recent proposal"
                )
        self.apply(turn)
        return turn

    def apply(self, turn: AgentHistoryTurnRow) -> dict[str, Any]:
        """Recheck current permissions inside the installation transaction.

        An existing receipt is replayed per the original turn and action; the real confirmation
        result is persisted on first execution.
        """
        stored = turn.receipt or {}
        applied = receipt_dto(stored)
        action = turn.proposal or applied
        if turn.status != "COMPLETED" or not action:
            raise Problem(409, "AGENT_NO_PROPOSAL", "There is no reviewed action to confirm")
        if applied is None and stored.get(MCP_CONFIRMATION_SOURCE) and not self.web_confirmation:
            raise Problem(
                409,
                "AGENT_WEB_CONFIRMATION_REQUIRED",
                "Review the proposal in the private Web conversation",
            )
        kind = action["type"]
        if kind in RESOURCE_LIFECYCLE_ACTIONS:
            writable_resource(
                self.alias,
                self.workspace,
                self.employee,
                action["resourceId"],
                _permission(kind),
            )
        else:
            permission = (
                Permission.EDIT
                if kind in {"SAVE_PLAN", RESOURCE_ACTION, RESOURCE_BATCH_ACTION}
                else Permission.EXECUTE
            )
            require_permission(self.workspace, self.employee, permission, write=True)
        if applied is not None:
            return applied
        if kind == RESOURCE_ACTION:
            receipt = self.draft(action)
        elif kind == RESOURCE_BATCH_ACTION:
            receipt = self.draft_batch(action)
        elif kind in RESOURCE_LIFECYCLE_ACTIONS:
            receipt = self.lifecycle(action)
        elif kind in RUN_ACTIONS:
            receipt = self.run_operation(turn.business_id, action)
        else:
            receipt = self.execution(turn.business_id, action)
        validate_api("AgentReceipt", receipt)
        run_id = receipt.get("runId")
        turn.receipt = {**stored, **receipt}
        turn.related_run_id = run_id or ""
        turn.has_related_run_id = run_id is not None
        turn.updated_by = self.actor
        turn.save(
            using=self.alias,
            update_fields=[
                "receipt",
                "related_run_id",
                "has_related_run_id",
                "updated_by",
            ],
        )
        if kind in {"RUN_ONCE", "TRIGGER_PLAN", "RERUN_RUN"} and run_id:
            self.follow(turn, action, run_id)
        return receipt

    def draft(self, action: dict[str, Any]) -> dict[str, Any]:
        """Recheck the original pending document and the resource's latest revision.

        The same draft is created or saved through the resource commands shared with the editor.
        """
        args = (self.alias, self.workspace, self.employee)
        accepted = resource_draft_proposal(*args, action, None)
        data, employee = accepted["resource"], self.employee.business_id
        if "resourceId" not in accepted:
            resource, draft = create_resource_draft(
                self.alias,
                employee,
                self.workspace.business_id,
                data,
                self.settings,
            )
            assert draft is not None
        else:
            resource = editable_resource(*args, accepted["resourceId"], Permission.EDIT)
            draft = save_resource_draft(
                self.alias,
                employee,
                resource,
                accepted["revision"],
                data["content"],
                self.settings,
            )
        return {
            "type": RESOURCE_ACTION,
            "resourceId": resource.business_id,
            "revision": draft.revision,
            "kind": data["kind"],
        }

    def draft_batch(self, action: dict[str, Any]) -> dict[str, Any]:
        """Apply the whole draft batch in employee review order.

        Each modification and audit is protected by a transaction savepoint, so any single failure
        rolls back the entire batch result.
        """
        items = _items(action)
        with transaction.atomic(using=self.alias):
            receipts = [self.draft(item) for item in items]
        return {"type": RESOURCE_BATCH_ACTION, "items": receipts}

    def lifecycle(self, action: dict[str, Any]) -> dict[str, Any]:
        """Recheck the confirmed draft revision and frozen source.

        Enqueue the related validation job, or publish a version with a valid managed receipt from
        the same source.
        """
        kind, identifier, revision = action["type"], action["resourceId"], action["revision"]
        resource = editable_resource(
            self.alias, self.workspace, self.employee, identifier, _permission(kind)
        )
        workspace = self.workspace.business_id
        employee = self.employee.business_id
        draft = get_workspace_draft(self.alias, workspace, identifier)
        if kind == "VALIDATE_RESOURCE":
            return self._validate_resource(action, resource, draft)
        persisted = (
            ValidationReceiptRow.objects.using(self.alias)
            .filter(
                workspace_id=workspace,
                business_id=action["validationReceiptId"],
                job_id=action["validationJobId"],
                source_hash=action["sourceHash"],
            )
            .first()
        )
        if persisted is None:
            raise _unavailable()
        receipt, snapshot = verify_resource_publication(
            self.alias,
            self.settings,
            employee,
            resource,
            draft,
            revision,
            persisted.business_id,
        )
        version, _ = publish_verified_resource(
            self.alias, employee, resource, draft, receipt, snapshot
        )
        return {**action, "versionId": version.business_id}

    def _validate_resource(
        self, action: dict[str, Any], resource: ResourceRow, draft: ResourceDraftRow
    ) -> dict[str, Any]:
        workspace, employee = self.workspace.business_id, self.employee.business_id
        identifier, revision = action["resourceId"], action["revision"]
        require_draft_revision(draft, revision)
        target = SnapshotTarget(
            workspace, identifier, resource.kind, draft.revision, draft.document_json
        )
        snapshot = freeze_validation_draft(self.alias, self.settings, employee, target)
        if snapshot["sourceHash"] != action["sourceHash"]:
            raise Problem(
                409,
                "STALE_SOURCE_HASH",
                "Validation source changed; refresh validation preview",
            )
        engine = self.settings.validation_engine_version
        local = local_compiler_for(self.database, engine)
        job, created = enqueue_resource_validation(
            self.alias,
            employee,
            workspace,
            identifier,
            revision,
            engine,
            snapshot,
            local,
        )
        if created and local is not None:

            async def notify() -> None:
                """Wake the local compilation slot after the validation job and audit commit.

                This prevents the worker from consuming the notification before the job is
                visible.
                """
                local.notify_queued()

            self.after_commit(notify)
        return {**action, "validationJobId": job.business_id}

    def run_operation(self, turn_id: str, action: dict[str, Any]) -> dict[str, Any]:
        """Check the original run and reviewed snapshot in the current workspace.

        Cancel and rerun reuse their entry points' authorization and domain write rules.
        """
        if set(action) != {"type", "sourceRunId", "sourceSnapshotHash"}:
            raise Problem(
                422, "AGENT_RUN_OPERATION_INVALID", "Confirm a complete reviewed run operation"
            )
        run = load_run(self.alias, self.workspace, action["sourceRunId"])
        if action["sourceSnapshotHash"] != run.snapshot_hash:
            raise Problem(
                409, "AGENT_RUN_CHANGED", "Review the current source run before confirming"
            )
        if action["type"] == "CANCEL_RUN":
            cancelled = cancel_workspace_run(self.alias, self.actor, self.workspace, run)
            return {"type": "CANCEL_RUN", "runId": cancelled.business_id}
        selection = repeat_selection(self.alias, self.workspace, self.employee, run)
        queue = RunQueue(
            self.alias,
            self.actor,
            self.database,
            self.workspace,
            self.employee.business_id,
            self.after_commit,
        )
        repeated = enqueue_employee_run(queue, "agent-turn:" + turn_id, selection)
        return {"type": "RERUN_RUN", "sourceRunId": run.business_id, "runId": repeated.business_id}

    def execution(self, turn_id: str, action: dict[str, Any]) -> dict[str, Any]:
        """On confirmation, recheck the current plan revision and device permission.

        The original turn's employee identity then saves the schedule plan or dispatches a current
        run.
        """
        kind = action["type"]
        plan = None
        if "planId" in action:
            require_permission(self.workspace, self.employee, Permission.VIEW)
            plan = get_workspace_plan(self.alias, self.workspace.business_id, action["planId"])
            revision = action["plan"]["revision"] if kind == "SAVE_PLAN" else action["planRevision"]
            if plan.archived or plan.revision != revision:
                raise Problem(
                    409,
                    "PLAN_REVISION_CONFLICT",
                    "Review the latest active plan revision before confirming",
                )
        selection = action.get("plan") or action.get("selection")
        if selection is None:
            if plan is None:
                raise invalid_selection()
            selection = plan.selection
        employee = self.employee.business_id
        check_published_selection(self.alias, employee, self.workspace, selection)
        variables = plan.selection.get("variables", {}) if plan else {}
        if kind == "SAVE_PLAN":
            saved = write_workspace_plan(
                self.alias,
                employee,
                self.workspace,
                {**action["plan"], "variables": variables},
                plan,
            )
            return {"type": kind, "planId": saved.business_id, "planRevision": saved.revision}
        key = "agent-turn:" + turn_id
        queue = RunQueue(
            self.alias,
            self.actor,
            self.database,
            self.workspace,
            employee,
            self.after_commit,
            plan=plan if kind == "TRIGGER_PLAN" else None,
        )
        if kind == "TRIGGER_PLAN":
            assert plan is not None
            run, decision = trigger_workspace_plan(
                queue, employee, key, action.get("triggerInput", {})
            )
            return {
                "type": kind,
                "planId": plan.business_id,
                "planRevision": plan.revision,
                "decision": decision,
                "runId": run.business_id,
            }
        if kind != "RUN_ONCE":
            raise invalid_selection()
        run = enqueue_employee_run(queue, key, {**action["selection"], "variables": variables})
        return {"type": kind, "runId": run.business_id}

    def follow(self, turn: AgentHistoryTurnRow, action: dict[str, Any], run_id: str) -> None:
        """Register a private follow task per the employee-reviewed delegation mode.

        When auto-delegation reaches quota, the originally approved run may still be submitted.
        """
        mode = turn.delegation_mode if turn.has_delegation_mode else None
        if mode in {None, "MAIN"} or (mode == "AUTO" and action.get("delegateRun") is False):
            return
        analyze = bool(action.get("analyzeRun", False))
        require_permission(self.workspace, self.employee, Permission.VIEW)
        if analyze:
            require_permission(self.workspace, self.employee, Permission.EDIT, write=True)
        run = load_run(self.alias, self.workspace, run_id)
        try:
            create_follow_task(
                self.alias,
                self.actor,
                self.owned,
                run,
                FollowRequest(
                    "turn:" + turn.business_id.lower(),
                    "MANUAL" if mode == "SUBAGENT" else "AUTO",
                    analyze,
                ),
            )
        except Problem as problem:
            if problem.code != "AGENT_TASK_ALREADY_FOLLOWING" and (
                mode != "AUTO" or problem.code != "AGENT_TASK_LIMIT"
            ):
                raise

    def submit(
        self,
        request: dict[str, Any],
        actions: set[str],
        expire_pending: Callable[[], bool],
    ) -> AgentHistoryTurnRow:
        """In a confirmation that starts no model call, check the exact target.

        Replay verifies the original identity, original intent, and current authorization required
        by the action.
        """
        if request.get("attachments") or request.get("requirementAttachmentIds"):
            raise Problem(
                422, "AGENT_ATTACHMENT_INVALID", "Confirmation does not accept attachments"
            )
        if "delegationMode" in request:
            raise Problem(
                400, "INVALID_REQUEST", "Review the proposed delegation before confirming"
            )
        target = request.get("expectedProposalId")
        if not target:
            raise Problem(
                409, "AGENT_CONFIRM_TARGET_REQUIRED", "Review a proposal before confirming it"
            )
        pending = expire_pending()
        request_id = request["requestId"].lower()
        turns = AgentHistoryTurnRow.objects.using(self.alias)
        previous = turns.filter(session_id=self.owned.business_id, request_id=request_id).first()
        if previous is not None:
            if (
                previous.text != request["text"]
                or (previous.receipt or {}).get(CONFIRMATION_SOURCE) != target.lower()
                or previous.has_attachment_fingerprint
            ):
                raise Problem(
                    409,
                    "IDEMPOTENCY_CONFLICT",
                    "This request ID already represents different intent",
                )
        elif pending:
            raise Problem(409, "AGENT_TURN_BUSY", "Wait for the current turn to finish")

        source = self.turn(target)
        if source.status != "COMPLETED" or not source.proposal:
            raise Problem(409, "AGENT_NO_PROPOSAL", "Select a completed proposal before confirming")
        if source.proposal["type"] not in actions:
            raise Problem(
                409, "AGENT_CONFIRM_MISMATCH", "Confirmation does not match the proposed action"
            )
        if previous is not None:
            receipt = receipt_dto(source.receipt)
            if receipt is None or receipt != receipt_dto(previous.receipt):
                raise Problem(
                    409,
                    "IDEMPOTENCY_CONFLICT",
                    "The confirmed proposal no longer matches this request",
                )
            self.apply(source)
            return previous
        source = self.confirm(source.business_id)
        receipt = receipt_dto(source.receipt)
        assert receipt is not None
        turn = turns.create(
            business_id=str(uuid4()),
            session_id=self.owned.business_id,
            request_id=request_id,
            text=request["text"],
            created_at=database_utc(self.alias),
            status="COMPLETED",
            reply="已确认操作。" if "确认" in request["text"] else "Action confirmed.",
            receipt={**receipt, CONFIRMATION_SOURCE: source.business_id},
            related_run_id=source.related_run_id,
            has_related_run_id=source.has_related_run_id,
            has_attempt_id=False,
            has_provider_id=False,
            provider_revision=0,
            has_provider_revision=False,
            has_attachment_fingerprint=False,
            has_error_code=False,
            has_delegation_mode=False,
            has_workspace_capability=False,
            created_by=self.actor,
            updated_by=self.actor,
        )
        record_agent_reply(
            self.alias,
            self.actor,
            self.owned.workspace_id,
            self.owned.user_id,
            self.owned.business_id,
            turn.business_id,
            turn.reply,
        )
        return turn
