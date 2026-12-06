"""Check provider-proposed resource and execution references against workspace authorization.

The revision, source, and confirmable action are fixed at review time.
"""

import json
from hashlib import sha256
from typing import Any

from jsonschema import ValidationError

from srv.accounts.auth.authorization import Authorization, Permission, WorkspaceScope
from srv.accounts.models import EmployeeRow
from srv.agent.services.agent_actions import compose_plan_proposal
from srv.agent.services.agent_context import safe_plan
from srv.agent.services.agent_resource_batch import RESOURCE_BATCH_ACTION, _items
from srv.agent.services.agent_resource_drafts import (
    _invalid as invalid_resource,
)
from srv.agent.services.agent_resource_drafts import (
    draft_content_is_model_safe,
    validate_draft_candidate,
)
from srv.agent.services.agent_resource_lifecycle import _check_choice, _permission, _unavailable
from srv.agent.services.agent_run_operations import RUN_ACTIONS, _not_repeatable
from srv.agent.services.agent_validation_queries_orm import job_validation_progress
from srv.config.settings import Settings
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.core.validation import validate_api
from srv.execution.models import RunRow
from srv.execution.services.plan_queries_orm import get_workspace_plan
from srv.execution.services.selection import invalid_selection
from srv.execution.services.selection_orm import check_published_selection
from srv.reports.artifact_orm import read_native_artifact
from srv.resources.models import (
    ResourceDependencyRow,
    ResourceDraftRow,
    ResourceRow,
    ResourceVersionRow,
)
from srv.resources.resource_references_orm import require_active_draft_references
from srv.resources.services.resource import SnapshotTarget, require_draft_revision
from srv.resources.services.validation_orm import freeze_validation_draft
from srv.resources.services.validation_queries_orm import get_workspace_job
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.services.access_orm import workspace_actor


def require_permission(
    workspace: WorkspaceRow, employee: EmployeeRow, permission: Permission, *, write: bool = False
) -> None:
    """Authorize this action from the current membership and persisted role policy.

    For write operations, the target workspace is separately checked to be active.
    """
    scope = WorkspaceScope(workspace.business_id)
    Authorization.require(workspace_actor(employee.business_id, workspace), scope, permission)
    if write and workspace.archived:
        raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")


def writable_resource(
    alias: str,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    identifier: str,
    permission: Permission,
) -> ResourceRow:
    """Read active resources in the same workspace using the editor's current access requirements.

    Unauthorized references are blocked before a structured proposal is formed.
    """
    require_permission(workspace, employee, permission, write=True)
    resource = (
        ResourceRow.objects.using(alias)
        .filter(
            workspace_id=workspace.business_id,
            business_id=identifier,
        )
        .first()
    )
    if resource is None:
        raise Problem(404, "RESOURCE_NOT_FOUND", "Resource not found")
    if resource.kind == "ENVIRONMENT":
        require_permission(workspace, employee, Permission.MANAGE_ENVIRONMENT, write=True)
    return resource


def editable_resource(
    alias: str,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    identifier: str,
    permission: Permission,
) -> ResourceRow:
    """Require an active resource after verifying the current employee's write grant."""
    resource = writable_resource(alias, workspace, employee, identifier, permission)
    if resource.status == "ARCHIVED":
        raise Problem(409, "RESOURCE_ARCHIVED", "Resource is archived")
    return resource


def _draft(alias: str, resource: ResourceRow) -> ResourceDraftRow:
    row = (
        ResourceDraftRow.objects.using(alias)
        .filter(
            workspace_id=resource.workspace_id,
            resource_id=resource.business_id,
        )
        .first()
    )
    if row is None:
        raise Problem(404, "DRAFT_NOT_FOUND", "Resource draft not found")
    return row


