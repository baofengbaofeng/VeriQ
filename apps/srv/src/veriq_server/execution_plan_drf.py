"""在现行 MySQL 上执行计划的查询、配置校验、修订更新与逻辑归档。"""

from collections.abc import Callable
from typing import Any
from uuid import uuid4

from django.db.models import BinaryField, Case, CharField, F, Func, Q, QuerySet, Value, When
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast, Lower
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.response import Response

from .auth.authorization import Permission
from .auth.role_policy import RolePolicy
from .control_orm import (
    EmployeeRow,
    ExecutionPlanRow,
    MemberRow,
    ResourceRow,
    ResourceVersionRow,
    RuntimeBindingRow,
    RuntimeGrantRow,
    RuntimeRow,
    ServiceAccountRow,
    WorkspaceRow,
)
from .native_control import DjangoQueryArguments, NativeAPIView, native_employee, native_state
from .pagination import Page, boolean_filter, text_filter
from .service import Problem, now
from .workspace_drf import authorize_workspace, record_workspace_audit

_MAX_REVISION = 2147483646


class PlanWrite(serializers.Serializer[Any]):
    name = serializers.CharField(trim_whitespace=False)
    suiteVersionId = serializers.CharField(trim_whitespace=False)
    environmentVersionId = serializers.CharField(trim_whitespace=False)
    browsers = serializers.ListField()
    runtimeIds = serializers.ListField()
    overlapPolicy = serializers.ChoiceField(choices=("QUEUE", "SKIP", "REJECT"))
    maxCaseRetries = serializers.IntegerField()
    roleKeys = serializers.ListField()
    variables = serializers.DictField()
    revision = serializers.IntegerField(required=False)


class PlanArchive(serializers.Serializer[Any]):
    revision = serializers.IntegerField()


def _representation(plan: ExecutionPlanRow) -> dict[str, Any]:
    return {
        "id": plan.business_id,
        "workspaceId": plan.workspace_id,
        "name": plan.name,
        "revision": plan.revision,
        "archived": plan.archived,
        **plan.selection,
    }


def _plans(request: Request, workspace_id: str) -> QuerySet[ExecutionPlanRow]:
    return ExecutionPlanRow.objects.using(native_state(request).alias).filter(
        workspace_id=workspace_id
    )


def _current_plan(request: Request, workspace_id: str, plan_id: str) -> ExecutionPlanRow:
    authorize_workspace(request, workspace_id, Permission.VIEW)
    plan = _plans(request, workspace_id).filter(business_id=plan_id).first()
    if plan is None:
        raise Problem(404, "PLAN_NOT_FOUND", "Execution plan not found")
    return plan


def _check_resource_versions(alias: str, workspace_id: str, data: dict[str, Any]) -> None:
    versions = ResourceVersionRow.objects.using(alias).filter(workspace_id=workspace_id)
    resources = ResourceRow.objects.using(alias).filter(workspace_id=workspace_id)
    for field, kind in (("suiteVersionId", "SUITE"), ("environmentVersionId", "ENVIRONMENT")):
        version = versions.filter(business_id=data[field]).first()
        if version is None:
            raise Problem(404, "VERSION_NOT_FOUND", "Version not found")
        resource = resources.filter(business_id=version.resource_id).first()
        if resource is None:
            raise Problem(404, "RESOURCE_NOT_FOUND", "Resource not found")
        if resource.status == "ARCHIVED":
            raise Problem(409, "RESOURCE_ARCHIVED", "Plan requires an active published resource")
        if version.kind != kind:
            raise Problem(
                422, "INVALID_SELECTION", "Published resource kind differs from plan selection"
            )
        if kind == "ENVIRONMENT" and not set(data["roleKeys"]) <= {
            role["roleKey"] for role in version.document_json["document"]["roles"]
        }:
            raise Problem(422, "ROLE_UNAVAILABLE", "Selected role is absent from Environment")


