"""登记执行计划及 Runtime 的员工只读工具，供操作者选择目标版本和设备时获取有权查看的摘要字段。"""

from __future__ import annotations

from typing import TYPE_CHECKING

from srv.core.clock import now
from srv.core.contracts import _schema
from srv.devices.services.runtime_directory_orm import (
    RUNTIME_STATUSES,
    runtime_directory_page,
    runtime_presence,
    workspace_runtime_rows,
)
from srv.execution.services.plan_queries_orm import get_workspace_plan, plan_page
from srv.mcp_api.operations import JsonObject, OrmReadOperation
from srv.mcp_api.queries import (
    IDENTIFIER,
    INTEGER,
    KEY,
    PAGE_FIELDS,
    orm_query_operation,
    page_args,
)

if TYPE_CHECKING:
    from srv.execution.models import ExecutionPlanRow
    from srv.workspaces.models import WorkspaceRow

_STRING = {"type": "string"}
_BOOLEAN = {"type": "boolean"}
_BROWSER_LIST = {"type": "array", "items": _schema()["$defs"]["Browser"]}
_RUNTIME_STATUS = {"type": "string", "enum": sorted(RUNTIME_STATUSES)}
_PLAN = {
    "planId": IDENTIFIER,
    "name": _STRING,
    "revision": INTEGER,
    "archived": _BOOLEAN,
    "suiteVersionId": IDENTIFIER,
    "environmentVersionId": IDENTIFIER,
    "roleKeys": {"type": "array", "items": KEY},
    "browsers": _BROWSER_LIST,
    "runtimeIds": {"type": "array", "items": IDENTIFIER},
    "overlapPolicy": {"type": "string", "enum": ["QUEUE", "SKIP", "REJECT"]},
    "maxCaseRetries": {"type": "integer", "minimum": 0},
}
_RUNTIME = {
    "id": IDENTIFIER,
    "name": _STRING,
    "location": _STRING,
    "status": _RUNTIME_STATUS,
    "browsers": _BROWSER_LIST,
    "allowCredentialDelivery": _BOOLEAN,
}


def _runtimes(
    alias: str, employee_id: str, workspace: WorkspaceRow, args: JsonObject
) -> JsonObject:
    """在已核验员工的当前设备范围内筛选和取页，仅公开工具需要的能力与可用的投递状态。"""
    page = page_args(args)
    excluded = [args["excludeStatus"]] if "excludeStatus" in args else []
    rows, _, visibility = workspace_runtime_rows(alias, employee_id, workspace)
    observed = now()
    selected, total = runtime_directory_page(rows, visibility, page, observed, excluded)
    return page.result(
        [
            {
                "id": row.runtime_id,
                "name": row.runtime.name,
                "location": row.runtime.location,
                "status": runtime_presence(row.runtime, observed),
                "browsers": row.runtime.capabilities.get("browsers", []),
                "allowCredentialDelivery": (
                    row.active
                    and row.allow_credential_delivery
                    and row.runtime.trust_status == "MANAGED"
                ),
            }
            for row in selected
        ],
        total,
    )


def _summary(plan: ExecutionPlanRow) -> JsonObject:
    """列出执行选择的固定字段并关联计划编号与修订，省略环境变量和未纳入工具契约的数据。"""
    return {
        "planId": plan.business_id,
        "name": plan.name,
        "revision": plan.revision,
        "archived": plan.archived,
        **{
            key: plan.selection[key]
            for key in _PLAN.keys() - {"planId", "name", "revision", "archived"}
        },
    }


def _plans(alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject) -> JsonObject:
    """复用工作区执行计划目录的稳定分页，在固定工具投影中呈现名称、版本选择与调度策略。"""
    page = page_args(args)
    rows, total = plan_page(
        alias, workspace.business_id, page, archived=args.get("archived"), name=args.get("name")
    )
    return page.result([_summary(plan) for plan in rows], total)


def _plan(alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject) -> JsonObject:
    """在当前授权空间内按编号读取一个计划，和列表使用同一白名单排除计划变量。"""
    return _summary(get_workspace_plan(alias, workspace.business_id, args["planId"]))


def execution_operations() -> list[OrmReadOperation]:
    """登记设备与执行计划的空间内查询，将设备派发摘要和不含变量值的计划字段提供给工具清单按需选择。"""
    return [
        orm_query_operation(
            "listRuntimes",
            _runtimes,
            paginated=True,
            inputs={**PAGE_FIELDS, "excludeStatus": _RUNTIME_STATUS},
            outputs=_RUNTIME,
        ),
        orm_query_operation(
            "listExecutionPlans",
            _plans,
            paginated=True,
            inputs={
                **PAGE_FIELDS,
                "archived": _BOOLEAN,
                "name": {**_STRING, "minLength": 1, "maxLength": 160},
            },
            outputs=_PLAN,
        ),
        orm_query_operation(
            "getExecutionPlan",
            _plan,
            inputs={"planId": IDENTIFIER},
            required=("planId",),
            outputs=_PLAN,
        ),
    ]
