"""按执行权限、冻结设备范围和当前作业状态请求取消。"""

from collections import defaultdict
from collections.abc import Callable
from typing import Any

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .control_orm import (
    AttemptRow,
    CaseExecutionRow,
    JobRow,
)
from .native_control import native_state
from .notification_write_orm import record_run_finished
from .run_drf import ExecutionRunView, authorized_run
from .services.results import aggregate
from .services.runs import run_representation


class _CancelRequest(serializers.Serializer[dict[str, Any]]):
    reason = serializers.CharField(trim_whitespace=False)


class _RunCancel(ExecutionRunView):
    def post(self, request: Request, workspace_id: str, run_id: str) -> Response:
        self.body(request, "CancelRequest", _CancelRequest)
        workspace, run = authorized_run(request, workspace_id, run_id, operation="cancel")
        if run.state == "FINISHED":
            return Response(run_representation(run.business_id, run))
        state = native_state(request)
        jobs = (
            JobRow.objects.using(state.alias)
            .filter(workspace_id=workspace.business_id, has_run_id=True, run_id=run.business_id)
            .exclude(state="FINISHED")
        )
        pending = list(
            jobs.only(
                "business_id",
                "case_execution_id",
                "active_attempt_id_value",
                "has_active_attempt_id",
            )
        )
        attempts = AttemptRow.objects.using(state.alias).filter(workspace_id=workspace.business_id)
        active_attempts = set(
            attempts.filter(
                business_id__in=[
                    job.active_attempt_id for job in pending if job.active_attempt_id is not None
                ],
            )
            .exclude(phase="FINISHED")
            .values_list("job_id", "business_id")
        )
        active_jobs = {
            job.business_id
            for job in pending
            if (job.business_id, job.active_attempt_id) in active_attempts
        }
        jobs.filter(business_id__in=active_jobs).update(
            state="CANCEL_REQUESTED", updated_by=state.actor
        )

        history: dict[str, list[str]] = defaultdict(list)
        for job_id, present, outcome in attempts.filter(
            job_id__in=[job.business_id for job in pending if job.business_id not in active_jobs],
            phase="FINISHED",
        ).values_list("job_id", "has_outcome", "outcome_value"):
            history[job_id].append(outcome if present and outcome else "INCOMPLETE")
        ready: dict[str, list[JobRow]] = defaultdict(list)
        for job in pending:
            if job.business_id not in active_jobs:
                ready[aggregate([*history[job.business_id], "CANCELLED"])].append(job)

        cases = CaseExecutionRow.objects.using(state.alias).filter(
            workspace_id=workspace.business_id,
            run_id=run.business_id,
        )
        for outcome, queued in ready.items():
            changes = {
                "state": "FINISHED",
                "has_outcome": True,
                "outcome_value": outcome,
                "updated_by": state.actor,
            }
            jobs.filter(business_id__in=[job.business_id for job in queued]).update(**changes)
            cases.filter(business_id__in=[job.case_execution_id for job in queued]).update(
                **changes
            )

        run.updated_by, run.reason_code_value, run.has_reason_code = (
            state.actor,
            "USER_CANCELLED",
            True,
        )
        fields = ["state", "reason_code_value", "has_reason_code", "updated_by"]
        if active_jobs:
            run.state = "CANCEL_REQUESTED"
        else:
            run.state = "FINISHED"
            run.has_outcome = True
            run.outcome_value = aggregate(
                [
                    outcome if present and outcome else "INCOMPLETE"
                    for present, outcome in cases.values_list("has_outcome", "outcome_value")
                ]
            )
            fields += ["has_outcome", "outcome_value"]
        run.save(update_fields=fields)
        if run.state == "FINISHED":
            record_run_finished(request, workspace, run)
        return Response(run_representation(run.business_id, run))


def run_cancel_views() -> dict[tuple[str, str], Callable[..., Response]]:
    return {("run-cancel", "POST"): _RunCancel.as_view()}
