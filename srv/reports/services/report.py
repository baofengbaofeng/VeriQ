"""The report service reads Run and Attempt event and artifact metadata under Workspace authorization.

The data serves reports and audits. Online projections use redact for recursive redaction; offline
events provide only structural fields, and offline_report keeps conservative formal gates. Downloading
raw bytes of restricted artifacts such as Trace additionally requires Workspace MANAGE_ENVIRONMENT
permission and an exact Attempt association.
"""

from __future__ import annotations

import base64
from typing import TYPE_CHECKING, Any
from urllib.parse import quote


from srv.core.clock import stamp
from srv.core.contracts import canonical_bytes, validate_schema
from srv.core.problem import Problem

if TYPE_CHECKING:
    from srv.execution.models import AttemptRow, CaseExecutionRow, RunRow
    from srv.reports.models import OfflineAttemptRow, OfflineImportRow

OFFLINE_GATE = {"passed": False, "reasons": ["OFFLINE_IMPORT", "RESULT_AUTHENTICITY_UNVERIFIED"]}


SENSITIVE = {
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "cleanuptoken",
    "x-veriq-lease-token",
    "x-veriq-fencing-token",
    "password",
    "token",
    "storagestate",
}


def protected_string_variants(secrets: set[str]) -> list[str]:
    """List secret representations recognized by both model and reports.

    Longer forms match first, avoiding replacement of only a shorter part of an overlapping encoding.
    """
    return sorted(
        {
            v
            for s in secrets
            for v in (s, quote(s, safe=""), base64.b64encode(s.encode()).decode())
            if v
        },
        key=len,
        reverse=True,
    )


def redact(value: Any, secrets: set[str], *, dynamic_keys: bool = True) -> Any:
    """Recursively redact secret strings and dynamic keys in a structure.

    This keeps report responses from leaking credential material. redact follows this file's boundary
    and returns a stable Problem on failure. redact handles report or evidence access: raw artifact
    and structured report permissions must be checked separately to prevent unauthorized Trace
    downloads.
    """
    protected = protected_string_variants(secrets)

    def visit(item: Any) -> Any:
        if isinstance(item, str):
            for secret in protected:
                item = item.replace(secret, "[REDACTED]")
            return item
        if isinstance(item, list):
            return [visit(v) for v in item]
        if isinstance(item, dict):
            # When any key of a dynamic JSON object hits a protected value, replace the whole object
            # with [REDACTED], avoiding merged members from per-key rewriting or collision with an
            # existing literal [REDACTED] key.
            if dynamic_keys and any(secret in k for k in item for secret in protected):
                return "[REDACTED]"
            if str(item.get("name", "")).lower() in SENSITIVE and "value" in item:
                item = {**item, "value": "[REDACTED]"}
            return {
                k: "[REDACTED]" if k.lower() in SENSITIVE else visit(v) for k, v in item.items()
            }
        return item

    return visit(value)


def combined_gate(run: RunRow, gates: list[dict[str, Any]]) -> dict[str, Any]:
    """Full reports and interactive report headers merge attempt gates by the same rule.

    Reasons for no execution record and a failed run are consistent in both places.
    """
    reasons = sorted({reason for item in gates for reason in item["reasons"]})
    if run.outcome != "PASSED":
        reasons.append("RUN_NOT_PASSED")
    if not gates:
        reasons.append("NO_EXECUTION")
    return {"passed": not reasons, "reasons": reasons}


def case_report_entry(
    case: CaseExecutionRow, case_id: str, attempts: list[dict[str, Any]]
) -> dict[str, Any]:
    """The same case fields and stable ordering by attempt number apply to every read entry point."""
    return {
        "id": case_id,
        "caseVersionId": case.case_version_id,
        "state": case.state,
        "outcome": case.outcome,
        "provenance": case.provenance,
        "attempts": sorted(attempts, key=lambda attempt: attempt["attemptNo"]),
    }


