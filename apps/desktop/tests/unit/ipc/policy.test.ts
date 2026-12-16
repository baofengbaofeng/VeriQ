import assert from "node:assert/strict";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { resolveOperation } from "../../../src/main/ipc/policy.ts";
import desktopSchema from "../../../src/shared/validation.generated.json" with { type: "json" };

import httpDataset from "../../../../../packages/contracts/fixtures/http-dataset.json" with { type: "json" };
import datasetFixtures from "../../../../../packages/contracts/fixtures/datasets.json" with { type: "json" };

const validator = new Ajv2020({ strict: true, allErrors: true });
addFormats.default(validator);
validator.addSchema(desktopSchema);

/**
 * Normal login and resource queries must map to fixed paths owned by the host, and this set of assertions also
 * proves that the allowlist provides actual business capability, so an empty implementation that rejects everything
 * is not mistaken for a security-accepted one.
 */
test("password login is excluded from the employee OAuth operation catalog", () => {
    assert.throws(
        () =>
            resolveOperation(
                { operation: "login", data: { email: "test@example.com", password: "synthetic" } },
                undefined,
            ),
        /IPC_OPERATION_DENIED/,
    );
});

test("resource reads bind the selected workspace", () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const result = resolveOperation(
        { operation: "listResources", params: { workspaceId }, query: { kind: "CASE" } },
        workspaceId,
    );
    assert.deepEqual(result, {
        path: `/api/v1/workspaces/${workspaceId}/resources?kind=CASE`,
        method: "GET",
        kind: "json",
    });
});

/**
 * Identically shaped malicious input from the renderer process must not break through the fixed business operation
 * set, and unknown fields and cross-workspace requests must both fail before the network send instead of being
 * accidentally blocked by a remote error.
 */
test("arbitrary transport fields and device-token operations are rejected", () => {
    for (const value of [
        { operation: "fetch", url: "https://evil.example" },
        { operation: "login", data: {}, headers: { Authorization: "Bearer forbidden" } },
        { operation: "pollEnrollment", data: { deviceCode: "secret" } },
        { operation: "session", path: "/api/v1/runtime/self" },
    ])
        assert.throws(() => resolveOperation(value, undefined), /IPC_OPERATION_DENIED|IPC_PAYLOAD_INVALID/);
});

test("connected desktop has no bundle export capability", () => {
    assert.throws(() => resolveOperation({ operation: "createBundle" }, undefined), /IPC_OPERATION_DENIED/);
});

test("foreign workspace is rejected before a resource request", () => {
    assert.throws(
        () =>
            resolveOperation(
                {
                    operation: "listResources",
                    params: { workspaceId: "00000000-0000-4000-8000-000000000002" },
                },
                "00000000-0000-4000-8000-000000000001",
            ),
        /WORKSPACE_SCOPE_MISMATCH/,
    );
});

/**
 * Desktop-derived DSL validation should accept the system under test's veriqId locator and reject the old testId
 * spelling, ensuring the locator semantics come from the current authoritative definition.
 */
test("generated locator accepts veriqId and rejects the retired testId spelling", () => {
    const validate = validator.getSchema(`${desktopSchema.$id}#/$defs/LocatorV1`);
    assert.ok(validate);
    assert.equal(validate({ by: "veriqId", value: "checkout-submit" }), true);
    assert.equal(validate({ by: "testId", value: "checkout-submit" }), false);
});

/**
 * Verify the dataset envelope through a real draft operation in the desktop allowlist: a valid table passes, and a
 * body with incomplete tree metadata is rejected before any network request is sent.
 */
test("desktop draft writes apply the V2 dataset schema", () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const resourceId = "00000000-0000-4000-8000-000000000002";
    for (const fixture of datasetFixtures) {
        const data = { revision: 1, content: { kind: "DATASET", document: fixture.document } };
        const request = { operation: "updateDraft", params: { workspaceId, resourceId }, data };
        if (fixture.invalidStructure)
            assert.throws(() => resolveOperation(request, workspaceId), /IPC_PAYLOAD_INVALID/, fixture.name);
        else assert.deepEqual(resolveOperation(request, workspaceId).data, data, fixture.name);
    }
});

