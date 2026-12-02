"""以当前员工会话或受限计划资格读取工作区运行。"""

import json
from collections.abc import Callable
from dataclasses import dataclass
from functools import reduce
from operator import or_
from typing import Literal

from django.db.models import Case, CharField, Q, QuerySet, Value, When
from django.db.models.functions import Cast, Lower
from rest_framework.authentication import BaseAuthentication
from rest_framework.request import Request
from rest_framework.response import Response

from .auth.authorization import Permission
from .control_orm import (
    ArtifactRow,
    EmployeeRow,
    ExecutionPlanRow,
    RunRow,
    RuntimeBindingRow,
    ServiceAccountRow,
    ServiceTokenRow,
    SessionRow,
    WorkspaceRow,
)
from .native_control import (
    DjangoQueryArguments,
    EmployeeAuthentication,
    NativeAPIView,
    bind_native_machine,
    native_state,
)
from .pagination import Page, enums
from .runtime_drf import require_current_runtime_owner
from .service import Problem, digest, now
from .services.runs import (
    OUTCOMES,
    PENDING_RUN_LABEL,
    RUN_ORDERS,
    RUN_OUTCOME_LABELS,
    RUN_SOURCE_LABELS,
    RUN_STATE_LABELS,
    run_representation,
)
from .workspace_drf import authorize_workspace


@dataclass(frozen=True)
class ExecutionBearer:
    """服务令牌的权力独立于账号创建者的员工会话。"""

    token: ServiceTokenRow
    account: ServiceAccountRow


def execution_bearer(alias: str, tokens: QuerySet[ServiceTokenRow]) -> ExecutionBearer:
    token = tokens.filter(purpose="EXECUTION", has_revoked_at=False, expires_at__gt=now()).first()
    account = (
        ServiceAccountRow.objects.using(alias)
        .filter(business_id=token.service_account_id, disabled=False)
        .first()
        if token is not None
        else None
    )
    if token is None or account is None:
        raise Problem(401, "SERVICE_TOKEN_INVALID", "Current execution token required")
    return ExecutionBearer(token, account)


class _ExecutionAuthentication(BaseAuthentication):
    def authenticate(
        self, request: Request
    ) -> tuple[EmployeeRow, SessionRow] | tuple[ExecutionBearer, None]:
        state = native_state(request)
        header = request.headers.get("Authorization")
        if header is None or state.oauth_identity is not None:
            return EmployeeAuthentication().authenticate(request)
        if not header.startswith("Bearer ") or not 43 <= len(header[7:]) <= 128:
            raise Problem(401, "SERVICE_TOKEN_INVALID", "Execution Bearer token required")
        bearer = execution_bearer(
            state.alias,
            ServiceTokenRow.objects.using(state.alias).filter(token_hash=digest(header[7:])),
        )
        bind_native_machine(state, "SERVICE", bearer.account.business_id)
        return bearer, None


class ExecutionRunView(NativeAPIView):
    """在持有安装锁的事务内解析员工或服务账号的运行授权。"""

    authentication_classes = [_ExecutionAuthentication]
    execution_bearer = True
    lock_installation_on_read = True


def require_plan(
    alias: str, workspace: WorkspaceRow, bearer: ExecutionBearer, plan_id: str, operation: str
) -> ExecutionPlanRow:
    if (
        workspace.archived
        or bearer.account.workspace_id != workspace.business_id
        or plan_id not in (bearer.token.plan_scopes or [])
        or operation not in (bearer.token.operation_scopes or [])
    ):
        raise Problem(
            403, "EXECUTION_SCOPE_FORBIDDEN", "Current explicit plan and operation scope required"
        )
    plan = (
        ExecutionPlanRow.objects.using(alias)
        .filter(workspace_id=workspace.business_id, business_id=plan_id, archived=False)
        .first()
    )
    if plan is None:
        raise Problem(
            403, "EXECUTION_SCOPE_FORBIDDEN", "Current explicit plan and operation scope required"
        )
    return plan


def require_plan_runtime(
    request: Request,
    workspace: WorkspaceRow,
    plan: ExecutionPlanRow,
    bearer: ExecutionBearer,
    binding: RuntimeBindingRow | None,
) -> None:
    if binding is None:
        raise Problem(404, "RUNTIME_NOT_FOUND", "Runtime is not bound to this Workspace")
    require_current_runtime_owner(request, workspace, binding)
    runtime = binding.runtime
    owns_runtime = (
        runtime.has_owner_service_account_id
        and runtime.owner_service_account_id == bearer.account.business_id
    )
    if runtime.business_id not in plan.selection["runtimeIds"] or not (
        owns_runtime or binding.shared_with_workspace
    ):
        raise Problem(
            403,
            "PRIVATE_RUNTIME_FORBIDDEN",
            "Explicit service ownership or Workspace sharing required",
        )


