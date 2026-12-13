"""Verify that the tool manifest can only narrow the parameters and output scope of registered operations.

The catalog cannot override the access and mutation policy declared by the business operation.
"""

from importlib import import_module

import pytest

from srv.mcp_api.assets import asset_operations
from srv.mcp_api.catalog import load_catalog, manifest_entries
from srv.config.settings import Settings


def build_catalog(effect="query", *, eligible=True, manifest_overrides=None, duplicate=False):
    """Build an independent catalog with an existing OpenAPI operation name.

    Retain a field that must not be exposed for output-projection verification.
    """
    catalog = import_module("srv.mcp_api.catalog")
    domain = import_module("srv.mcp_api.operations")
    common = dict(
        operation_id="getWorkspace",
        input_schema={
            "type": "object",
            "properties": {"workspaceId": {"type": "string"}},
            "required": ["workspaceId"],
            "additionalProperties": False,
        },
        output_schema={
            "type": "object",
            "properties": {"id": {"type": "string"}, "internal": {"type": "string"}},
            "required": ["id", "internal"],
            "additionalProperties": False,
        },
        allowed_output_fields={"id"},
        mcp_eligible=eligible,
    )
    operation = (
        domain.OrmReadOperation(**common, read=lambda *_: {})
        if effect == "query"
        else domain.OrmQueueOperation(**common, enqueue=lambda *_: ({}, None))
    )
    manifest = {
        "name": "read_workspace",
        "description": "Read the chosen workspace",
        "operationId": "getWorkspace",
        "mode": "query",
        "contractVersion": 1,
        "inputs": ["workspaceId"],
        "outputFields": ["id"],
        **(manifest_overrides or {}),
    }
    return catalog.load_catalog([manifest, manifest] if duplicate else [manifest], [operation])


def test_manifest_projects_only_allowed_fields():
    """Call the business operation projected through the tool manifest.

    Verify that the internal field is unreadable in both the call response and the result structure
    exposed to the model.
    """
    tool = build_catalog()["read_workspace"]
    assert tool.project({"id": "alpha", "internal": "private"}) == {"id": "alpha"}
    assert tool.output_schema["type"] == "object"
    schema = tool.output_schema["oneOf"][0]["properties"]["data"]
    assert set(schema["properties"]) == {"id"}


@pytest.mark.parametrize(
    ("options", "error"),
    [
        ({"effect": "approval"}, "effect"),
        ({"eligible": False}, "eligible"),
        ({"manifest_overrides": {"operationId": "unregistered"}}, "registered"),
        ({"manifest_overrides": {"outputFields": ["id", "internal"]}}, "output"),
        ({"manifest_overrides": {"inputs": []}}, "required"),
        ({"manifest_overrides": {"contractVersion": 2}}, "version"),
        ({"duplicate": True}, "duplicate"),
    ],
)
def test_manifest_fails_closed_for_unapproved_binding(options, error):
    """Add a binding that violates authorization rules to each candidate manifest.

    Verify that catalog loading fails with an error describing the corresponding binding condition.
    """
    with pytest.raises(ValueError, match="(?i)" + error):
        build_catalog(**options)


@pytest.mark.parametrize("field", ["operationId", "approvalUrl"])
def test_approval_alias_retains_required_handoff_fields(field):
    """Derive an alias from the published asset-change manifest.

    Remove the approval link or operation identifier respectively, and verify that the catalog
    rejects a tool that cannot enter the trusted approval flow.
    """
    settings = Settings(
        database_url="mysql://local:local@127.0.0.1:1/veriq",
        public_url="https://veriq.example.com",
        master_key="a" * 64,
        signing_key="b" * 64,
    )
    original = next(
        entry for entry in manifest_entries() if entry["name"] == "prepare_resource_change"
    )
    alias = {**original, "name": "prepare_asset_alias"}
    operations = asset_operations(settings)
    assert alias["name"] in load_catalog([alias], operations)
    alias["outputFields"] = [key for key in original["outputFields"] if key != field]
    with pytest.raises(ValueError, match="required output"):
        load_catalog([alias], operations)


def test_database_evidence_manifest_binds_exact_read_and_verification_contracts():
    """Discover both tools through production manifests and validate nested inputs and redacted receipts."""
    from jsonschema import Draft202012Validator
    from srv.mcp_api.registrations import builtin_operations

    settings = Settings(
        database_url="mysql://local:local@127.0.0.1:1/veriq",
        public_url="https://veriq.example.com",
        master_key="a" * 64,
        signing_key="b" * 64,
    )
    tools = load_catalog(manifest_entries(), builtin_operations(settings))
    read = tools["get_run_database_evidence"]
    verify = tools["verify_run_database_evidence"]
    assert (
        read.operation.operation_id == "getRunDatabaseEvidence" and read.operation.effect == "query"
    )
    assert (
        verify.operation.operation_id == "verifyRunDatabaseEvidence"
        and verify.operation.effect == "async"
    )
    ident = "11111111-1111-4111-8111-111111111111"
    target = {"workspaceId": ident, "runId": ident}
    change = {"attemptId": ident, "object": "orders", "connectionId": ident, "requestId": ident}
    assert Draft202012Validator(read.input_schema).is_valid({**target, "attemptId": ident})
    v2 = tools["verify_run_database_evidence_v2"]
    strict = Draft202012Validator(v2.input_schema)
    assert not strict.is_valid({**target, "change": change})
    assert strict.is_valid({**target, "change": {**change, "connectionRevision": 1}})
    input_check = Draft202012Validator(verify.input_schema)
    assert input_check.is_valid({**target, "change": change})
    assert not input_check.is_valid({**target, "change": {**change, "query": "orders"}})
    snapshot = {
        "object": "orders",
        "connectionId": ident,
        "attemptId": ident,
        "connectionRevision": 1,
        "runId": ident,
        "snapshotId": ident,
        "rule": None,
        "rows": [{"email": "[REDACTED]"}],
        "truncated": False,
        "outcome": "OBSERVATION",
        "createdAt": "2026-12-09T12:00:00Z",
    }
    result = read.project({"items": [{**snapshot, "credential": "private"}], "plans": []})
    assert result == {"items": [snapshot], "plans": []}
    assert Draft202012Validator(read.output_schema).is_valid({"requestId": ident, "data": result})
    assert Draft202012Validator(verify.output_schema).is_valid(
        {"requestId": ident, "data": verify.project(snapshot)}
    )