def resource_draft_proposal(
    alias: str,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    value: object,
    context: dict[str, Any] | None,
) -> dict[str, Any]:
    """Validate the replacement document, original draft revision, and direct references.

    Draft writes are committed by a later, separately authorized confirmation stage.
    """
    proposal = validate_draft_candidate(value, context)
    proposed = proposal["resource"]
    permission = (
        Permission.MANAGE_ENVIRONMENT if proposed["kind"] == "ENVIRONMENT" else Permission.EDIT
    )
    require_permission(workspace, employee, permission, write=True)
    if "resourceId" in proposal:
        identifier = proposal["resourceId"].lower()
        resource = editable_resource(alias, workspace, employee, identifier, Permission.EDIT)
        if (resource.kind, resource.key, resource.name) != (
            proposed["kind"],
            proposed["key"],
            proposed["name"],
        ):
            raise invalid_resource()
        draft = _draft(alias, resource)
        require_draft_revision(draft, proposal["revision"])
        if not draft_content_is_model_safe(draft.document_json):
            raise invalid_resource()
        proposal = {**proposal, "resourceId": identifier}
    require_active_draft_references(alias, workspace.business_id, proposed["content"])
    return proposal


def resource_batch_proposal(
    alias: str,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    value: object,
    context: dict[str, Any] | None,
) -> dict[str, Any]:
    """Check each draft separately in the displayed review order.

    Duplicate resource IDs or keys in the batch are rejected to fix the later confirmation order.
    """
    return {
        "type": RESOURCE_BATCH_ACTION,
        "items": [
            resource_draft_proposal(alias, workspace, employee, item, context)
            for item in _items(value)
        ],
    }


# The Agent proposal handler and replay tests call this lifecycle interface directly.
# pylint: disable-next=too-many-arguments,too-many-positional-arguments
def lifecycle_proposal(
    alias: str,
    settings: Settings,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    action: dict[str, Any],
    context: dict[str, Any],
) -> dict[str, Any]:
    """Validate the proposal's frozen draft revision and source hash.

    Publish proposals also recheck the database job, frozen manifest, and managed receipt.
    """
    _check_choice(action, context)
    identifier = action["resourceId"].lower()
    resource = editable_resource(
        alias, workspace, employee, identifier, _permission(action["type"])
    )
    draft = _draft(alias, resource)
    if draft.revision != action["revision"]:
        raise Problem(409, "STALE_REVISION", "Draft revision changed; review the current draft")
    target = SnapshotTarget(
        workspace.business_id,
        identifier,
        resource.kind,
        draft.revision,
        draft.document_json,
    )
    snapshot = freeze_validation_draft(alias, settings, employee.business_id, target)
    result = {**action, "resourceId": identifier, "sourceHash": snapshot["sourceHash"]}
    if action["type"] != "PUBLISH_RESOURCE":
        return result
    job = get_workspace_job(alias, workspace.business_id, action["validationJobId"].lower())
    progress = job_validation_progress(alias, job)
    if not progress.get("validationReceiptId") or any(
        progress[key] != result[key] for key in ("resourceId", "revision", "sourceHash")
    ):
        raise _unavailable()
    return {
        **result,
        "validationJobId": job.business_id,
        "validationReceiptId": progress["validationReceiptId"],
    }


def load_run(alias: str, workspace: WorkspaceRow, identifier: str) -> RunRow:
    """Query database facts by current workspace and public run ID.

    Later diagnostics, change proposals, and audit use the same run ownership.
    """
    row = (
        RunRow.objects.using(alias)
        .filter(
            workspace_id=workspace.business_id,
            business_id=identifier,
        )
        .first()
    )
    if row is None:
        raise Problem(404, "RUN_NOT_FOUND", "Run not found")
    return row


def plan_proposal(
    alias: str,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    value: dict[str, Any],
    context: dict[str, Any],
) -> dict[str, Any]:
    """Reuse plan IDs and revisions visible in the earlier projection.

    Published resource versions, matrices, and execution devices are rechecked under current
    authorization.
    """
    plan = None
    if "planId" in value:
        if "previousPlan" in value or not any(p["id"] == value["planId"] for p in context["plans"]):
            raise invalid_selection()
        require_permission(workspace, employee, Permission.VIEW)
        plan = get_workspace_plan(alias, workspace.business_id, value["planId"])
    proposal = compose_plan_proposal(value, context, plan)
    selection = proposal.get("plan") or proposal.get("selection")
    if selection is None:
        assert plan is not None
        selection = safe_plan(plan)
    check_published_selection(alias, employee.business_id, workspace, selection)
    return proposal


