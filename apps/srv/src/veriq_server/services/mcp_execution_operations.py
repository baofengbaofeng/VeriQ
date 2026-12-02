"""将员工审批绑定到计划修订和本次执行选择，提交时复核领域基准，并沿用实际运行的准入事务。"""

import json
from urllib.parse import urlencode

from jsonschema import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import Permission, WorkspaceScope
from ..contracts import canonical_bytes
from ..db import ExecutionPlan, User
from ..repositories.resource import ResourceRepository
from ..service import Problem, audit
from ..settings import Settings
from ..validation import validate_api
from .agent_selection import current_selection
from .agent_context import safe_plan
from .ai import sanitize
from .execution_plan import ExecutionPlanService, TriggerService
from .mcp_operations import ApprovalAccess, ApprovalPreview, EmployeeCall, JsonObject, StaleApproval
from .publish import validation_receipt
from .runs import RunService, selected_axes, validated_run_receipt
from .runtime import RuntimeService
from .snapshots import selected_dataset_rows, validate_initial_variables
from .workspace import WorkspaceRepository

_MANAGE = {"CREATE_PLAN", "UPDATE_PLAN", "ARCHIVE_PLAN"}


def execution_access(args: JsonObject) -> ApprovalAccess:
    permission = Permission.EDIT if args["action"] in _MANAGE else Permission.EXECUTE
    return ApprovalAccess(permission=permission)


async def authorize_execution(session: AsyncSession, user: User, args: JsonObject) -> None:
    scope = WorkspaceScope(args["workspaceId"])
    await WorkspaceRepository(session, scope).authorize(
        user, execution_access(args).permission, write=True
    )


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


def _check_revision(plan: ExecutionPlan, revision: int) -> None:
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
    """只列出白名单变量键的新增、删除或更新，判断同键变更时比较规范字节，历史私有键仅统计数量。"""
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