def authorized_run(
    request: Request,
    workspace_id: str,
    run_id: str,
    *,
    operation: Literal["read", "cancel", "trigger"] = "read",
) -> tuple[WorkspaceRow, RunRow]:
    """验证所请求的运行操作及作用域，服务账号同时校验冻结选择中的设备资格。"""
    state = native_state(request)
    bearer = request.user
    runs = RunRow.objects.using(state.alias).filter(workspace_id=workspace_id, business_id=run_id)
    if not isinstance(bearer, ExecutionBearer):
        if operation == "cancel":
            authorize_workspace(request, workspace_id, Permission.EXECUTE, write=True)
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        run = runs.first()
        if run is None:
            raise Problem(404, "RUN_NOT_FOUND", "Run not found")
        return workspace, run

    run = runs.filter(has_plan_id=True).exclude(source="OFFLINE_IMPORT").first()
    if run is None:
        raise Problem(404, "RUN_NOT_FOUND", "Plan Run not found")
    workspace = WorkspaceRow.objects.using(state.alias).get(business_id=workspace_id)
    plan = require_plan(state.alias, workspace, bearer, run.plan_id, operation)
    snapshot = (
        ArtifactRow.objects.using(state.alias)
        .filter(workspace_id=workspace_id, sha256=run.snapshot_hash, has_content=True)
        .values_list("content", flat=True)
        .first()
    )
    if snapshot is None:
        raise Problem(409, "RUN_SNAPSHOT_MISSING", "Frozen plan selection is unavailable")
    runtime_ids: list[str] = json.loads(snapshot)["request"]["runtimeIds"]
    bindings = {
        row.runtime_id: row
        for row in RuntimeBindingRow.objects.using(state.alias)
        .select_related("runtime")
        .filter(workspace_id=workspace_id, runtime_id__in=runtime_ids)
    }
    for runtime_id in runtime_ids:
        require_plan_runtime(request, workspace, plan, bearer, bindings.get(runtime_id))
    bind_native_machine(state, "SERVICE", bearer.account.business_id, workspace_id=workspace_id)
    return workspace, run


def _label(field: str, labels: dict[str, str], default: str | None = None) -> Lower:
    return Lower(
        Case(
            *(When(**{field: value}, then=Value(label)) for value, label in labels.items()),
            default=Value(default),
            output_field=CharField(),
        )
    )


class _Runs(ExecutionRunView):
    def get(self, request: Request, workspace_id: str) -> Response:
        if isinstance(request.user, ExecutionBearer):
            raise Problem(403, "PLAN_REQUIRED", "Service token cannot enumerate Workspace Runs")
        workspace = authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        order = next(iter(enums(args, "order", RUN_ORDERS)), "ID_ASC")
        outcome = next(iter(enums(args, "outcome", OUTCOMES)), None)
        runs = RunRow.objects.using(native_state(request).alias).filter(
            workspace_id=workspace.business_id
        )
        if outcome is not None:
            runs = runs.filter(has_outcome=True, outcome_value=outcome)
        if page.q:
            runs = runs.alias(
                folded_id=Lower(Cast("business_id", CharField())),
                folded_source=Lower(Cast("source", CharField())),
                folded_state=Lower(Cast("state", CharField())),
                folded_outcome=Lower(Cast("outcome_value", CharField())),
                source_label=_label("source", RUN_SOURCE_LABELS),
                state_label=_label("state", RUN_STATE_LABELS),
                outcome_label=_label("outcome_value", RUN_OUTCOME_LABELS, PENDING_RUN_LABEL),
            ).filter(
                reduce(
                    or_,
                    (
                        Q(**{field + "__contains": page.q.lower()})
                        for field in (
                            "folded_id",
                            "folded_source",
                            "folded_state",
                            "folded_outcome",
                            "source_label",
                            "state_label",
                            "outcome_label",
                        )
                    ),
                )
            )
        ordering = ("-created_at", "-business_id") if order == "CREATED_DESC" else ("business_id",)
        total = runs.count()
        offset = (page.page - 1) * page.size
        rows = runs.order_by(*ordering)[offset : offset + page.size] if offset < total else ()
        return Response(
            page.result([run_representation(row.business_id, row) for row in rows], total)
        )


class _Run(ExecutionRunView):
    def get(self, request: Request, workspace_id: str, run_id: str) -> Response:
        _, run = authorized_run(request, workspace_id, run_id)
        return Response(run_representation(run.business_id, run))


def run_views() -> dict[tuple[str, str], Callable[..., Response]]:
    return {("runs", "GET"): _Runs.as_view(), ("run", "GET"): _Run.as_view()}
