"""Bind employee approval to the plan revision and this execution selection.

Submission rechecks the domain baseline and reuses the actual run admission transaction.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING
from urllib.parse import urlencode

from jsonschema import ValidationError

from srv.accounts.auth.authorization import Permission
from srv.agent.services.agent_context import PLAN_FIELDS
from srv.ai.services.output_policy import sanitize
from srv.config.settings import Settings
from srv.core.contracts import canonical_bytes
from srv.core.problem import Problem
from srv.core.validation import validate_api
from srv.execution.services.plan_queries_orm import get_workspace_plan
from srv.execution.services.run_queries_orm import get_workspace_run
from srv.execution.services.runs import selected_axes
from srv.execution.services.selection_orm import check_published_selection
from srv.mcp_api.operations import (
    ApprovalAccess,
    ApprovalPreview,
    JsonObject,
    OrmApprovalCall,
    StaleApproval,
)
from srv.resources.services.resource_queries import get_workspace_resource, workspace_versions
from srv.resources.services.snapshots import selected_dataset_rows, validate_initial_variables
from srv.resources.services.validation_queries_orm import (
    get_validation_receipt,
    get_workspace_job,
    published_validation_receipt,
)
from srv.execution.run_queue_orm import RunQueue
from srv.execution.services.dispatch_orm import check_runtime_dispatch
from srv.execution.services.plan_commands_orm import (
    check_plan_write,
    archive_workspace_plan,
    write_workspace_plan,
)
from srv.execution.services.run_commands_orm import (
    cancel_workspace_run,
    enqueue_employee_run,
    trigger_workspace_plan,
)
from srv.operations.domain_audit_orm import record_domain_audit
from srv.reports.artifact_orm import read_native_artifact
from srv.workspaces.services.access_orm import authorize_workspace_member

if TYPE_CHECKING:
    from srv.execution.models import ExecutionPlanRow
    from srv.workspaces.models import WorkspaceRow

_MANAGE = {"CREATE_PLAN", "UPDATE_PLAN", "ARCHIVE_PLAN"}


def execution_access(args: JsonObject) -> ApprovalAccess:
    """Choose the workspace domain permission from the frozen action.

    Plan creation, update, and archive use edit permission; other run operations use execute
    permission.
    """
    permission = Permission.EDIT if args["action"] in _MANAGE else Permission.EXECUTE
    return ApprovalAccess(permission=permission)


def _workspace(call: OrmApprovalCall, args: JsonObject) -> WorkspaceRow:

    return authorize_workspace_member(
        call.alias,
        call.employee_id,
        args["workspaceId"],
        execution_access(args).permission,
        write=True,
    )


def authorize_execution(call: OrmApprovalCall, args: JsonObject) -> None:
    """Recheck the workspace and actual authorized capabilities in the current installation transaction.

    Execute and edit types use their corresponding write permissions.
    """
    _workspace(call, args)


def _safe_plan(plan: ExecutionPlanRow) -> JsonObject:
    return {
        "name": plan.name,
        "revision": plan.revision,
        **{key: plan.selection[key] for key in PLAN_FIELDS},
    }


def _validate_request(name: str, data: JsonObject) -> None:
    try:
        validate_api(name, data)
    except ValidationError:
        raise Problem(400, "INVALID_ARGUMENTS", "Invalid execution selection") from None


def _change(path: str, after: object, before: object = None) -> JsonObject:
    result = {"path": "/" + path, "changeType": "SET", "after": after}
    if before is not None:
        result["before"] = before
    return result


def _check_revision(plan: ExecutionPlanRow, revision: int) -> None:
    if plan.archived or plan.revision != revision:
        raise StaleApproval("PLAN_REVISION_CONFLICT", "Review the current active plan revision")


def _reference_ids(selection: JsonObject) -> list[str]:
    return list(
        dict.fromkeys(
            [
                *[
                    selection[key]
                    for key in ("suiteVersionId", "environmentVersionId", "draftValidationJobId")
                    if key in selection
                ],
                *selection.get("caseVersionIds", []),
                *selection.get("runtimeIds", []),
            ]
        )
    )[:100]


def _variable_diff(
    before: JsonObject, after: JsonObject, public_keys: frozenset[str]
) -> list[JsonObject]:
    """List only additions, deletions, or updates of allowlisted variable keys.

    Same-key changes compare canonical bytes; historical private keys are only counted.
    """
    changes = []
    for key in sorted(public_keys & (before.keys() | after.keys())):
        if key not in before:
            changes.append({"key": key, "changeType": "ADD"})
        elif key not in after:
            changes.append({"key": key, "changeType": "REMOVE"})
        elif canonical_bytes(before[key]) != canonical_bytes(after[key]):
            changes.append({"key": key, "changeType": "UPDATE"})
    diff = [_change("variableChanges", changes)] if changes else []
    hidden = len(before.keys() - public_keys)
    if hidden:
        diff.append(_change("unlistedVariableCount", 0, hidden))
    return diff


def _validated_case_document(alias: str, workspace_id: str, data: JsonObject) -> JsonObject:
    job = get_workspace_job(alias, workspace_id, data["draftValidationJobId"])
    receipt = get_validation_receipt(alias, job)
    resource = get_workspace_resource(alias, workspace_id, receipt.resource_id)
    if resource.kind != "CASE" or resource.status == "ARCHIVED":
        raise Problem(422, "INVALID_DRAFT_CANDIDATE", "A validated active draft CASE is required")
    source = json.loads(read_native_artifact(alias, workspace_id, job.snapshot_hash).content)
    if (
        source["sourceHash"] != receipt.source_hash
        or source["validationTarget"]["revision"] != receipt.revision
    ):
        raise Problem(409, "INVALID_RECEIPT", "Compiled draft source differs from its receipt")
    root = next(
        (a for a in source["assets"] if a["versionId"] == source["validationTarget"]["versionId"]),
        None,
    )
    if not root or root["kind"] != "CASE":
        raise Problem(422, "INVALID_DRAFT_CANDIDATE", "A frozen draft CASE is required")
    document: JsonObject = root["document"]
    validate_initial_variables(document.get("initialVariables", {}), data.get("variables", {}))
    if "dataRowKeys" in data:
        dataset = next(
            (
                a
                for a in source["assets"]
                if a["versionId"] == document.get("datasetVersionId") and a["kind"] == "DATASET"
            ),
            None,
        )
        if not dataset:
            raise Problem(422, "INVALID_DATA_ROW_SELECTION", "Rows require a frozen dataset")
        selected_dataset_rows(dataset["document"], data["dataRowKeys"])
    return document


class ExecutionActions:
    """Connect approved previews and execution for plan changes and run operations.

    The original domain services validate the selection, permissions, and task facts.
    """

    def __init__(self, settings: Settings):
        self.settings = settings

    def _variable_keys(self, workspace_id: str) -> frozenset[str]:
        profile = self.settings.mcp
        return frozenset(profile.variable_keys.get(workspace_id, ())) if profile else frozenset()

    def _check_variables(self, workspace_id: str, data: JsonObject) -> None:
        if "variables" not in data:
            return
        variables = data["variables"]
        if set(variables) - self._variable_keys(workspace_id) or sanitize(variables) != variables:
            raise Problem(
                422,
                "VARIABLE_NOT_ALLOWED",
                "Only authorized non-sensitive variable keys are allowed",
            )
        if len(canonical_bytes(variables)) > 32 * 1024:
            raise Problem(413, "PAYLOAD_TOO_LARGE", "Execution variables exceed 32 KiB")

    def _plan_data(
        self,
        call: OrmApprovalCall,
        workspace: WorkspaceRow,
        args: JsonObject,
        plan: ExecutionPlanRow | None,
    ) -> JsonObject:

        submitted = args["plan"]
        self._check_variables(workspace.business_id, submitted)
        data = {
            **submitted,
            "variables": submitted.get(
                "variables", plan.selection.get("variables", {}) if plan else {}
            ),
            **({"revision": args["revision"]} if plan else {}),
        }
        _validate_request("ExecutionPlanWrite", data)
        check_plan_write(call.alias, call.employee_id, workspace, data, plan)
        return data

    def _run_selection(
        self, call: OrmApprovalCall, workspace: WorkspaceRow, data: JsonObject
    ) -> str:

        _validate_request("RunCreate", data)
        workspace_id = workspace.business_id
        self._check_variables(workspace_id, data)
        locators = ("suiteVersionId", "caseVersionIds", "draftValidationJobId")
        if sum(key in data for key in locators) != 1:
            raise Problem(400, "INVALID_SELECTION", "Choose exactly one execution source")
        if "draftValidationJobId" not in data:
            if "dataRowKeys" in data:
                raise Problem(422, "INVALID_DATA_ROW_SELECTION", "Rows require a frozen draft CASE")
            versions = check_published_selection(call.alias, call.employee_id, workspace, data)
            ids = [data["suiteVersionId"]] if "suiteVersionId" in data else data["caseVersionIds"]
            for vid in ids:
                published_validation_receipt(call.alias, versions[vid])
            return "A published case matches the selected roles and browsers. Exact matrix is checked at submission."

        profile = self.settings.mcp
        allowed = profile.draft_debug_environments.get(workspace_id, ()) if profile else ()
        if data["environmentVersionId"] not in allowed:
            raise Problem(
                403,
                "DRAFT_DEBUG_DISABLED",
                "Draft execution is disabled for this workspace and environment",
            )
        document = _validated_case_document(call.alias, workspace_id, data)
        environment = (
            workspace_versions(call.alias, workspace_id)
            .select_related("resource")
            .filter(business_id=data["environmentVersionId"])
            .first()
        )
        if environment is None:
            raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
        if (
            environment.kind != "ENVIRONMENT"
            or environment.resource.status == "ARCHIVED"
            or not set(data["roleKeys"])
            <= {r["roleKey"] for r in environment.document_json["document"]["roles"]}
        ):
            raise Problem(
                422, "INVALID_SELECTION", "Choose roles from the active published Environment"
            )
        runtimes = check_runtime_dispatch(
            call.alias, call.employee_id, workspace, data["runtimeIds"]
        )
        locations = {runtime.location for runtime in runtimes}
        if (
            len(locations) != 1
            or data.get("executionLocation", next(iter(locations))) not in locations
        ):
            raise Problem(
                422, "RUNTIME_LOCATION_MISMATCH", "Select Runtimes in one execution location"
            )
        if not set(data["browsers"]) <= {
            browser for runtime in runtimes for browser in runtime.capabilities.get("browsers", ())
        } or not all(selected_axes({}, document["roleKey"], data)):
            raise Problem(
                422, "INVALID_SELECTION", "Draft has no matching role and browser combination"
            )
        return "A successful managed draft validation is selected. Exact matrix is checked at submission."

    def _plan_changes(
        self, workspace_id: str, args: JsonObject, plan: ExecutionPlanRow | None, data: JsonObject
    ) -> list[JsonObject]:
        prior = _safe_plan(plan) if plan else {}
        diff = [
            _change(key, value, prior.get(key))
            for key, value in data.items()
            if key not in {"variables", "revision"} and prior.get(key) != value
        ]
        if "variables" in args["plan"]:
            before = plan.selection.get("variables", {}) if plan else {}
            diff.extend(
                _variable_diff(before, data["variables"], self._variable_keys(workspace_id))
            )
        return diff

    def preview(self, call: OrmApprovalCall, args: JsonObject) -> ApprovalPreview:
        """Validate the frozen selection against the current plan or run.

        A reviewable diff, public references, and revision baseline are generated; variables show
        only approved key names.
        """
        action = args["action"]

        workspace = _workspace(call, args)
        workspace_id = workspace.business_id
        plan = None
        if "planId" in args:
            authorize_workspace_member(call.alias, call.employee_id, workspace_id)
            plan = get_workspace_plan(call.alias, workspace_id, args["planId"])
        if plan is not None:
            _check_revision(plan, args["revision"])
        base = {"revision": plan.revision} if plan is not None else {}
        references = [plan.business_id] if plan is not None else []
        if action in {"CREATE_PLAN", "UPDATE_PLAN"}:
            data = self._plan_data(call, workspace, args, plan)
            check_published_selection(call.alias, call.employee_id, workspace, data)
            diff = self._plan_changes(workspace_id, args, plan, data)
            references.extend(_reference_ids(data))
            summary = f"Save execution plan {data['name']}. A published case matches the reviewed selection."
        elif action == "ARCHIVE_PLAN":
            assert plan is not None
            diff = [_change("archived", True, False), _change("revision", plan.revision)]
            summary = f"Archive execution plan {plan.name} and retain execution history"
        elif action == "TRIGGER_PLAN":
            assert plan is not None
            selection = {
                k: v
                for k, v in plan.selection.items()
                if k not in {"overlapPolicy", "maxCaseRetries", "variables"}
            }
            message = self._run_selection(call, workspace, selection)
            diff = [_change(key, value) for key, value in _safe_plan(plan).items()]
            diff.extend(
                _change(key, sanitize(args[key])) for key in ("buildSha", "reason") if key in args
            )
            references.extend(_reference_ids(selection))
            summary = f"Trigger {plan.name} at revision {plan.revision}. {message}"
        elif action == "RUN_ONCE":
            selection = args["selection"]
            summary = self._run_selection(call, workspace, selection)
            diff = [_change(key, value) for key, value in selection.items() if key != "variables"]
            if "variables" in selection:
                diff.append(_change("variableKeys", sorted(selection["variables"])))
            references.extend(_reference_ids(selection))
        else:
            authorize_workspace_member(call.alias, call.employee_id, workspace_id)
            run = get_workspace_run(call.alias, workspace_id, args["runId"])
            diff = [
                _change("runId", run.business_id),
                _change("state", run.state),
                _change("reason", sanitize(args["reason"])),
            ]
            summary = (
                "Request cancellation of the selected Run. Its state reflects the actual execution."
            )
            references.append(run.business_id)
        return ApprovalPreview(
            action=action,
            summary=summary,
            diff=diff,
            reference_ids=list(dict.fromkeys(references))[:100],
            base_revisions=base,
        )

    def is_current(self, call: OrmApprovalCall, args: JsonObject, base: JsonObject) -> bool:
        """Re-read the related plan in the same approval transaction.

        The original revision and active state are preserved; a changed plan disallows the frozen
        preview.
        """
        if "planId" in args:
            workspace = authorize_workspace_member(
                call.alias, call.employee_id, args["workspaceId"]
            )
            plan = get_workspace_plan(call.alias, workspace.business_id, args["planId"])
            _check_revision(plan, base["revision"])
        return True

    def execute(self, call: OrmApprovalCall, args: JsonObject) -> JsonObject:
        """Apply the plan or run operation in the original approval transaction.

        Current admission and audit are reused, and the run idempotency key is built from the approval
        ID.
        """

        assert call.operation_id
        action = args["action"]
        workspace = _workspace(call, args)
        workspace_id = workspace.business_id
        plan_id = args.get("planId")
        plan = (
            get_workspace_plan(call.alias, workspace_id, plan_id) if plan_id is not None else None
        )
        if action in {"CREATE_PLAN", "UPDATE_PLAN"}:
            data = self._plan_data(call, workspace, args, plan)
            updated = write_workspace_plan(call.alias, call.employee_id, workspace, data, plan)
            return {
                "planId": updated.business_id,
                "revision": updated.revision,
                "archived": updated.archived,
            }
        if action == "ARCHIVE_PLAN":
            assert plan is not None
            archived = archive_workspace_plan(call.alias, call.employee_id, plan, args["revision"])
            return {
                "planId": archived.business_id,
                "revision": archived.revision,
                "archived": archived.archived,
            }

        return self._execute_run(call, workspace, args, plan)

    def _execute_run(
        self,
        call: OrmApprovalCall,
        workspace: WorkspaceRow,
        args: JsonObject,
        plan: ExecutionPlanRow | None,
    ) -> JsonObject:
        workspace_id = workspace.business_id
        action = args["action"]
        actor = "USER:" + call.employee_id
        key = f"mcp:{action.lower()}:{call.operation_id}"
        queue = RunQueue(
            call.alias,
            actor,
            call.database,
            workspace,
            call.employee_id,
            call.after_commit,
            plan=plan,
        )
        extra: JsonObject
        if action == "TRIGGER_PLAN":
            assert plan is not None
            selection = {
                k: v
                for k, v in plan.selection.items()
                if k not in {"overlapPolicy", "maxCaseRetries", "variables"}
            }
            self._run_selection(call, workspace, selection)
            run, decision = trigger_workspace_plan(
                queue,
                call.employee_id,
                key,
                {k: args[k] for k in ("reason", "buildSha") if k in args},
            )
            extra = {
                "decision": decision,
                "statusUrl": f"/api/v1/workspaces/{workspace_id}/runs/{run.business_id}",
            }
        elif action == "RUN_ONCE":
            selection = args["selection"]
            self._run_selection(call, workspace, selection)
            run = enqueue_employee_run(queue, key, selection)
            extra = {"decision": "ENQUEUED"}
        else:
            run = cancel_workspace_run(
                call.alias,
                actor,
                workspace,
                get_workspace_run(call.alias, workspace_id, args["runId"]),
            )
            extra = {"reason": sanitize(args["reason"])}
        record_domain_audit(
            call.alias,
            actor,
            f"mcp.execution.{action.lower()}",
            run.business_id,
            actor_id=call.employee_id,
            workspace_id=workspace_id,
            record_id=call.operation_id,
        )
        query = urlencode({"workspaceId": workspace_id, "runId": run.business_id})
        return {
            **extra,
            "runId": run.business_id,
            "state": run.state,
            "reportUrl": f"{self.settings.public_url}/reports?{query}",
            **({"outcome": run.outcome} if run.outcome else {}),
        }