class ExecutionActions:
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

    async def _plan_data(
        self,
        service: ExecutionPlanService,
        workspace_id: str,
        args: JsonObject,
        plan: ExecutionPlan | None,
    ) -> JsonObject:
        submitted = args["plan"]
        self._check_variables(workspace_id, submitted)
        data = {
            **submitted,
            "variables": submitted.get(
                "variables", plan.selection.get("variables", {}) if plan else {}
            ),
            **({"revision": args["revision"]} if plan else {}),
        }
        _validate_request("ExecutionPlanWrite", data)
        await service.check_write(workspace_id, data, plan.id if plan else None)
        return data

    async def _run_selection(
        self, session: AsyncSession, scope: WorkspaceScope, user: User, data: JsonObject
    ) -> str:
        _validate_request("RunCreate", data)
        self._check_variables(scope.workspace_id, data)
        locators = ("suiteVersionId", "caseVersionIds", "draftValidationJobId")
        if sum(key in data for key in locators) != 1:
            raise Problem(400, "INVALID_SELECTION", "Choose exactly one execution source")
        repo = ResourceRepository(session, scope)
        if "draftValidationJobId" not in data:
            if "dataRowKeys" in data:
                raise Problem(422, "INVALID_DATA_ROW_SELECTION", "Rows require a frozen draft CASE")
            await current_selection(session, scope, user, {"type": "RUN_ONCE", "selection": data})
            ids = [data["suiteVersionId"]] if "suiteVersionId" in data else data["caseVersionIds"]
            for vid in ids:
                await validated_run_receipt(repo, await repo.version(vid))
            return "A published case matches the selected roles and browsers. Exact matrix is checked at submission."

        profile = self.settings.mcp
        allowed = profile.draft_debug_environments.get(scope.workspace_id, ()) if profile else ()
        if data["environmentVersionId"] not in allowed:
            raise Problem(
                403,
                "DRAFT_DEBUG_DISABLED",
                "Draft execution is disabled for this workspace and environment",
            )
        job = await repo.job(data["draftValidationJobId"])
        receipt = await validation_receipt(repo, job)
        resource = await repo.resource(receipt.resource_id)
        if resource.kind != "CASE" or resource.status == "ARCHIVED":
            raise Problem(
                422, "INVALID_DRAFT_CANDIDATE", "A validated active draft CASE is required"
            )
        source = json.loads((await repo.artifact(job.snapshot_hash)).content)
        if (
            source["sourceHash"] != receipt.source_hash
            or source["validationTarget"]["revision"] != receipt.revision
        ):
            raise Problem(409, "INVALID_RECEIPT", "Compiled draft source differs from its receipt")
        root = next(
            (
                a
                for a in source["assets"]
                if a["versionId"] == source["validationTarget"]["versionId"]
            ),
            None,
        )
        if not root or root["kind"] != "CASE":
            raise Problem(422, "INVALID_DRAFT_CANDIDATE", "A frozen draft CASE is required")
        document = root["document"]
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
        environment = await repo.version(data["environmentVersionId"])
        if (
            environment.kind != "ENVIRONMENT"
            or (await repo.resource(environment.resource_id)).status == "ARCHIVED"
            or not set(data["roleKeys"])
            <= {r["roleKey"] for r in environment.document_json["document"]["roles"]}
        ):
            raise Problem(
                422, "INVALID_SELECTION", "Choose roles from the active published Environment"
            )
        runtimes = [
            await RuntimeService(session).require_dispatch(user, scope.workspace_id, rid)
            for rid in data["runtimeIds"]
        ]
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

    async def preview(
        self, session: AsyncSession, call: EmployeeCall, args: JsonObject
    ) -> ApprovalPreview:
        action = args["action"]
        scope = WorkspaceScope(args["workspaceId"])
        service = ExecutionPlanService(session, call.user)
        plan = await service.get(scope.workspace_id, args["planId"]) if "planId" in args else None
        if plan is not None:
            _check_revision(plan, args["revision"])
        base = {"revision": plan.revision} if plan is not None else {}
        references = [plan.id] if plan is not None else []
        if action in {"CREATE_PLAN", "UPDATE_PLAN"}:
            data = await self._plan_data(service, scope.workspace_id, args, plan)
            await current_selection(session, scope, call.user, {"type": "SAVE_PLAN", "plan": data})
            prior = safe_plan(plan) if plan else {}
            diff = [
                _change(key, value, prior.get(key))
                for key, value in data.items()
                if key not in {"variables", "revision"} and prior.get(key) != value
            ]
            if "variables" in args["plan"]:
                before = plan.selection.get("variables", {}) if plan else {}
                diff.extend(
                    _variable_diff(
                        before, data["variables"], self._variable_keys(scope.workspace_id)
                    )
                )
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
            message = await self._run_selection(session, scope, call.user, selection)
            diff = [_change(key, value) for key, value in safe_plan(plan).items()]
            diff.extend(
                _change(key, sanitize(args[key])) for key in ("buildSha", "reason") if key in args
            )
            references.extend(_reference_ids(selection))
            summary = f"Trigger {plan.name} at revision {plan.revision}. {message}"
        elif action == "RUN_ONCE":
            selection = args["selection"]
            summary = await self._run_selection(session, scope, call.user, selection)
            diff = [_change(key, value) for key, value in selection.items() if key != "variables"]
            if "variables" in selection:
                diff.append(_change("variableKeys", sorted(selection["variables"])))
            references.extend(_reference_ids(selection))
        else:
            run = await RunService(session, call.user).get(scope.workspace_id, args["runId"])
            diff = [
                _change("runId", run.id),
                _change("state", run.state),
                _change("reason", sanitize(args["reason"])),
            ]
            summary = (
                "Request cancellation of the selected Run. Its state reflects the actual execution."
            )
            references.append(run.id)
        return ApprovalPreview(
            action=action,
            summary=summary,
            diff=diff,
            reference_ids=list(dict.fromkeys(references))[:100],
            base_revisions=base,
        )

    async def is_current(
        self, session: AsyncSession, call: EmployeeCall, args: JsonObject, base: JsonObject
    ) -> bool:
        if "planId" in args:
            plan = await ExecutionPlanService(session, call.user).get(
                args["workspaceId"], args["planId"]
            )
            _check_revision(plan, base["revision"])
        return True

    async def execute(
        self, session: AsyncSession, call: EmployeeCall, args: JsonObject
    ) -> JsonObject:
        assert call.operation_id
        action = args["action"]
        workspace_id = args["workspaceId"]
        scope = WorkspaceScope(workspace_id)
        plans = ExecutionPlanService(session, call.user)
        plan_id = args.get("planId")
        if action in {"CREATE_PLAN", "UPDATE_PLAN"}:
            prior = await plans.get(workspace_id, plan_id) if plan_id else None
            data = await self._plan_data(plans, workspace_id, args, prior)
            updated = await plans.write(workspace_id, data, plan_id)
            return {
                "planId": updated.id,
                "revision": updated.revision,
                "archived": updated.archived,
            }
        if action == "ARCHIVE_PLAN":
            await plans.archive(workspace_id, args["planId"], args["revision"])
            return {"planId": args["planId"], "revision": args["revision"] + 1, "archived": True}

        runs = RunService(session, call.user)
        key = f"mcp:{action.lower()}:{call.operation_id}"
        if action == "TRIGGER_PLAN":
            assert plan_id
            plan = await plans.get(workspace_id, plan_id)
            selection = {
                k: v
                for k, v in plan.selection.items()
                if k not in {"overlapPolicy", "maxCaseRetries", "variables"}
            }
            await self._run_selection(session, scope, call.user, selection)
            trigger = await TriggerService(session, call.user).trigger(
                scope, plan_id, {k: args[k] for k in ("reason", "buildSha") if k in args}, key
            )
            triggered = await runs.get(workspace_id, trigger["runId"])
            result: JsonObject = {**trigger, "state": triggered.state}
            if triggered.outcome:
                result["outcome"] = triggered.outcome
        elif action == "RUN_ONCE":
            selection = args["selection"]
            await self._run_selection(session, scope, call.user, selection)
            run = await runs.create(workspace_id, key, selection)
            result = {"runId": run["id"], "state": run["state"], "decision": "ENQUEUED"}
            if "outcome" in run:
                result["outcome"] = run["outcome"]
        else:
            run = await runs.cancel(workspace_id, args["runId"])
            result = {"runId": run["id"], "state": run["state"], "reason": sanitize(args["reason"])}
            if "outcome" in run:
                result["outcome"] = run["outcome"]
        audit(
            session,
            f"mcp.execution.{action.lower()}",
            call.user.id,
            result["runId"],
            workspace_id=workspace_id,
            record_id=call.operation_id,
        )
        query = urlencode({"workspaceId": workspace_id, "runId": result["runId"]})
        return {**result, "reportUrl": f"{self.settings.public_url}/reports?{query}"}
