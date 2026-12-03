"""按当前工作区授权核对供应商提出的资源与执行引用，固定审阅时的修订、来源和可确认动作。"""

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
    draft_content_is_model_safe,
    validate_draft_candidate,
    _invalid as invalid_resource,
)
from srv.agent.services.agent_resource_lifecycle import _check_choice, _permission, _unavailable
from srv.agent.services.agent_run_operations import RUN_ACTIONS, _not_repeatable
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
    """根据当前成员身份和持久角色策略授权本次动作，涉及写操作时另行核对目标工作区处于活动状态。"""
    scope = WorkspaceScope(workspace.business_id)
    Authorization.require(workspace_actor(employee.business_id, workspace), scope, permission)
    if write and workspace.archived:
        raise Problem(409, "WORKSPACE_ARCHIVED", "Workspace is archived")


def editable_resource(
    alias: str,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    identifier: str,
    permission: Permission,
    *,
    active: bool = True,
) -> ResourceRow:
    """沿用编辑器的当前访问要求读取同一工作区的活动资源，在形成结构化提议前阻止越权引用。"""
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
    if active and resource.status == "ARCHIVED":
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
    """在准备提议时验证替换文档、原草稿修订及直接引用，草稿写入由后来独立授权的确认阶段提交。"""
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
    """按实际展示的审阅次序分别核对每项草稿，拒绝同批重复的资源编号或键，以固定后续确认顺序。"""
    return {
        "type": RESOURCE_BATCH_ACTION,
        "items": [
            resource_draft_proposal(alias, workspace, employee, item, context)
            for item in _items(value)
        ],
    }


def lifecycle_proposal(
    alias: str,
    settings: Settings,
    workspace: WorkspaceRow,
    employee: EmployeeRow,
    action: dict[str, Any],
    context: dict[str, Any],
) -> dict[str, Any]:
    """校验提议冻结草稿修订及来源摘要，发布提议同时复核数据库作业、冻结清单及其受管回执。"""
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
    from srv.agent.services.agent_validation_queries_orm import job_validation_progress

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
    """以当前工作区与公开运行编号查询数据库事实，让后续诊断、变更提议和审计使用相同运行归属。"""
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
    """沿用先前投影中可见的计划标识和修订，按最新授权复核发布的资源版本、矩阵以及执行设备。"""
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
    """核对已结束手动运行的原请求者和冻结指纹，恢复发布选择，并重新验证其依赖和当前设备资格。"""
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
    if (
        not isinstance(selection, dict)
        or ("suiteVersionId" in selection) == ("caseVersionIds" in selection)
        or sha256(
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
    """记录本轮可见运行及原快照身份，重新运行提议另行复核发布选择，保证审阅内容能够实际执行。"""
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
