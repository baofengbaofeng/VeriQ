"""Provide Run lists, report summaries, and failure diagnostics.

Reviewable report links are retained; attempt summaries show only the three most recent records.
"""

from __future__ import annotations

from typing import TYPE_CHECKING
from urllib.parse import urlencode

from srv.core.contracts import MAX_SAFE_INTEGER, _schema
from srv.mcp_api.operations import JsonObject, OrmReadOperation
from srv.execution.services.run_queries_orm import (
    RunFilters,
    get_workspace_run,
    list_workspace_runs,
)
from srv.execution.services.runs import RUN_ORDERS, run_representation
from srv.reports.services.run_diagnostics import (
    DIAGNOSTIC_ITEM_KINDS,
    DIAGNOSTIC_KINDS,
    diagnostics_page,
)
from srv.config.settings import Settings
from srv.mcp_api.queries import (
    IDENTIFIER,
    KEY,
    PAGE_FIELDS,
    object_schema,
    page_args,
    orm_query_operation,
)
from srv.reports.services.attempt_evidence_orm import (
    attempt_display,
    attempt_history,
    failure_event_page,
)
from srv.reports.services.run_report_orm import RunReport

if TYPE_CHECKING:
    from srv.workspaces.models import WorkspaceRow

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


def report_operations(settings: Settings) -> list[OrmReadOperation]:
    """Register safe query projections for runs and reports.

    Exact workspace and run references are retained, while full reports go to authorized Web entry
    points.
    """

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

    def runs(
        alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject
    ) -> JsonObject:
        result = list_workspace_runs(
            alias,
            workspace.business_id,
            page_args(args),
            RunFilters(
                order=args.get("order", "CREATED_DESC"),
                outcome=args.get("outcome"),
            ),
        )
        return {**result, "items": [run_summary(row) for row in result["items"]]}

    def run_detail(
        alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject
    ) -> JsonObject:
        row = get_workspace_run(alias, workspace.business_id, args["runId"])
        return run_summary(run_representation(row.business_id, row))

    def current_report(alias: str, workspace: WorkspaceRow, args: JsonObject) -> RunReport:

        return RunReport(
            alias, workspace, get_workspace_run(alias, workspace.business_id, args["runId"])
        )

    def header(
        alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject
    ) -> JsonObject:
        result = current_report(alias, workspace, args).header()
        summary = run_summary(result["run"])
        return {**result, "run": summary, "reportUrl": summary["reportUrl"]}

    def cases(
        alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject
    ) -> JsonObject:
        result = current_report(alias, workspace, args).case_page(
            page_args(args), args.get("outcome")
        )
        return {**result, "items": [_case_view(case) for case in result["items"]]}

    def diagnostics(
        alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject
    ) -> JsonObject:
        report = current_report(alias, workspace, args)
        return diagnostics_page(report, args.get("kind", "FAILURE"), page_args(args))

    def attempt(
        alias: str, _employee_id: str, workspace: WorkspaceRow, args: JsonObject
    ) -> JsonObject:

        report = current_report(alias, workspace, args)
        attempt_id = args["attemptId"]
        metadata = attempt_display(
            alias, settings, workspace, report.run, attempt_id, check_report=report.check_bounds
        )
        history = attempt_history(
            alias,
            settings,
            workspace,
            attempt_id,
            args.get("after", 0),
            limit=20,
            offline_source=report.run.source == "OFFLINE_IMPORT",
        )
        return {
            **failure_event_page(attempt_id, metadata, history),
            "reportUrl": report_url(workspace.business_id, report.run.business_id),
        }

    run = {"runId": IDENTIFIER}
    return [
        orm_query_operation(
            "listRuns",
            runs,
            paginated=True,
            inputs={
                **PAGE_FIELDS,
                "order": {"type": "string", "enum": sorted(RUN_ORDERS), "default": "CREATED_DESC"},
                "outcome": _OUTCOME,
            },
            outputs=_RUN,
        ),
        orm_query_operation("getRun", run_detail, inputs=run, required=("runId",), outputs=_RUN),
        orm_query_operation(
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
        orm_query_operation(
            "listRunReportCases",
            cases,
            paginated=True,
            inputs={**run, **PAGE_FIELDS, "outcome": _OUTCOME},
            required=("runId",),
            outputs=_CASE,
        ),
        orm_query_operation(
            "listRunDiagnostics",
            diagnostics,
            paginated=True,
            inputs={
                **run,
                **PAGE_FIELDS,
                "kind": {"enum": sorted(DIAGNOSTIC_KINDS), "default": "FAILURE"},
            },
            required=("runId",),
            outputs={
                "kind": {"enum": sorted(DIAGNOSTIC_ITEM_KINDS)},
                "code": {"type": "string", "maxLength": 100},
                "occurrences": {**_COUNT, "minimum": 1},
                "caseExecutionId": IDENTIFIER,
                "firstOutcome": {"enum": ["FAILED", "ERROR"]},
                "attemptCount": {**_COUNT, "minimum": 2},
            },
        ),
        orm_query_operation(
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