def repeat_selection(
    alias: str,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    run: RunRow,
) -> dict[str, Any]:
    """Check the finished manual run's original requester and frozen fingerprint.

    The published selection is restored, and its dependencies and current device eligibility are
    revalidated.
    """
    if (
        run.state != "FINISHED"
        or run.trigger_kind != "MANUAL"
        or run.source not in {"MANAGED_CLOUD", "CONNECTED_LOCAL"}
        or run.has_plan_id
        or run.has_requester_service_token_id
    ):
        raise _not_repeatable()
    artifact = read_native_artifact(alias, workspace.business_id, run.snapshot_hash)
    try:
        snapshot = json.loads(artifact.content)
    except ValueError:
        raise _not_repeatable() from None
    if not isinstance(snapshot, dict) or snapshot.get("runId") != run.business_id:
        raise _not_repeatable()
    selection = snapshot.get("request")
    try:
        validate_api("RunCreate", selection)
    except ValidationError:
        raise _not_repeatable() from None
    if not isinstance(selection, dict) or ("suiteVersionId" in selection) == (
        "caseVersionIds" in selection
    ):
        raise _not_repeatable()
    if (
        sha256(
            canonical_bytes(
                {
                    "actorId": run.initiator_user_id,
                    "request": selection,
                }
            )
        ).hexdigest()
        != run.request_hash
        or "draftValidationJobId" in selection
        or (run.initiator_user_id != employee.business_id and selection.get("variables"))
    ):
        raise _not_repeatable()

    dependencies = ResourceDependencyRow.objects.using(alias).filter(
        workspace_id=workspace.business_id
    )
    versions = ResourceVersionRow.objects.using(alias).filter(
        workspace_id=workspace.business_id,
        resource__workspace_id=workspace.business_id,
    )
    frontier = {selection["environmentVersionId"], *selection.get("caseVersionIds", [])}
    if "suiteVersionId" in selection:
        frontier.add(selection["suiteVersionId"])
    visited: set[str] = set()
    while frontier:
        if versions.filter(business_id__in=frontier, resource__status="ARCHIVED").exists():
            raise Problem(
                409, "RESOURCE_ARCHIVED", "A resource in the published selection was archived"
            )
        visited.update(frontier)
        frontier = (
            set(
                dependencies.filter(version_id__in=frontier).values_list(
                    "dependency_version_id",
                    flat=True,
                )
            )
            - visited
        )
    check_published_selection(alias, employee.business_id, workspace, selection)
    return selection


def run_operation_proposal(
    alias: str,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    value: dict[str, Any],
    context: dict[str, Any],
) -> dict[str, Any]:
    """Record this turn's visible runs and original snapshot identity.

    Rerun proposals separately recheck the published selection so reviewed content can actually
    execute.
    """
    identifier = value.get("sourceRunId")
    if not isinstance(identifier, str) or identifier.lower() not in {
        item["runId"] for item in context.get("runs", [])
    }:
        raise Problem(422, "AGENT_RUN_REFERENCE_REQUIRED", "Select a run from this conversation")
    require_permission(workspace, employee, Permission.EXECUTE, write=True)
    if value.get("type") not in RUN_ACTIONS or value.keys() - {
        "type",
        "sourceRunId",
        "sourceSnapshotHash",
    }:
        raise Problem(422, "AGENT_RUN_OPERATION_INVALID", "Choose a supported run operation")
    run = load_run(alias, workspace, identifier.lower())
    if "sourceSnapshotHash" in value and value["sourceSnapshotHash"] != run.snapshot_hash:
        raise Problem(409, "AGENT_RUN_CHANGED", "Review the current source run before confirming")
    if value["type"] == "RERUN_RUN":
        repeat_selection(alias, workspace, employee, run)
    return {
        "type": value["type"],
        "sourceRunId": run.business_id,
        "sourceSnapshotHash": run.snapshot_hash,
    }
