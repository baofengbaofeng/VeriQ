"""Execution-plan and service-token contract tests cover both valid full scope.

Negative samples such as mixed purposes, and verify the real employee-authentication declarations for history queries
and AI. Tests verify only public boundaries and do not substitute source-text comparison for actual JSON Schema
validation.
"""

from uuid import uuid4
from xml.etree.ElementTree import fromstring

import pytest
from jsonschema import ValidationError
from srv.core.validation import validate_api, api_document


@pytest.mark.parametrize(
    "value,valid",
    [
        (
            {
                "purpose": "MAINTENANCE",
                "operations": [
                    "expired-leases/reap",
                    "fixture-cleanups/reconcile",
                    "capacity/reconcile",
                    "artifacts/expire",
                ],
            },
            True,
        ),
        (
            {"purpose": "MAINTENANCE", "operations": ["capacity/reconcile", "capacity/reconcile"]},
            False,
        ),
        ({"purpose": "MAINTENANCE", "operations": ["unknown"]}, False),
        ({"purpose": "MAINTENANCE", "operations": ["trigger"]}, False),
        ({"purpose": "RUNTIME_ENROLLMENT"}, True),
        ({"purpose": "RUNTIME_ENROLLMENT", "operations": ["read"]}, False),
        (
            {
                "purpose": "EXECUTION",
                "operations": ["trigger", "read", "cancel"],
                "planIds": [str(uuid4())],
            },
            True,
        ),
        ({"purpose": "EXECUTION", "operations": ["trigger"], "planIds": []}, False),
        (
            {"purpose": "EXECUTION", "operations": ["artifacts/expire"], "planIds": [str(uuid4())]},
            False,
        ),
    ],
)
def test_service_token_purpose_separates_operation_and_plan_scope(value, valid):
    """Maintenance allows all four registered operations but forbids duplicates and unknown items.

    An execution token must bind a non-empty plan list and cannot mix in maintenance permissions. An enrollment token
    keeps its existing short-lived independent purpose, and the contract rejecting extra operations closes invalid input
    earlier than the service layer.
    """
    if valid:
        validate_api("ServiceTokenIssue", value)
    else:
        with pytest.raises(ValidationError):
            validate_api("ServiceTokenIssue", value)


@pytest.mark.parametrize(
    "policy,valid", [("QUEUE", True), ("SKIP", True), ("REJECT", True), ("ALLOW", False)]
)
def test_plan_overlap_matches_binding_scheduler_semantics(policy, valid):
    """Plans allow only the serial, skip, and reject policies defined by the specification.

    ALLOW in the old placeholder contract must explicitly fail.
    Role, browser, device, and variable selections form an actually creatable plan, and policy
    validation is not confused by an invalid sample missing other required fields.
    """
    body = {
        "name": "Plan",
        "suiteVersionId": str(uuid4()),
        "environmentVersionId": str(uuid4()),
        "roleKeys": ["reader"],
        "browsers": ["chromium"],
        "runtimeIds": [str(uuid4())],
        "overlapPolicy": policy,
        "maxCaseRetries": 0,
        "variables": {},
    }
    if valid:
        validate_api("ExecutionPlanWrite", body)
    else:
        with pytest.raises(ValidationError):
            validate_api("ExecutionPlanWrite", body)


def test_history_queries_and_ai_authentication_match_implemented_routes():
    """Audit uses backend page numbers and search, while event history keeps a sequence breakpoint.

    AI accepts only employee cookies or OAuth, not service tokens.
    Checking the public document object keeps generated clients consistent with actual routes.
    """
    paths = api_document()["paths"]
    workspace = "/api/v1/workspaces/{workspaceId}"
    audit_query = {
        parameter["name"]
        for parameter in paths[workspace + "/audit"]["get"]["parameters"]
        if parameter["in"] == "query"
    }
    audit_filters = {"sort", "page", "size", "q", "actorId", "source", "outcome", "from", "to"}
    audit_filters.update({"actorIds", "sources", "outcomes", "period", "fromAt", "toAt"})
    assert audit_query == audit_filters
    history_query = {
        parameter["name"]
        for parameter in paths[workspace + "/attempts/{attemptId}/history"]["get"]["parameters"]
        if parameter["in"] == "query"
    }
    assert history_query == {"after"}
    generation_query = paths[workspace + "/ai/generations"]["get"]["parameters"]
    generation_usage_query = paths[workspace + "/ai/generations/usage"]["get"]["parameters"]
    generation_filters = {
        "period",
        "q",
        "status",
        "statuses",
        "purpose",
        "caller",
        "actorId",
        "fromAt",
        "toAt",
        "costMin",
        "costMax",
    }
    assert {p["name"] for p in generation_query if p["in"] == "query"} == generation_filters | {
        "sort",
        "page",
        "size",
    }
    assert {p["name"] for p in generation_usage_query if p["in"] == "query"} == generation_filters
    for path, operations in paths.items():
        if path.endswith("/audit") or ("/attempts/" in path and path.endswith("/history")):
            queries = {p["name"] for p in operations["get"]["parameters"] if p["in"] == "query"}
            if path == "/api/v1/admin/audit":
                assert queries == audit_filters | {"workspaceId"}
            else:
                assert queries == (audit_filters if path.endswith("/audit") else {"after"})
        if "/ai/" in path:
            for method, operation in operations.items():
                if isinstance(operation, dict) and "operationId" in operation:
                    browser = {"WebSession": []}
                    if method not in {"get", "head", "options"}:
                        browser["CsrfToken"] = []
                    assert operation["security"] == [
                        browser,
                        {"EmployeeOAuth": ["veriq:employee"]},
                    ]
    trigger = paths["/api/v1/workspaces/{workspaceId}/execution-plans/{planId}/trigger"]["post"]
    assert set(trigger["responses"]) >= {"200", "202", "409"}
    assert trigger["responses"]["202"]["content"]["application/json"]["schema"]["$ref"].endswith(
        "/TriggerReceiptEnvelope"
    )


