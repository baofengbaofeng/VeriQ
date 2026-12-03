"""员工手工运行与受限计划触发复用原生执行准入和冻结入队，在同一工作区事务登记原请求及回执。"""

from collections.abc import Awaitable, Callable
from typing import Any, Literal

from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from srv.accounts.auth.authorization import Permission
from srv.core.problem import Problem
from srv.execution.models import ExecutionPlanRow, RunRow
from srv.execution.native_run_access import ExecutionRunView, authorized_run
from srv.execution.run_queue_orm import RunQueue
from srv.execution.services.run_access_orm import ExecutionBearer, require_plan
from srv.execution.services.run_commands_orm import enqueue_employee_run, trigger_workspace_plan
from srv.execution.services.runs import run_representation
from srv.persistence.db import Database
from srv.transport.native_control import bind_native_machine, native_employee, native_state
from srv.transport.serializers import RequestSerializer
from srv.workspaces.models import WorkspaceRow
from srv.workspaces.native_access import authorize_workspace


class _RunCreate(RequestSerializer[dict[str, Any]]):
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


class _Trigger(RequestSerializer[dict[str, Any]]):
    buildSha = serializers.CharField(max_length=160, trim_whitespace=False, required=False)
    reason = serializers.CharField(max_length=500, trim_whitespace=False, required=False)


class _DispatchView(ExecutionRunView):
    database: Database | None = None

    def queue(
        self,
        request: Request,
        workspace: WorkspaceRow,
        initiator: str,
        bearer: ExecutionBearer | None = None,
        plan: ExecutionPlanRow | None = None,
    ) -> RunQueue:
        """构建使用当前事务连接的入队用例，传入已验证主体、可选计划权限和提交后通知编译工作的回调。"""
        assert self.database is not None
        state = native_state(request)

        def schedule(callback: Callable[[], Awaitable[None]]) -> None:
            state.after_commit = callback

        return RunQueue(
            state.alias, state.actor, self.database, workspace, initiator, schedule, bearer, plan
        )


class _CreateRun(_DispatchView):
    def post(self, request: Request, workspace_id: str) -> Response:
        """验证员工执行权限与幂等键，匹配请求摘要时回放已有运行，否则按当前选择冻结并创建运行。"""
        data = self.body(request, "RunCreate", _RunCreate)
        if isinstance(request.user, ExecutionBearer):
            raise Problem(403, "PLAN_REQUIRED", "Service token must trigger an authorized plan")
        workspace = authorize_workspace(request, workspace_id, Permission.EXECUTE, write=True)
        key = request.headers.get("Idempotency-Key", "")
        if not key or len(key) > 160:
            raise Problem(400, "IDEMPOTENCY_KEY_REQUIRED", "Bounded idempotency key required")
        actor = native_employee(request).business_id
        run = enqueue_employee_run(self.queue(request, workspace, actor), key, data)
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
        """校验员工或计划资格并验证重放请求，复核资源与设备后按重叠策略分配计划序号并记录运行结果。"""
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
        state = native_state(request)

        def authorize_replay(existing: RunRow) -> None:
            authorized_run(request, workspace_id, existing.business_id, operation="trigger")

        def bind_scope() -> None:
            assert bearer is not None
            bind_native_machine(
                state, "SERVICE", bearer.account.business_id, workspace_id=workspace_id
            )

        queue = self.queue(request, workspace, initiator, bearer, plan)
        run, decision = trigger_workspace_plan(
            queue,
            actor,
            key,
            input_data,
            authorize_replay=authorize_replay if bearer is not None else None,
            bind_scope=bind_scope if bearer is not None else None,
        )
        return _receipt(run, decision)


def run_dispatch_views(db: Database) -> dict[tuple[str, str], Callable[..., Response]]:
    """将员工手工入队和计划触发装配到生产方法，向两个入口传递用于提交后通知工作的数据库依赖。"""
    return {
        ("runs", "POST"): _CreateRun.as_view(database=db),
        ("plan-trigger", "POST"): _TriggerPlan.as_view(database=db),
    }