def check_runtime_dispatch(
    request: Request, workspace: WorkspaceRow, runtime_ids: list[str]
) -> list[RuntimeRow]:
    """在既有事务中确认员工可使用所选设备，并保留请求顺序。"""
    alias = native_state(request).alias
    workspace_id = workspace.business_id
    authorize_workspace(request, workspace_id, Permission.EXECUTE, write=True)
    authorize_workspace(request, workspace_id, Permission.VIEW)
    actor_id = native_employee(request).business_id
    policy = RolePolicy.load(workspace.role_policy)
    actor_manages_workspace = Permission.MANAGE_WORKSPACE in policy.grants(workspace.member_role)
    members = MemberRow.objects.using(alias).filter(
        workspace_id=workspace_id, status="ACTIVE", user__disabled=False
    )
    runtimes = RuntimeRow.objects.using(alias)
    bindings = RuntimeBindingRow.objects.using(alias).filter(workspace_id=workspace_id)
    accounts = ServiceAccountRow.objects.using(alias).filter(workspace_id=workspace_id)
    grants = RuntimeGrantRow.objects.using(alias).filter(
        workspace_id=workspace_id, user_id=actor_id
    )
    selected = []
    for runtime_id in runtime_ids:
        runtime = runtimes.filter(business_id=runtime_id).first()
        binding = bindings.filter(runtime_id=runtime_id).first()
        if runtime is None or binding is None:
            raise Problem(404, "RUNTIME_NOT_FOUND", "Runtime is not bound to this Workspace")
        account = (
            accounts.filter(business_id=runtime.owner_service_account_id).first()
            if runtime.has_owner_service_account_id
            else None
        )
        if not (
            (runtime.has_owner_user_id and runtime.owner_user_id == actor_id)
            or (account is not None and actor_manages_workspace)
            or binding.shared_with_workspace
            or grants.filter(runtime_id=runtime_id).exists()
        ):
            raise Problem(403, "PRIVATE_RUNTIME_FORBIDDEN", "Runtime owner consent required")
        if runtime.trust_status == "REVOKED" or not binding.active:
            raise Problem(401, "DEVICE_REVOKED", "Runtime authorization is revoked")
        if runtime.has_owner_service_account_id:
            if account is None or account.disabled:
                raise Problem(401, "DEVICE_REVOKED", "Service account authorization is inactive")
        else:
            if (
                not runtime.has_owner_user_id
                or not EmployeeRow.objects.using(alias)
                .filter(business_id=runtime.owner_user_id, disabled=False)
                .exists()
            ):
                raise Problem(401, "DEVICE_REVOKED", "Runtime owner or Workspace is inactive")
            owner = members.filter(user_id=runtime.owner_user_id).first()
            if owner is None or Permission.EXECUTE not in policy.grants(owner.role):
                raise Problem(401, "DEVICE_REVOKED", "Runtime owner authorization is inactive")
        selected.append(runtime)
    return selected


class PlanCollection(NativeAPIView):
    """授权后的计划列表在 MySQL 上匹配名称、修订和中英文状态。"""

    def get(self, request: Request, workspace_id: str) -> Response:
        authorize_workspace(request, workspace_id, Permission.VIEW)
        args = DjangoQueryArguments(request.query_params)
        page = Page.read(args)
        plans = _plans(request, workspace_id)
        if (archived := boolean_filter(args, "archived")) is not None:
            plans = plans.filter(archived=archived)
        if (name := text_filter(args, "name")) is not None:
            plans = plans.filter(name=name)
        if page.q:
            term = page.q.lower()
            policy = Cast(KeyTextTransform("overlapPolicy", "selection"), CharField())
            labels = Case(
                When(policy_text="QUEUE", then=Value("排队")),
                When(policy_text="SKIP", then=Value("跳过")),
                When(policy_text="REJECT", then=Value("拒绝")),
                output_field=CharField(),
            )
            state = Case(
                When(archived=True, then=Value("归档 Archived")),
                default=Value("启用 Active"),
                output_field=CharField(),
            )
            plans = (
                plans.alias(policy_text=policy)
                .alias(
                    folded_name=Lower("name"),
                    folded_revision=Cast("revision", CharField()),
                    folded_policy=Lower(policy),
                    policy_label=labels,
                    folded_state=Lower(state),
                )
                .filter(
                    Q(folded_name__contains=term)
                    | Q(folded_revision__contains=term)
                    | Q(folded_policy__contains=term)
                    | Q(policy_label__contains=term)
                    | Q(folded_state__contains=term)
                )
            )
        count = plans.count()
        offset = (page.page - 1) * page.size
        rows = plans.order_by("business_id")[offset : offset + page.size] if offset < count else []
        return Response(page.result([_representation(plan) for plan in rows], count))

    def post(self, request: Request, workspace_id: str) -> Response:
        return _save_plan(
            request, self.body(request, "ExecutionPlanWrite", PlanWrite), workspace_id
        )


