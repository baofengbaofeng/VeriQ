"""登记执行计划及 Runtime 的员工只读工具，供操作者选择目标版本和设备时获取有权查看的摘要字段。"""

from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import WorkspaceScope
from ..contracts import _schema
from ..services.execution_plan import ExecutionPlanService
from ..services.mcp_operations import BusinessOperation, EmployeeCall, JsonObject
from ..services.mcp_queries import (
    RUNTIME_STATUSES,
    execution_plan_summary,
    list_execution_plans,
    list_runtimes,
)
from ..services.workspace import WorkspaceRepository
from .queries import (
    IDENTIFIER,
    INTEGER,
    KEY,
    PAGE_FIELDS,
    page_args,
    paginated_query_operation,
    query_operation,
)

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


async def _runtimes(session: AsyncSession, call: EmployeeCall, args: JsonObject) -> JsonObject:
    _, member = await WorkspaceRepository(session, WorkspaceScope(args["workspaceId"])).authorize(
        call.user
    )
    return await list_runtimes(
        session,
        call.user,
        member,
        page_args(args),
        excluded=[args["excludeStatus"]] if "excludeStatus" in args else [],
        summary=True,
    )


async def _plans(session: AsyncSession, _call: EmployeeCall, args: JsonObject) -> JsonObject:
    return await list_execution_plans(
        session,
        args["workspaceId"],
        page_args(args),
        archived=args.get("archived"),
        name=args.get("name"),
        summary=True,
    )


async def _plan(session: AsyncSession, call: EmployeeCall, args: JsonObject) -> JsonObject:
    plan = await ExecutionPlanService(session, call.user).get(args["workspaceId"], args["planId"])
    return execution_plan_summary(plan)


def execution_operations() -> list[BusinessOperation]:
    """登记设备与执行计划的空间内查询，将设备派发摘要和不含变量值的计划字段提供给工具清单按需选择。"""
    return [
        paginated_query_operation(
            "listRuntimes",
            _runtimes,
            inputs={**PAGE_FIELDS, "excludeStatus": _RUNTIME_STATUS},
            outputs=_RUNTIME,
        ),
        paginated_query_operation(
            "listExecutionPlans",
            _plans,
            inputs={
                **PAGE_FIELDS,
                "archived": _BOOLEAN,
                "name": {**_STRING, "minLength": 1, "maxLength": 160},
            },
            outputs=_PLAN,
        ),
        query_operation(
            "getExecutionPlan",
            _plan,
            inputs={"planId": IDENTIFIER},
            required=("planId",),
            outputs=_PLAN,
        ),
    ]
