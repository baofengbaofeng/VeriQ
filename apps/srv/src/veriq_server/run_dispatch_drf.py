"""员工手工运行和受限计划触发共用原生准入及执行入队。"""

from collections.abc import Callable
from hashlib import sha256
from typing import Any, Literal

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .auth.authorization import Permission
from .contracts import canonical_bytes
from .control_orm import AttemptRow, ExecutionPlanRow, JobRow, ResourceRow, RunRow, WorkspaceRow
from .db import Database
from .native_control import bind_native_machine, native_employee, native_state
from .notification_write_orm import record_run_finished
from .run_drf import ExecutionBearer, ExecutionRunView, authorized_run, require_plan
from .run_queue_orm import RunQueue
from .service import Problem
from .services.runs import run_representation
from .workspace_drf import authorize_workspace, record_workspace_audit


class _RunCreate(serializers.Serializer[dict[str, Any]]):
    caseVersionIds = serializers.ListField(
        child=serializers.CharField(trim_whitespace=False), required=False
    )
    suiteVersionId = serializers.CharField(trim_whitespace=False, required=False)
    environmentVersionId = serializers.CharField(trim_whitespace=False)
    roleKeys = serializers.ListField(child=serializers.CharField(trim_whitespace=False))
    browsers = serializers.ListField(child=serializers.CharField(trim_whitespace=False))
    runtimeIds = serializers.ListField(child=serializers.CharField(trim_whitespace=False))
    variables = serializers.DictField(required=False)
    executionLocation = serializers.ChoiceField(
        choices=("MANAGED_CLOUD", "CONNECTED_LOCAL"), required=False
    )
    maxRetries = serializers.IntegerField(min_value=0, max_value=1, required=False)
    draftValidationJobId = serializers.CharField(trim_whitespace=False, required=False)
    dataRowKeys = serializers.ListField(
        child=serializers.CharField(trim_whitespace=False), required=False
    )


class _Trigger(serializers.Serializer[dict[str, Any]]):
    buildSha = serializers.CharField(max_length=160, trim_whitespace=False, required=False)
    reason = serializers.CharField(max_length=500, trim_whitespace=False, required=False)


class _DispatchView(ExecutionRunView):
    database: Database | None = None


def _existing_run(alias: str, workspace_id: str, key: str) -> RunRow | None:
    return (
        RunRow.objects.using(alias).filter(workspace_id=workspace_id, idempotency_key=key).first()
    )


class _CreateRun(_DispatchView):
    def post(self, request: Request, workspace_id: str) -> Response:
        data = self.body(request, "RunCreate", _RunCreate)
        if isinstance(request.user, ExecutionBearer):
            raise Problem(403, "PLAN_REQUIRED", "Service token must trigger an authorized plan")
        workspace = authorize_workspace(request, workspace_id, Permission.EXECUTE, write=True)
        key = request.headers.get("Idempotency-Key", "")
        if not key or len(key) > 160:
            raise Problem(400, "IDEMPOTENCY_KEY_REQUIRED", "Bounded idempotency key required")
        actor = native_employee(request).business_id
        fingerprint = sha256(canonical_bytes({"actorId": actor, "request": data})).hexdigest()
        run = _existing_run(native_state(request).alias, workspace_id, key)
        if run is not None:
            if run.request_hash != fingerprint:
                raise Problem(409, "IDEMPOTENCY_CONFLICT", "Run request changed")
        else:
            assert self.database is not None
            run = RunQueue(request, self.database, workspace, actor).create(data, key, fingerprint)
        return Response(run_representation(run.business_id, run), status=202)


def _current_plan(
    request: Request, workspace_id: str, plan_id: str, bearer: ExecutionBearer | None
) -> tuple[WorkspaceRow, ExecutionPlanRow]:
    alias = native_state(request).alias
    if bearer is not None:
        workspace = WorkspaceRow.objects.using(alias).filter(business_id=workspace_id).first()
        if workspace is None:
            raise Problem(
                403,
                "EXECUTION_SCOPE_FORBIDDEN",
                "Current explicit plan and operation scope required",
            )
        return workspace, require_plan(alias, workspace, bearer, plan_id, "trigger")
    workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
    plan = (
        ExecutionPlanRow.objects.using(alias)
        .filter(workspace_id=workspace_id, business_id=plan_id)
        .first()
    )
    if plan is None:
        raise Problem(404, "PLAN_NOT_FOUND", "Execution plan not found")
    if plan.archived:
        raise Problem(409, "PLAN_ARCHIVED", "Execution plan is archived")
    return workspace, plan