class ResolvePlan(NativeAPIView):
    def post(self, request: Request, workspace_id: str) -> Response:
        return _save_plan(
            request, self.body(request, "ExecutionPlanWrite", PlanWrite), workspace_id, resolve=True
        )


class PlanDetail(NativeAPIView):
    def get(self, request: Request, workspace_id: str, plan_id: str) -> Response:
        return Response(_representation(_current_plan(request, workspace_id, plan_id)))

    def put(self, request: Request, workspace_id: str, plan_id: str) -> Response:
        return _save_plan(
            request, self.body(request, "ExecutionPlanWrite", PlanWrite), workspace_id, plan_id
        )

    def delete(self, request: Request, workspace_id: str, plan_id: str) -> Response:
        data = self.body(request, "ExecutionPlanArchive", PlanArchive)
        workspace = authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
        plan = _current_plan(request, workspace_id, plan_id)
        if data["revision"] != plan.revision or plan.revision >= _MAX_REVISION:
            raise Problem(409, "PLAN_REVISION_CONFLICT", "Current plan revision required")
        plan.archived = True
        plan.revision += 1
        plan.updated_by = native_state(request).actor
        plan.save(update_fields=["archived", "revision", "updated_by"])
        record_workspace_audit(request, workspace, "execution_plan.archived", plan_id)
        return Response({})


def _save_plan(
    request: Request,
    data: dict[str, Any],
    workspace_id: str,
    plan_id: str | None = None,
    *,
    resolve: bool = False,
) -> Response:
    workspace = authorize_workspace(request, workspace_id, Permission.EDIT, write=True)
    current = _current_plan(request, workspace_id, plan_id) if plan_id is not None else None
    if current is not None and (
        current.archived
        or data.get("revision") != current.revision
        or current.revision >= _MAX_REVISION
    ):
        raise Problem(409, "PLAN_REVISION_CONFLICT", "Current active plan revision required")
    if current is None and "revision" in data:
        raise Problem(400, "INVALID_REVISION", "New plan must not specify revision")
    state = native_state(request)
    _check_resource_versions(state.alias, workspace_id, data)
    check_runtime_dispatch(request, workspace, data["runtimeIds"])
    selection = {key: value for key, value in data.items() if key not in {"name", "revision"}}
    plans = _plans(request, workspace_id)
    if resolve:
        name_binary = Func(F("name"), template="BINARY %(expressions)s", output_field=BinaryField())
        exact = (
            plans.alias(exact_name=name_binary)
            .filter(archived=False, exact_name=data["name"].encode(), selection=selection)
            .order_by("business_id")
            .first()
        )
        if exact is not None:
            return Response(_representation(exact))
    if current is None:
        current = plans.create(
            business_id=str(uuid4()),
            workspace_id=workspace_id,
            name=data["name"],
            selection=selection,
            revision=1,
            next_sequence=0,
            archived=False,
            initiator_user_id=native_employee(request).business_id,
            created_at=now(),
            created_by=state.actor,
            updated_by=state.actor,
        )
    else:
        current.name = data["name"]
        current.selection = selection
        current.revision += 1
        current.updated_by = state.actor
        current.save(update_fields=["name", "selection", "revision", "updated_by"])
    action = "execution_plan.updated" if plan_id else "execution_plan.created"
    record_workspace_audit(request, workspace, action, current.business_id)
    return Response(_representation(current), status=200 if resolve or plan_id else 201)


def execution_plan_views() -> dict[tuple[str, str], Callable[..., Response]]:
    collection, detail = PlanCollection.as_view(), PlanDetail.as_view()
    return {
        ("execution-plans", "GET"): collection,
        ("execution-plans", "POST"): collection,
        ("resolve-plan", "POST"): ResolvePlan.as_view(),
        ("execution-plan", "GET"): detail,
        ("execution-plan", "PUT"): detail,
        ("execution-plan", "DELETE"): detail,
    }