@pytest.mark.parametrize(
    "outcome", ["FAILED", "ERROR", "UNSTABLE", "CANCELLED", "INCOMPLETE", "SKIPPED"]
)
def test_safe_junit_preserves_nonpassing_gate_for_all_terminal_outcomes(outcome):
    """Every non-passing terminal outcome must produce a standard JUnit-recognizable failure node.

    Even if the case itself looks successful or the whole run is skipped, it cannot yield zero failures.
    Extra raw business fields must not flow into XML, ensuring the safe projection outputs only allowed facts.
    """
    from srv.reports.services.ci_report import sanitized_junit

    report = {
        "run": {"id": str(uuid4()), "outcome": outcome},
        "gatePassed": False,
        "cases": [{"id": str(uuid4()), "outcome": "PASSED", "raw": "synthetic-secret"}],
        "raw": "synthetic-secret",
    }
    xml = sanitized_junit(report)
    root = fromstring(xml)
    assert root.attrib["failures"] == "1"
    assert root.find("testcase/failure").attrib["type"] == outcome
    assert b"synthetic-secret" not in xml


def test_plan_management_does_not_advertise_execution_bearer_authority():
    """An execution token is authorized only to trigger an existing plan, not to manage the selection itself.

    The public management contract must declare only employee authentication. Otherwise auto-generated clients would
    mislead callers into thinking an execution token can modify environments or devices, expanding the meaning of
    service authorization.
    """
    paths = api_document()["paths"]
    for path in [
        "/api/v1/workspaces/{workspaceId}/execution-plans",
        "/api/v1/workspaces/{workspaceId}/execution-plans/{planId}",
    ]:
        for operation in paths[path].values():
            assert all("ServiceToken" not in security for security in operation["security"])


# Formal OpenAPI validation should use the same enum as the shared completion manifest, rejecting nulls
# and unknown types before service validation while allowing historical requests to omit the stop
# scope entirely without automatically fabricating fields.
@pytest.mark.parametrize("scope", [None, "UNKNOWN", False, 7])
def test_reconcile_rejects_invalid_scope(scope):
    """The formal OpenAPI validator used by the service entry point must reject a null, unknown string.

    Or wrong type for the scope, so these invalid declarations receive the same contract rejection as Node before
    entering the stop service.
    """
    body = {
        "fencingToken": 1,
        "processStopped": False,
        "cleanupStatus": "PENDING",
        "stoppedAt": "2026-11-14T00:00:00Z",
        "processStopScope": scope,
    }
    with pytest.raises(ValidationError):
        validate_api("ReconcileRequest", body)


@pytest.mark.parametrize(
    "scope", [None, "FULL_DESCENDANT_TREE", "CONTROLLED_WORKER_BROWSER", "NO_PROCESS_SPAWNED"]
)
def test_reconcile_accepts_known_scope_and_legacy_omission(scope):
    """The three defined scopes must be passable to the service in the request body.

    Historical clients that omit the field entirely must remain reportable; compatibility cannot rely on default-filling
    the scope or automatically converting the request type.
    """
    body = {
        "fencingToken": 1,
        "processStopped": False,
        "cleanupStatus": "PENDING",
        "stoppedAt": "2026-11-14T00:00:00Z",
    }
    if scope is not None:
        body["processStopScope"] = scope
    validate_api("ReconcileRequest", body)


def test_preference_tables_match_the_request_contract():
    """Every persistent table has an explicit, nonempty sorting policy."""
    from srv.transport.sorting import PREFERENCE_FIELDS

    schema = api_document()["components"]["schemas"]["PreferencePatch"]
    tables = schema["properties"]["tableSort"]["properties"]["table"]["enum"]
    assert set(tables) == PREFERENCE_FIELDS.keys()
    assert all(PREFERENCE_FIELDS.values())