/**
 * Maintenance token metadata should keep the current list of five valid operations while continuing to reject
 * duplicates and lists beyond the approved capacity.
 */
test("generated maintenance token metadata admits the five allowed scopes", () => {
    const validate = validator.getSchema(`${desktopSchema.$id}#/$defs/api_ServiceTokenMetadata`);
    assert.ok(validate);
    const operations = [
        "expired-leases/reap",
        "fixture-cleanups/reconcile",
        "capacity/reconcile",
        "artifacts/expire",
        "lifecycle/expire",
    ];
    const token = {
        id: "00000000-0000-4000-8000-000000000001",
        purpose: "MAINTENANCE",
        operations,
        planIds: [],
        expiresAt: "2026-11-18T00:00:00Z",
        revoked: false,
        consumed: false,
    };
    assert.equal(validate(token), true);
    assert.equal(validate({ ...token, operations: [...operations.slice(0, 4), operations[0]] }), false);
    assert.ok(validate.errors?.some(({ keyword }) => keyword === "uniqueItems"));
    assert.equal(validate({ ...token, operations: [...operations, "extra-scope"] }), false);
    assert.ok(validate.errors?.some(({ keyword }) => keyword === "maxItems"));
});

test("dataset copy discovery and creation bind the selected target workspace", () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const sourceWorkspaceId = "00000000-0000-4000-8000-000000000002";
    const data = { sourceWorkspaceId, sourceDatasetVersionId: workspaceId, key: "copy", name: "copy" };
    const params = { workspaceId };
    const query = { sourceWorkspaceId };
    const path = `/api/v1/workspaces/${workspaceId}/resources/dataset-copies`;
    const list = { operation: "listDatasetCopySources", params, query };
    const copy = { operation: "copyDataset", params, data };
    assert.equal(resolveOperation(list, workspaceId).path, path + "?sourceWorkspaceId=" + sourceWorkspaceId);
    assert.deepEqual(resolveOperation(copy, workspaceId), { method: "POST", path, data, kind: "json" });
    for (const request of [list, copy]) {
        assert.throws(() => resolveOperation(request, sourceWorkspaceId), /WORKSPACE_SCOPE_MISMATCH/);
    }
});

test("HTTP dataset previews stay within the selected workspace and reject credential material", () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const resourceId = "00000000-0000-4000-8000-000000000002";
    const item = {
        operation: "previewHttpDataset",
        params: { workspaceId, resourceId },
        data: { document: httpDataset, arguments: {} },
    };
    assert.equal(
        resolveOperation(item, workspaceId).path,
        `/api/v1/workspaces/${workspaceId}/resources/${resourceId}/http-preview`,
    );
    assert.throws(() => resolveOperation(item, resourceId), /WORKSPACE_SCOPE_MISMATCH/);
    const bad = { ...httpDataset, source: { ...httpDataset.source, auth: { kind: "BEARER", value: "fixture" } } };
    assert.throws(() => resolveOperation({ ...item, data: { document: bad, arguments: {} } }, workspaceId));
});

test("updateDraft accepts CASE HTTP source arguments with a bound value", () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const resourceId = "00000000-0000-4000-8000-000000000002";
    const query = { alias: "remote", op: "field", key: "one", field: "label", parameters: { search: "{{data.name}}" } };
    const data = {
        revision: 1,
        content: {
            kind: "CASE",
            document: {
                schemaVersion: "1.0",
                caseKey: "lookup",
                title: "Lookup",
                kind: "READ",
                roleKey: "reader",
                catalogVersionId: resourceId,
                datasetBindings: { remote: resourceId },
                steps: [
                    {
                        id: "home",
                        action: "goto",
                        path: "/",
                        afterAssertions: [
                            {
                                id: "match",
                                type: "url",
                                source: "page",
                                operator: "contains",
                                severity: "WARN",
                                expectedSource: "catalog",
                                datasetExpected: query,
                            },
                        ],
                    },
                ],
            },
        },
    };
    assert.deepEqual(
        resolveOperation({ operation: "updateDraft", params: { workspaceId, resourceId }, data }, workspaceId).data,
        data,
    );
});

