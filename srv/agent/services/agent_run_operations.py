"""Trim authorized run reports into model-usable statistics and diagnostics.

Employee-reviewed run IDs are handed to the existing domain services.
"""

from collections import Counter
from typing import Any


from srv.core.contracts import _schema
from srv.core.problem import Problem

RUN_ACTIONS = frozenset({"CANCEL_RUN", "RERUN_RUN"})
_CASE_LIMIT = 8
_ATTEMPT_LIMIT = 2
_ERROR_LIMIT = 8


def _attempt_evidence(attempt: dict[str, Any], codes: set[str]) -> dict[str, Any]:
    """Select only references that locate an attempt and controlled results.

    Diagnostic text, source data, device identity, and lease information never enter model evidence.
    """
    result = {
        "attemptId": attempt["id"],
        "attemptNo": attempt["attemptNo"],
        "phase": attempt["phase"],
        "outcome": attempt["outcome"],
        "lastSequence": attempt["lastSequence"],
    }
    facts = attempt["facts"]
    code = facts.get("errorCode")
    if isinstance(code, str) and code in codes:
        result["errorCode"] = code
    enums = {
        "business": _schema()["$defs"]["Outcome"]["enum"],
        "cleanup": _schema()["$defs"]["CleanupStatus"]["enum"],
        "evidence": ("COMPLETE", "INCOMPLETE"),
        "retryReasonCode": ("RETRY_SAFETY_UNCONFIRMED",),
    }
    for key, values in enums.items():
        if facts.get(key) in values:
            result[key] = facts[key]
    return result


def project_run_report(report: dict[str, Any], *, diagnose: bool = False) -> dict[str, Any]:
    """Project the authorized report's cases, recent attempts, and gates.

    Diagnostics count the full report, prioritizing abnormal cases and noting the number omitted by
    sampling.
    """
    cases = report["cases"]
    run = report["run"]
    codes = set(_schema()["$defs"]["ProtectedExecutionErrorCode"]["enum"])
    result: dict[str, Any] = {
        "runId": run["id"],
        "state": run["state"],
        "outcome": run.get("outcome"),
        "source": run["source"],
        "triggerKind": run["triggerKind"],
        "statistics": {
            k: report["statistics"][k]
            for k in ("caseCount", "firstPassCount", "retryPassCount", "infrastructureErrorCount")
        },
        "gateAtExecution": report["gateAtExecution"],
        "gateNow": report["gateNow"],
        "omittedCases": max(0, len(cases) - _CASE_LIMIT),
    }
    if run.get("reasonCode") in (
        "COMPILED_PROVENANCE_REQUIRED",
        "NO_CASES_SELECTED",
        "OVERLAP_SKIPPED",
        "RUN_TIMEOUT",
        "USER_CANCELLED",
    ):
        result["reasonCode"] = run["reasonCode"]
    if diagnose:
        error_counts: Counter[str] = Counter()
        for case in cases:
            for attempt in case["attempts"]:
                code = attempt["facts"].get("errorCode")
                if isinstance(code, str) and code in codes:
                    error_counts[code] += 1
        result["diagnosis"] = {
            "outcomeCounts": dict(Counter(c["outcome"] for c in cases if c["outcome"])),
            "attemptErrorCounts": dict(
                sorted(error_counts.items(), key=lambda pair: (-pair[1], pair[0]))[:_ERROR_LIMIT]
            ),
            "omittedErrorCodeCount": max(0, len(error_counts) - _ERROR_LIMIT),
        }
        cases = sorted(
            cases,
            key=lambda case: case["outcome"] not in ("FAILED", "ERROR", "UNSTABLE", "INCOMPLETE"),
        )
    result["cases"] = [
        {
            "caseExecutionId": case["id"],
            "caseVersionId": case["caseVersionId"],
            "state": case["state"],
            "outcome": case["outcome"],
            "attemptCount": len(case["attempts"]),
            "attempts": [_attempt_evidence(a, codes) for a in case["attempts"][-_ATTEMPT_LIMIT:]],
        }
        for case in cases[:_CASE_LIMIT]
    ]
    return result


def format_run_report(projected: dict[str, Any], *, chinese: bool = False) -> str:
    """Generate conclusions, gate reasons, and case/attempt references from the bounded report.

    Unfinished states and sampling boundaries are preserved for employee verification.
    """
    stats = projected["statistics"]
    lines = [
        f"Run {projected['runId']} · {projected['state']} · {projected['outcome'] or '—'}",
        (
            f"用例 {stats['caseCount']} · 首次通过 {stats['firstPassCount']} · 重试通过 {stats['retryPassCount']}"
            f" · 基础设施错误 {stats['infrastructureErrorCount']}"
            if chinese
            else f"Cases {stats['caseCount']} · Passed first try {stats['firstPassCount']}"
            f" · Passed on retry {stats['retryPassCount']}"
            f" · Infrastructure errors {stats['infrastructureErrorCount']}"
        ),
    ]
    if projected.get("reasonCode"):
        lines.append(f"{'运行原因' if chinese else 'Run reason'} · {projected['reasonCode']}")
    for name, label in (
        ("gateAtExecution", "执行时门禁" if chinese else "Gate at execution"),
        ("gateNow", "当前门禁" if chinese else "Gate now"),
    ):
        gate = projected[name]
        decision = "PASSED" if gate["passed"] else "BLOCKED"
        lines.append(" · ".join((label, decision, *gate["reasons"])))
    counts = projected.get("diagnosis", {}).get("attemptErrorCounts", {})
    if counts:
        lines.append(
            " · ".join(
                [
                    "尝试错误次数" if chinese else "Attempt error counts",
                    *(f"{code} × {count}" for code, count in counts.items()),
                ]
            )
        )
    for case in projected["cases"]:
        lines.append(
            f"{'用例' if chinese else 'Case'} {case['caseExecutionId']} · {case['state']} · {case['outcome'] or '—'}"
        )
        for attempt in case["attempts"]:
            reference = f"{'尝试' if chinese else 'Attempt'} {attempt['attemptNo']} · {attempt['attemptId']}"
            details = [
                str(attempt[key]) for key in ("errorCode", "retryReasonCode") if key in attempt
            ]
            if "evidence" in attempt:
                details.append(f"{'证据' if chinese else 'Evidence'} {attempt['evidence']}")
            lines.append(
                " · ".join([reference, attempt["phase"], attempt["outcome"] or "—", *details])
            )
        if omitted := case["attemptCount"] - len(case["attempts"]):
            lines.append(
                f"另有 {omitted} 次较早尝试" if chinese else f"{omitted} earlier attempts omitted"
            )
    if omitted := projected["omittedCases"]:
        lines.append(f"另有 {omitted} 个用例" if chinese else f"{omitted} additional cases omitted")
    return "\n".join(lines)


def _not_repeatable() -> Problem:
    return Problem(
        409,
        "AGENT_RUN_NOT_REPEATABLE",
        "Choose a finished manual run of published cases or a suite",
    )