def _has_overlap(alias: str, workspace_id: str, plan_id: str) -> bool:
    prior = RunRow.objects.using(alias).filter(
        workspace_id=workspace_id, plan_id=plan_id, has_plan_id=True
    )
    if prior.exclude(state="FINISHED").exists():
        return True
    jobs = JobRow.objects.using(alias).filter(
        workspace_id=workspace_id,
        has_run_id=True,
        run_id__in=prior.values("business_id"),
    )
    return (
        AttemptRow.objects.using(alias)
        .filter(workspace_id=workspace_id, job_id__in=jobs.values("business_id"))
        .exclude(capacity_state="RELEASED")
        .exists()
    )


def _receipt(run: RunRow, decision: Literal["ENQUEUED", "REUSED", "SKIPPED"]) -> Response:
    return Response(
        {
            "decision": decision,
            "runId": run.business_id,
            "statusUrl": f"/api/v1/workspaces/{run.workspace_id}/runs/{run.business_id}",
        },
        status=202 if decision == "ENQUEUED" else 200,
    )


class _TriggerPlan(_DispatchView):
    def post(self, request: Request, workspace_id: str, plan_id: str) -> Response:
        input_data = self.body(request, "TriggerRequest", _Trigger)
        subject = request.user
        bearer = subject if isinstance(subject, ExecutionBearer) else None
        workspace, plan = _current_plan(request, workspace_id, plan_id, bearer)
        key = request.headers.get("Idempotency-Key", "")
        if not key or len(key) > 160 or any(not 33 <= ord(character) <= 126 for character in key):
            raise Problem(
                400, "IDEMPOTENCY_KEY_REQUIRED", "Printable bounded idempotency key required"
            )
        if bearer is None:
            authorize_workspace(request, workspace_id, Permission.EXECUTE, write=True)
            initiator = actor = native_employee(request).business_id
        else:
            actor = bearer.token.business_id
            initiator = bearer.account.initiator_user_id
        fingerprint = sha256(
            canonical_bytes({"actor": actor, "planId": plan_id, "input": input_data})
        ).hexdigest()
        state = native_state(request)
        existing = _existing_run(state.alias, workspace_id, key)
        if existing is not None:
            if (
                existing.request_hash != fingerprint
                or not existing.has_plan_id
                or existing.plan_id != plan_id
            ):
                raise Problem(409, "IDEMPOTENCY_CONFLICT", "Trigger input or principal changed")
            if bearer is not None:
                authorized_run(request, workspace_id, existing.business_id, operation="trigger")
            return _receipt(existing, "REUSED")

        assert self.database is not None
        queue = RunQueue(request, self.database, workspace, initiator, bearer, plan)
        resources = ResourceRow.objects.using(state.alias).filter(workspace_id=workspace_id)
        selection = plan.selection
        for value in (selection["suiteVersionId"], selection["environmentVersionId"]):
            version = queue.version(value)
            resource = resources.filter(business_id=version.resource_id).first()
            if resource is None:
                raise Problem(404, "RESOURCE_NOT_FOUND", "Resource not found")
            if resource.status == "ARCHIVED":
                raise Problem(
                    409, "RESOURCE_ARCHIVED", "Plan requires an active published resource"
                )
        runtimes = queue.runtimes(selection["runtimeIds"])
        if bearer is not None:
            bind_native_machine(
                state, "SERVICE", bearer.account.business_id, workspace_id=workspace_id
            )
        if plan.next_sequence >= 2147483646:
            raise Problem(409, "PLAN_SEQUENCE_EXHAUSTED", "Create a new execution plan")
        overlap = _has_overlap(state.alias, workspace_id, plan_id)
        policy = selection["overlapPolicy"]
        if overlap and policy == "REJECT":
            raise Problem(409, "PLAN_OVERLAP", "Earlier plan execution is unfinished")
        data = {
            name: value
            for name, value in selection.items()
            if name not in {"overlapPolicy", "maxCaseRetries"}
        }
        data.update(maxRetries=selection["maxCaseRetries"], triggerInput=input_data)
        plan.next_sequence += 1
        plan.updated_by = state.actor
        plan.save(update_fields=["next_sequence", "updated_by"])
        if overlap and policy == "SKIP":
            run = queue.skip(data, key, fingerprint, runtimes[0].location)
        else:
            run = queue.create(data, key, fingerprint, runtimes=runtimes)
        if run.state == "FINISHED":
            record_run_finished(request, workspace, run)
        record_workspace_audit(
            request, workspace, "execution_plan.triggered", run.business_id, user_id=initiator
        )
        return _receipt(run, "SKIPPED" if run.outcome == "SKIPPED" else "ENQUEUED")


def run_dispatch_views(db: Database) -> dict[tuple[str, str], Callable[..., Response]]:
    return {
        ("runs", "POST"): _CreateRun.as_view(database=db),
        ("plan-trigger", "POST"): _TriggerPlan.as_view(database=db),
    }