/**
 * Use the real create and draft-save routes to verify that content exactly at the byte limit passes, and a document
 * one multibyte character over cannot borrow envelope headroom.
 */
test("desktop dataset creates and updates admit 10 MiB of content and reject excess UTF-8 bytes", () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const resourceId = "00000000-0000-4000-8000-000000000002";
    const values = { text: "" };
    const content = {
        kind: "DATASET",
        document: {
            schemaVersion: "2.0",
            shape: "TABLE",
            fields: { text: { type: "string", required: true, nullable: false } },
            source: { kind: "STATIC", rows: [{ key: "one", values }] },
        },
    };
    const limit = 10 * 1024 * 1024;
    const available = limit - Buffer.byteLength(JSON.stringify(content));
    const text = "文".repeat(Math.floor(available / 3)) + "x".repeat(available % 3);
    for (const request of [
        {
            operation: "createResource",
            params: { workspaceId },
            data: { kind: "DATASET", key: "one", name: "表", content },
        },
        { operation: "updateDraft", params: { workspaceId, resourceId }, data: { revision: 1, content } },
    ]) {
        values.text = "a".repeat(3 * 1024 * 1024);
        assert.equal(resolveOperation(request, workspaceId).data, request.data);
        values.text = text;
        assert.equal(Buffer.byteLength(JSON.stringify(content)), limit);
        assert.equal(resolveOperation(request, workspaceId).data, request.data);
        values.text += "x";
        assert.throws(() => resolveOperation(request, workspaceId), /IPC_PAYLOAD_LIMIT/);
    }
    const large = {
        kind: "ASSERTION",
        document: {
            schemaVersion: "1.0",
            assertions: [
                {
                    id: "a",
                    type: "url",
                    source: "page",
                    severity: "BLOCK",
                    expectedSource: "source",
                    operator: "equals",
                    expected: "a".repeat(1024 * 1024),
                },
            ],
        },
    };
    assert.throws(
        () =>
            resolveOperation(
                {
                    operation: "updateDraft",
                    params: { workspaceId, resourceId },
                    data: { revision: 1, content: large },
                },
                workspaceId,
            ),
        /IPC_PAYLOAD_LIMIT/,
    );
});

/**
 * Conversation queries and submissions pass through actual main-process policy resolution; unknown bodies, fake
 * workspaces and an unauthorized confirmation body must all be rejected before any network request is constructed.
 */
test("conversation history and confirmation follow the typed Workspace policy", () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const sessionId = "00000000-0000-4000-8000-000000000002";
    const turnId = "00000000-0000-4000-8000-000000000003";
    const path = `/api/v1/workspaces/${workspaceId}/agent/sessions`;
    assert.deepEqual(
        resolveOperation(
            { operation: "listAgentSessions", params: { workspaceId }, query: { archived: true } },
            workspaceId,
        ),
        { path: path + "?archived=true", method: "GET", kind: "json" },
    );
    const confirm = { operation: "confirmAgentTurn", params: { workspaceId, sessionId, turnId } };
    assert.deepEqual(resolveOperation(confirm, workspaceId), {
        path: path + `/${sessionId}/turns/${turnId}/confirm`,
        method: "POST",
        kind: "json",
    });
    assert.throws(() => resolveOperation(confirm, sessionId), /WORKSPACE_SCOPE_MISMATCH/);
    assert.throws(() => resolveOperation({ ...confirm, data: {} }, workspaceId), /IPC_PAYLOAD_INVALID/);
});

