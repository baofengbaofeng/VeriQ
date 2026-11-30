"""提供 Run 列表、报告摘要和失败诊断，保留可回查的报告链接，尝试摘要仅展示最近三次记录。"""

from urllib.parse import urlencode

from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.authorization import WorkspaceScope
from ..contracts import MAX_SAFE_INTEGER, _schema
from ..services.mcp_operations import BusinessOperation, EmployeeCall, JsonObject
from ..services.report import ReportService
from ..services.runs import RUN_ORDERS, RunService, list_runs, run_dto
from ..settings import Settings
from .queries import (
    IDENTIFIER,
    KEY,
    PAGE_FIELDS,
    object_schema,
    page_args,
    paginated_query_operation,
    query_operation,
)

_DEFS = _schema()["$defs"]
_STRING = {"type": "string"}
_COUNT = {"type": "integer", "minimum": 0}
_SEQUENCE = {**_COUNT, "maximum": MAX_SAFE_INTEGER}
_OUTCOME = _DEFS["Outcome"]
_RUN = {
    "runId": IDENTIFIER,
    "source": _DEFS["RunSource"],
    "triggerKind": _STRING,
    "state": _STRING,
    "outcome": _OUTCOME,
    "reportUrl": _STRING,
    "createdAt": _DEFS["Timestamp"],
    "reasonCode": _STRING,
}
_GATE = object_schema(
    {"passed": {"type": "boolean"}, "reasons": {"type": "array", "items": _STRING}},
    ("passed", "reasons"),
)
_STATISTICS = ("caseCount", "firstPassCount", "retryPassCount", "infrastructureErrorCount")
_ATTEMPT = object_schema(
    {
        "id": IDENTIFIER,
        "state": _STRING,
        "outcome": {"anyOf": [_DEFS["AttemptOutcome"], {"type": "null"}]},
        "errorCode": _STRING,
    },
    ("id", "state", "outcome"),
)
_CASE = {
    "caseExecutionId": IDENTIFIER,
    "caseVersionId": IDENTIFIER,
    "state": _STRING,
    "outcome": {"anyOf": [_OUTCOME, {"type": "null"}]},
    "attempts": {"type": "array", "items": _ATTEMPT, "maxItems": 3},
    "attemptsTruncated": {"type": "boolean"},
}
_FAILURE_EVENT = object_schema(
    {
        "sequence": {**_SEQUENCE, "minimum": 1},
        "type": {"enum": ["STEP_FINISHED", "ASSERTION_RESULT"]},
        "status": {"enum": ["FAILED", "ERROR"]},
        "severity": {"enum": ["BLOCK", "CONTINUE_FAIL", "WARN"]},
        "stepId": KEY,
        "assertionId": KEY,
        "stepAction": _STRING,
        "assertionType": _STRING,
        "assertionOperator": _STRING,
    },
    ("sequence", "type", "status"),
)
_ERROR_CODES = frozenset(_DEFS["ProtectedExecutionErrorCode"]["enum"])


def _case_view(case: JsonObject) -> JsonObject:
    history = case["attempts"]
    attempts = []
    for row in history[-3:]:
        view = {"id": row["id"], "state": row["phase"], "outcome": row["outcome"]}
        code = row["facts"].get("errorCode")
        if isinstance(code, str) and code in _ERROR_CODES:
            view["errorCode"] = code
        attempts.append(view)
    return {
        "caseExecutionId": case["id"],
        "caseVersionId": case["caseVersionId"],
        "state": case["state"],
        "outcome": case["outcome"],
        "attempts": attempts,
        "attemptsTruncated": len(history) > len(attempts),
    }


def report_operations(settings: Settings) -> list[BusinessOperation]:
    """登记运行和报告的安全查询投影，保留精确的工作区与运行引用，并将完整报告交给具备授权的网页入口查看。"""

    def report_url(workspace_id: str, run_id: str) -> str:
        query = urlencode({"workspaceId": workspace_id, "runId": run_id})
        return f"{settings.public_url}/reports?{query}"

    def run_summary(dto: JsonObject) -> JsonObject:
        run_id = dto["id"]
        return {
            "runId": run_id,
            "reportUrl": report_url(dto["workspaceId"], run_id),
            **{key: dto[key] for key in _RUN if key in dto},
        }

    async def runs(session: AsyncSession, _call: EmployeeCall, args: JsonObject) -> JsonObject:
        result = await list_runs(
            session,
            args["workspaceId"],
            page_args(args),
            order=args.get("order", "CREATED_DESC"),
            outcome=args.get("outcome"),
        )
        return {**result, "items": [run_summary(row) for row in result["items"]]}

    async def run_detail(session: AsyncSession, call: EmployeeCall, args: JsonObject) -> JsonObject:
        row = await RunService(session, call.user).get(args["workspaceId"], args["runId"])
        return run_summary(run_dto(row))

    async def header(session: AsyncSession, call: EmployeeCall, args: JsonObject) -> JsonObject:
        result = await ReportService(session, call.user, settings).header(
            WorkspaceScope(args["workspaceId"]), args["runId"]
        )
        summary = run_summary(result["run"])
        return {**result, "run": summary, "reportUrl": summary["reportUrl"]}

    async def cases(session: AsyncSession, call: EmployeeCall, args: JsonObject) -> JsonObject:
        result = await ReportService(session, call.user, settings).case_page(
            WorkspaceScope(args["workspaceId"]),
            args["runId"],
            page_args(args),
            outcome=args.get("outcome"),
        )
        return {**result, "items": [_case_view(case) for case in result["items"]]}

    async def attempt(session: AsyncSession, call: EmployeeCall, args: JsonObject) -> JsonObject:
        result = await ReportService(session, call.user, settings).attempt_failure_page(
            WorkspaceScope(args["workspaceId"]),
            args["runId"],
            args["attemptId"],
            args.get("after", 0),
        )
        return {**result, "reportUrl": report_url(args["workspaceId"], args["runId"])}

    run = {"runId": IDENTIFIER}
    return [
        paginated_query_operation(
            "listRuns",
            runs,
            inputs={
                **PAGE_FIELDS,
                "order": {"type": "string", "enum": sorted(RUN_ORDERS), "default": "CREATED_DESC"},
                "outcome": _OUTCOME,
            },
            outputs=_RUN,
        ),
        query_operation("getRun", run_detail, inputs=run, required=("runId",), outputs=_RUN),
        query_operation(
            "getRunReportHeader",
            header,
            inputs=run,
            required=("runId",),
            outputs={
                "run": object_schema(_RUN),
                "statistics": object_schema(dict.fromkeys(_STATISTICS, _COUNT), _STATISTICS),
                "finishedCaseCount": _COUNT,
                "gateAtExecution": _GATE,
                "gateNow": _GATE,
                "reportUrl": _STRING,
            },
        ),
        paginated_query_operation(
            "listRunReportCases",
            cases,
            inputs={**run, **PAGE_FIELDS, "outcome": _OUTCOME},
            required=("runId",),
            outputs=_CASE,
        ),
        query_operation(
            "getAttemptHistory",
            attempt,
            inputs={**run, "attemptId": IDENTIFIER, "after": {**_SEQUENCE, "default": 0}},
            required=("runId", "attemptId"),
            outputs={
                "attemptId": IDENTIFIER,
                "metadataStatus": {"enum": ["AVAILABLE", "ABSENT", "REDACTED"]},
                "failureEvents": {"type": "array", "items": _FAILURE_EVENT, "maxItems": 20},
                "nextSequence": _SEQUENCE,
                "hasMore": {"type": "boolean"},
                "reportUrl": _STRING,
            },
        ),
    ]