def online_attempt_report_entry(
    attempt: AttemptRow,
    attempt_id: str,
    at_execution: dict[str, Any],
    current: dict[str, Any],
    compensations: list[dict[str, Any]],
) -> dict[str, Any]:
    """Project only online facts permitted by the report and the two computed gates."""
    facts = {
        key: value
        for key, value in attempt.facts.items()
        if key
        in {
            "outcome",
            "business",
            "cleanup",
            "evidence",
            "errorCode",
            "retryReasonCode",
            "diagnostics",
            "processStopped",
            "processStopScope",
        }
    }
    return {
        "id": attempt_id,
        "attemptNo": attempt.attempt_no,
        "runtimeId": attempt.runtime_id,
        "phase": attempt.phase,
        "outcome": attempt.outcome,
        "facts": facts,
        "createdAt": stamp(attempt.created_at),
        "activatedAt": stamp(attempt.activated_at) if attempt.activated_at else None,
        "finishedAt": stamp(attempt.finished_at) if attempt.finished_at else None,
        "lastSequence": attempt.last_sequence,
        "provenance": attempt.execution_provenance,
        "gateAtExecution": at_execution,
        "gateNow": current,
        "compensations": compensations,
    }


def offline_attempt_report_entry(
    attempt: OfflineAttemptRow,
    attempt_id: str,
    imported: OfflineImportRow,
) -> dict[str, Any]:
    """Keep offline import facts and their source unchanged.

    Never promote an offline completion state to a formal gate.
    """
    return {
        "id": attempt_id,
        "attemptNo": attempt.attempt_no,
        "runtimeId": None,
        "phase": "FINISHED",
        "outcome": attempt.outcome,
        "facts": attempt.facts,
        "createdAt": stamp(imported.created_at),
        "activatedAt": None,
        "finishedAt": stamp(imported.created_at),
        "lastSequence": attempt.document["lastSequence"],
        "provenance": {
            "source": "OFFLINE_IMPORT",
            "declared": imported.declared,
            "verified": imported.verified,
        },
        "gateAtExecution": OFFLINE_GATE,
        "gateNow": OFFLINE_GATE,
        "compensations": [],
    }


def project_offline_history(
    rows: list[dict[str, Any]],
    attempt_id: str,
    after: int,
    limit: int = 100,
    byte_budget: int = 1024 * 1024,
) -> dict[str, Any]:
    """Offline events provide only stored bounded structures and original event positions."""
    offline_items: list[dict[str, Any]] = []
    total = 0
    for event in rows[:limit]:
        # The server cannot know credential values in the offline local database; after authorization
        # and retention checks, import history projects only allowlisted structural facts and marks
        # valuesAvailable=False explicitly, returning the server-saved offline Attempt ID.
        payload = {
            k: v
            for k, v in event["payload"].items()
            if k
            in {
                "status",
                "durationMs",
                "severity",
                "cleanupStatus",
                "outcome",
                "observerId",
                "code",
            }
        }
        item = {
            **event,
            "attemptId": attempt_id,
            "payload": payload,
            "valuesAvailable": False,
        }
        size = len(canonical_bytes(item))
        if offline_items and total + size > byte_budget:
            break
        offline_items.append(item)
        total += size
    return {
        "items": offline_items,
        "nextSequence": offline_items[-1]["sequence"] if offline_items else after,
        "hasMore": len(rows) > len(offline_items),
    }