/**
 * Conversation streaming and manual titling use actual host policy; a stream request keeps the body that passed
 * the contract check, and cross-space or over-limit bodies are rejected before the network request is sent.
 */
test("conversation streaming and manual titles follow the typed Workspace policy", () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const sessionId = "00000000-0000-4000-8000-000000000002";
    const requestId = "00000000-0000-4000-8000-000000000003";
    const path = `/api/v1/workspaces/${workspaceId}/agent/sessions/${sessionId}`;
    const params = { workspaceId, sessionId };
    const data = { requestId, text: "Review the smoke configuration" };
    const stream = { operation: "streamAgentTurn", params, data };
    assert.deepEqual(resolveOperation(stream, workspaceId), {
        path: path + "/turns/stream",
        method: "POST",
        kind: "stream",
        data,
    });
    assert.throws(() => resolveOperation(stream, sessionId), /WORKSPACE_SCOPE_MISMATCH/);
    assert.deepEqual(
        resolveOperation({ operation: "renameAgentSession", params, data: { title: "Smoke" } }, workspaceId),
        { path, method: "PATCH", kind: "json", data: { title: "Smoke" } },
    );
    const file = { name: "screen.png", mediaType: "image/png" };
    const attachments = [{ ...file, dataBase64: "A".repeat(13_981_020) }];
    for (const operation of ["streamAgentTurn", "submitAgentTurn"]) {
        assert.throws(
            () => resolveOperation({ operation, params, data: { ...data, attachments } }, workspaceId),
            /IPC_PAYLOAD_INVALID/,
        );
        const withinLimit = [{ ...file, dataBase64: `${"A".repeat(13_981_014)}==` }];
        assert.deepEqual(
            resolveOperation({ operation, params, data: { ...data, attachments: withinLimit } }, workspaceId).data,
            { ...data, attachments: withinLimit },
        );
    }
});

test("requirement import and defect registration allow the full attachment size", () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const requestId = "00000000-0000-4000-8000-000000000002";
    const file = { name: "evidence.md", dataBase64: `${"A".repeat(13_981_014)}==` };
    const imported = {
        operation: "importRequirementDocument",
        data: { requestId, key: "test", file: { ...file, mediaType: "text/markdown" } },
    };
    const registered = {
        operation: "createTestDefect",
        data: {
            requestId,
            manualExecutionId: requestId,
            title: "Refund test",
            description: "Observed the maximum-file boundary.",
            attachments: [file],
        },
    };
    const batch = {
        operation: imported.operation,
        data: { requestId, key: "batch", files: [imported.data.file, { ...imported.data.file, name: "second.md" }] },
    };
    for (const request of [imported, batch, registered]) {
        assert.equal(resolveOperation({ ...request, params: { workspaceId } }, workspaceId).data, request.data);
    }
});

test("model history queries carry a verified workspace caller and multiple statuses", () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const actorId = "00000000-0000-4000-8000-000000000002";
    for (const operation of ["listGenerations", "getGenerationUsage"]) {
        const params = { workspaceId };
        const query = { actorId, statuses: "FAILED,CANCELLED" };
        const result = resolveOperation({ operation, params, query }, workspaceId);
        const url = new URL(result.path, "https://veriq.invalid");
        assert.equal(url.searchParams.get("actorId"), actorId);
        assert.equal(url.searchParams.get("statuses"), query.statuses);
        for (const invalid of [
            { ...query, actorId: "unknown" },
            { ...query, statuses: "FAILED,UNKNOWN" },
        ]) {
            assert.throws(() => resolveOperation({ operation, params, query: invalid }, workspaceId), {
                message: "IPC_PAYLOAD_INVALID",
            });
        }
        assert.throws(() => resolveOperation({ operation, params, query }, actorId), {
            message: "WORKSPACE_SCOPE_MISMATCH",
        });
    }
});