def project_online_history(
    rows: list[dict[str, Any]],
    redaction: tuple[set[str], bool],
    after: int,
    limit: int = 100,
    byte_budget: int = 1024 * 1024,
) -> dict[str, Any]:
    """Ordinary queries and report streams share event redaction, byte limits, and resume positions."""
    secrets, available = redaction
    items: list[dict[str, Any]] = []
    total_bytes = 0
    for e in rows[:limit]:
        payload = e["payload"]
        if e["type"] in {"LOG", "ARTIFACT_CREATED", "VARIABLE_EXTRACTED"}:
            payload = {"withheld": True}
        elif not available:
            payload = {
                k: v
                for k, v in payload.items()
                if k in {"status", "durationMs", "severity", "cleanupStatus", "outcome"}
                or (k == "browserVersion" and e["type"] == "ATTEMPT_STARTED")
            }
        elif e["type"] == "ASSERTION_RESULT":
            payload = {
                **payload,
                "expected": redact(payload["expected"], secrets),
                "actual": {
                    **payload["actual"],
                    **(
                        {"value": redact(payload["actual"]["value"], secrets)}
                        if "value" in payload["actual"]
                        else {}
                    ),
                },
            }
        # Assertion expected and, when present, actual.value are JsonValues that may contain
        # response-selected dynamic keys, so they must be redacted first. The event envelope, payload,
        # and ActualValue outer keys are protocol-defined and kept when processing the outer layers.
        item = redact(
            {**e, "payload": payload, "valuesAvailable": available},
            secrets,
            dynamic_keys=False,
        )
        authentication = e["payload"].get("authentication")
        if (
            e["type"] == "ATTEMPT_FINISHED"
            and authentication
            and not validate_schema("BrowserSsoResultV1", authentication)
        ):
            # Authentication phase, result, error code, and duration are bounded protocol values; they
            # do not depend on credential readability and are unaffected by a credential's value
            # coincidentally matching an enum value.
            item["payload"]["authentication"] = authentication
        size = len(canonical_bytes(item))
        if items and total_bytes + size > byte_budget:
            break
        items.append(item)
        total_bytes += size
    return {
        "items": items,
        "nextSequence": items[-1]["sequence"] if items else after,
        "hasMore": len(rows) > len(items),
    }


def display_environment(
    snapshot: dict[str, Any], secrets: set[str], available: bool
) -> dict[str, Any]:
    """Project from the dispatch snapshot only the environment fields needed for display and safe to disclose."""
    environment = {k: snapshot[k] for k in ["browser", "environmentVersionId"] if k in snapshot}
    environment.update(
        {
            k: v
            for k, v in snapshot.get("environment", {}).items()
            if k in {"baseURL", "apiBaseURL", "locale", "timezone"}
        }
    )
    result: dict[str, Any] = {
        "display": None,
        "metadataStatus": "ABSENT",
        "environment": redact(environment, secrets, dynamic_keys=False) if available else {},
    }
    return result


def display_case(display: dict[str, Any], case_version_id: str) -> dict[str, Any] | None:
    """Validate the unique case ID and select display data matching the current frozen version."""
    if validate_schema("ReportDisplayV1", display) or len(
        {c["caseVersionId"] for c in display["cases"]}
    ) != len(display["cases"]):
        raise Problem(409, "INVALID_REPORT_DISPLAY", "Report display metadata is invalid")
    selected = next((c for c in display["cases"] if c["caseVersionId"] == case_version_id), None)
    return selected


def display_labels(
    result: dict[str, Any], selected: dict[str, Any], expected: dict[str, Any], secrets: set[str]
) -> dict[str, Any]:
    """Require display labels to match the compiled plan exactly before redaction.

    Identity, order, tree, and observers must all match.
    """
    plan = next(
        (c for c in expected["cases"] if c["caseVersionId"] == selected["caseVersionId"]), None
    )
    steps = selected["steps"]
    if not plan or len({s["id"] for s in steps}) != len(steps) or len(steps) != len(plan["steps"]):
        raise Problem(409, "INVALID_REPORT_DISPLAY", "Report steps differ from expected plan")
    for actual, planned in zip(steps, plan["steps"], strict=True):
        if (
            any(actual.get(k) != planned.get(k) for k in ["id", "order", "parentId", "phase"])
            or len({a["id"] for a in actual["assertions"]}) != len(actual["assertions"])
            or {a["id"] for a in actual["assertions"]} != {a["id"] for a in planned["assertions"]}
            or [o["id"] for o in actual["observers"]] != planned["observers"]
        ):
            raise Problem(
                409, "INVALID_REPORT_DISPLAY", "Report labels do not match expected execution"
            )
    projected = redact(selected, secrets, dynamic_keys=False)
    if validate_schema("ReportDisplayV1", {"schemaVersion": "1.0", "cases": [projected]}):
        return {**result, "metadataStatus": "REDACTED"}
    return {**result, "display": projected, "metadataStatus": "AVAILABLE"}
