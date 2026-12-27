import { requirePresent } from "../src/required.ts";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import SwaggerParser from "@apidevtools/swagger-parser";
import { expect, test } from "vitest";
import platform from "../schemas/platform-v1.schema.json" with { type: "json" };
import { parseContract, serializeContract, validateSchema } from "../src/index.js";

// The OpenAPI document is YAML and must be read with a parser rather than JSON.parse; trailing commas
// reformatted by prettier would break JSON parsing.
type SchemaReference = { content: { "application/json": { schema: { $ref: string } } } };
type ApiOperation = {
    operationId: string;
    security: unknown[];
    parameters: { name: string; schema: unknown }[];
    requestBody: SchemaReference;
    responses: Record<string, SchemaReference>;
};
const api = (await SwaggerParser.parse(
    fileURLToPath(new URL("../openapi/platform.yaml", import.meta.url)),
)) as unknown as {
    components: { schemas: unknown };
    paths: Record<string, Record<"get" | "post" | "delete", ApiOperation>>;
};
const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats.default(ajv);
ajv.addSchema(platform);
const apiId = "https://veriq.dev/openapi/platform.yaml";
// Strict-mode Ajv loads component schemas through JSON Schema $defs, only relocating references that point to
// local OpenAPI components.
const definitions = JSON.parse(
    JSON.stringify(api.components.schemas, (key, value: unknown) =>
        key === "$ref" && typeof value === "string" ? value.replace(/^#\/components\/schemas\//, "#/$defs/") : value,
    ),
);
ajv.addSchema({ $id: apiId, $defs: definitions });
const validate = (name: string | undefined, value: unknown) => {
    if (!name) throw new Error("Operation does not reference a named schema");
    return requirePresent(ajv.getSchema(`${apiId}#/$defs/${name}`))(value);
};
const fixtures = JSON.parse(readFileSync(new URL("../fixtures/compatibility.json", import.meta.url), "utf8"));

test("temporary dataset queries accept exactly one explicit snapshot or saved draft source", () => {
    const draft = { resourceId: "00000000-0000-4000-8000-000000000001", revision: 1 };
    expect(validate("TableQueryCreate", { kind: "DATASET_ROWS", draft })).toBe(true);
    expect(validate("TableQueryCreate", { kind: "DATASET_ROWS", rows: [] })).toBe(true);
    expect(validate("TableQueryCreate", { kind: "DATASET_ROWS", draft, rows: [] })).toBe(false);
    expect(validate("TableQueryCreate", { kind: "DATASET_ROWS" })).toBe(false);
    expect(validate("TableQueryCreate", { kind: "IMPORT_MAPPING", draft })).toBe(false);
    expect(validate("TableQueryCreate", { kind: "DATASET_ROWS", draft: { ...draft, revision: 0 } })).toBe(false);
});

/**
 * Each public component independently runs the same strict compilation check and keeps the default timeout,
 * avoiding stuffing the entire API component set into one test's total budget.
 */
test.each(Object.keys(definitions))("API component %s compiles with strict JSON Schema validation", (name) => {
    expect(ajv.getSchema(`${apiId}#/$defs/${name}`)).toBeTypeOf("function");
});

test("resource names and keys follow the create, rename and dataset copy limits", () => {
    const content = fixtures.find((x: { name: string }) => x.name === "asset-CASE").value;
    const id = "00000000-0000-4000-8000-000000000001";
    const key = "LOCAL.ENV";
    const name = "例".repeat(200);
    const create = { kind: "CASE", key, name, content };
    const copy = { sourceWorkspaceId: id, sourceDatasetVersionId: id, key, name };
    for (const [schema, body] of [
        ["ResourceCreate", create],
        ["ResourceUpdate", { name }],
        ["DatasetCopyRequest", copy],
    ] as const) {
        expect(validate(schema, body)).toBe(true);
        expect(validate(schema, { ...body, name: name + "例" })).toBe(false);
        expect(validate(schema, { ...body, name: "  " })).toBe(false);
    }
    for (const invalid of [".LOCAL", "local", "A".repeat(161)]) {
        expect(validate("ResourceCreate", { ...create, key: invalid })).toBe(false);
        expect(validate("DatasetCopyRequest", { ...copy, key: invalid })).toBe(false);
    }
    expect(validate("ResourceDTO", { id, workspaceId: id, kind: "CASE", key, name, status: "DRAFT" })).toBe(true);
    expect(validate("DatasetCopySource", { resourceId: id, key, name, versionId: id, versionNo: 1 })).toBe(true);
});

test("draft updates require revision and typed resource documents", () => {
    const content = fixtures.find((x: { name: string }) => x.name === "asset-CASE").value;
    expect(validate("DraftWrite", { revision: 1, content })).toBe(true);
    expect(validate("DraftWrite", { content })).toBe(false);
    expect(validate("DraftWrite", { revision: 0, content })).toBe(false);
    expect(validate("DraftWrite", { revision: 1, content: { kind: "CASE", document: { steps: [] } } })).toBe(false);
});

/**
 * The current-page resource header is compatible with legacy client fields; static entry counts may appear only
 * in static datasets, and remote sources do not provide a guessed count.
 */
test("dataset summaries distinguish known static size from dynamic HTTP size", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const head = { id, workspaceId: id, kind: "DATASET", key: "dataset", name: "Dataset", status: "DRAFT" };
    const saved = {
        lastSavedAt: "2026-01-01T00:00:00Z",
        hasUnpublishedChanges: false,
        fieldCount: 1,
        referenceCount: 0,
        lastModifiedBy: { id, displayName: "Editor" },
    };
    const stat = { ...saved, format: "STATIC_TREE", entryCount: 0 };
    const http = { ...saved, format: "HTTP_TABLE" };
    expect(validate("ResourceDTO", { ...head, datasetSummary: { ...stat, latestVersionNo: 2 } })).toBe(true);
    for (const invalid of [{ referenceCount: -1 }, { latestVersionNo: 0 }, { lastModifiedBy: { id, displayName: "" } }])
        expect(validate("ResourceDTO", { ...head, datasetSummary: { ...stat, ...invalid } })).toBe(false);
    expect(validate("ResourceDTO", head)).toBe(true);
    expect(validate("ResourceDTO", { ...head, datasetSummary: stat })).toBe(true);
    expect(validate("ResourceDTO", { ...head, datasetSummary: http })).toBe(true);
    expect(validate("ResourceDTO", { ...head, datasetSummary: { ...http, entryCount: 1 } })).toBe(false);
    expect(validate("ResourceDTO", { ...head, datasetSummary: { ...http, format: "STATIC_TABLE" } })).toBe(false);
});

test("assertion summaries only return distinct typed draft metadata", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const head = { id, workspaceId: id, kind: "ASSERTION", key: "VERIFY", name: "Verify", status: "PUBLISHED" };
    const summary = {
        assertionCount: 3,
        parameterCount: 0,
        assertionTypes: ["ui", "httpStatus"],
        severities: ["BLOCK", "CONTINUE_FAIL", "WARN"],
        referenceCount: 0,
        latestVersionNo: 1,
        lastSavedAt: "2026-12-01T02:30:00Z",
        lastModifiedBy: { id, displayName: "Editor" },
        hasUnpublishedChanges: true,
    };
    expect(validate("ResourceDTO", { ...head, assertionSummary: summary })).toBe(true);
    for (const invalid of [
        { assertionCount: 0 },
        { parameterCount: -1 },
        { assertionTypes: ["unknown"] },
        { assertionTypes: ["ui", "ui"] },
        { severities: [] },
        { severities: ["BLOCK", "BLOCK"] },
        { severities: ["FAIL"] },
        { referenceCount: -1 },
        { latestVersionNo: 0 },
        { assertions: [] },
    ]) {
        expect(validate("ResourceDTO", { ...head, assertionSummary: { ...summary, ...invalid } })).toBe(false);
    }
});

test("fixture summaries distinguish drafts from releases and omit the schema contents", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const head = { id, workspaceId: id, kind: "FIXTURE", key: "setup", name: "Setup", status: "DRAFT" };
    const summary = {
        ttlSeconds: 3600,
        inputParameterCount: 0,
        outputParameterCount: 2,
        referenceCount: 0,
        lastSavedAt: "2026-12-01T02:30:00Z",
        lastModifiedBy: { id, displayName: "Editor" },
        hasUnpublishedChanges: false,
    };
    expect(validate("ResourceDTO", { ...head, fixtureSummary: summary })).toBe(true);
    expect(
        validate("ResourceDTO", { ...head, status: "PUBLISHED", fixtureSummary: { ...summary, latestVersionNo: 3 } }),
    ).toBe(true);
    for (const invalid of [
        { ttlSeconds: 0 },
        { ttlSeconds: 604801 },
        { inputParameterCount: -1 },
        { outputParameterCount: 0.5 },
        { referenceCount: -1 },
        { latestVersionNo: 0 },
        { inputSchema: {} },
        { lastSavedAt: "invalid" },
    ]) {
        expect(validate("ResourceDTO", { ...head, fixtureSummary: { ...summary, ...invalid } })).toBe(false);
    }
});

test("catalog summaries preserve zero counts and validate saved attribution", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const head = { id, workspaceId: id, kind: "ELEMENT_CATALOG", key: "catalog", name: "Catalog", status: "DRAFT" };
    const summary = {
        elementCount: 0,
        referenceCount: 0,
        lastSavedAt: "2026-12-01T02:30:00Z",
        lastModifiedBy: { id, displayName: "Editor" },
    };
    expect(validate("ResourceDTO", head)).toBe(true);
    expect(validate("ResourceDTO", { ...head, catalogSummary: summary })).toBe(true);
    for (const invalid of [
        { ...summary, elementCount: -1 },
        { ...summary, referenceCount: 0.5 },
        { ...summary, lastSavedAt: "invalid" },
        { ...summary, lastModifiedBy: { id, displayName: "" } },
    ]) {
        expect(validate("ResourceDTO", { ...head, catalogSummary: invalid })).toBe(false);
    }
});

test("success and error envelopes are strict and carry request correlation", () => {
    const claim = fixtures.find((x: { name: string }) => x.name === "claim-dto").value;
    expect(validate("ClaimDTOEnvelope", { requestId: "request-1", data: claim })).toBe(true);
    expect(validate("ClaimDTOEnvelope", { data: claim })).toBe(false);
    expect(validate("ClaimDTOEnvelope", { requestId: "request-1", data: claim, extra: true })).toBe(false);
    expect(
        validate("ErrorEnvelope", {
            requestId: "request-1",
            code: "FORBIDDEN",
            message: "Not authorized",
            details: {},
        }),
    ).toBe(true);
    expect(
        validate("ErrorEnvelope", {
            requestId: "request-1",
            code: 403,
            message: "Not authorized",
            details: {},
        }),
    ).toBe(false);
});

/**
 * The session list accommodates legacy login records and new records with client classification on the same page,
 * strictly rejecting mistakenly supplied raw client information and invalid enums.
 */
test("account session summaries accept optional metadata and reject sensitive extras", () => {
    const original = {
        id: "11111111-1111-4111-8111-111111111111",
        createdAt: "2026-11-24T02:00:00Z",
        expiresAt: "2026-11-25T02:00:00Z",
        current: true,
    };
    const classified = {
        ...original,
        id: "22222222-2222-4222-8222-222222222222",
        current: false,
        browser: "CHROME",
        browserVersion: "142.0.7444.175",
        operatingSystem: "MACOS",
        operatingSystemVersion: "15.1.2",
        lastActiveAt: "2026-11-24T02:05:00Z",
    };
    const list = requirePresent(api.paths["/api/v1/account/sessions"]).get;
    const response = requirePresent(list.responses["200"]).content["application/json"].schema.$ref.split("/").at(-1);
    expect(
        validate(response, {
            data: { items: [original, classified], page: 1, size: 25, total: 2, totalPages: 1 },
            requestId: "req-1",
        }),
    ).toBe(true);
    for (const extra of [
        { browser: "unrecognized" },
        { operatingSystem: null },
        { lastActiveAt: "2026-11-24" },
        { browserVersion: "142<script>" },
        { browserVersion: "1.".repeat(30) },
        { operatingSystemVersion: null },
        { userAgent: "Example raw client header" },
        { tokenHash: "example-opaque-verifier" },
    ]) {
        expect(validate("AccountSessionDTO", { ...classified, ...extra })).toBe(false);
    }
});

/**
 * Single revocation must require both the employee Cookie and CSRF; the target is bound by the path, and success
 * and authorization denial reuse the platform's unified response envelope.
 */
test("individual account-session revocation is bodyless and scoped to employee sessions", () => {
    const revoke = requirePresent(api.paths["/api/v1/account/sessions/{sessionId}"]).delete;
    expect(revoke).toBeDefined();
    expect(revoke.operationId).toBe("revokeAccountSession");
    expect(revoke.security).toEqual([{ WebSession: [], CsrfToken: [] }, { EmployeeOAuth: ["veriq:employee"] }]);
    expect(revoke.requestBody).toBeUndefined();
    expect(revoke.parameters).toContainEqual({
        name: "sessionId",
        in: "path",
        required: true,
        schema: { $ref: "#/components/schemas/Id" },
    });
    const responseSchema = (status: string) =>
        requirePresent(revoke.responses[status]).content["application/json"].schema.$ref.split("/").at(-1);
    expect(validate(responseSchema("200"), { data: {}, requestId: "req-1" })).toBe(true);
    for (const [status, code] of [
        ["404", "SESSION_NOT_FOUND"],
        ["409", "CANNOT_REVOKE_CURRENT_SESSION"],
    ] as const) {
        expect(
            validate(responseSchema(status), {
                code,
                message: "Cannot revoke session",
                details: {},
                requestId: "req-1",
            }),
        ).toBe(true);
    }
});

test("member roles and Runtime trust updates use explicit allowed values", () => {
    expect(validate("MemberWrite", { role: "EXECUTOR", status: "ACTIVE" })).toBe(true);
    expect(validate("MemberWrite", { role: "SUPERUSER", status: "ACTIVE" })).toBe(false);
    expect(validate("RuntimeTrustWrite", { trustStatus: "MANAGED", allowCredentialDelivery: false })).toBe(true);
    expect(
        validate("RuntimeTrustWrite", {
            trustStatus: "MANAGED_CLOUD",
            allowCredentialDelivery: true,
        }),
    ).toBe(false);
});

test("maintenance batches report continuation explicitly", () => {
    const value = {
        id: "11111111-1111-4111-8111-111111111111",
        status: "FINISHED",
        processedCount: 3,
        hasMore: false,
    };
    expect(validate("MaintenanceDTO", value)).toBe(true);
    const { hasMore: _, ...incomplete } = value;
    expect(validate("MaintenanceDTO", incomplete)).toBe(false);
});

test("a completed validation job exposes a bound receipt usable by publish", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const resourceRoute = "/api/v1/workspaces/{workspaceId}/resources/{resourceId}";
    const validation = requirePresent(api.paths[`${resourceRoute}/validate`]).post;
    const jobResponseSchema = requirePresent(validation.responses["202"])
        .content["application/json"].schema.$ref.split("/")
        .at(-1);
    const queued = {
        data: { id, workspaceId: id, kind: "VALIDATE", state: "QUEUED" },
        requestId: "request-1",
    };
    expect(validate(jobResponseSchema, queued)).toBe(true);
    const completed = { ...queued, data: { ...queued.data, state: "FINISHED" } };
    const poll = requirePresent(api.paths["/api/v1/workspaces/{workspaceId}/jobs/{jobId}"]).get;
    expect(
        validate(
            requirePresent(poll.responses["200"]).content["application/json"].schema.$ref.split("/").at(-1),
            completed,
        ),
    ).toBe(true);
    const receipt = {
        id,
        runtimeId: id,
        attemptId: id,
        compilerTrust: "MANAGED",
        workspaceId: id,
        jobId: id,
        resourceId: id,
        revision: 3,
        sourceHash: "a".repeat(64),
        engineVersion: "1.0.0",
        compiledBundleSha256: "b".repeat(64),
        validatedAt: "2026-11-10T10:00:00Z",
    };
    expect(receipt.jobId).toBe(completed.data.id);
    expect(receipt.workspaceId).toBe(completed.data.workspaceId);
    expect(validate("ValidationReceiptDTO", receipt)).toBe(true);
    const response = { data: receipt, requestId: "request-1" };
    const operation = requirePresent(api.paths["/api/v1/workspaces/{workspaceId}/jobs/{jobId}/validation-receipt"]).get;
    expect(operation).toBeDefined();
    const responseSchema = requirePresent(operation.responses["200"]).content["application/json"].schema.$ref;
    expect(responseSchema).toBe("#/components/schemas/ValidationReceiptDTOEnvelope");
    expect(validate(responseSchema.split("/").at(-1), response)).toBe(true);
    const publishSchema = requirePresent(api.paths[`${resourceRoute}/publish`])
        .post.requestBody.content["application/json"].schema.$ref.split("/")
        .at(-1);
    expect(
        validate(publishSchema, {
            revision: response.data.revision,
            validationReceiptId: response.data.id,
        }),
    ).toBe(true);
    const { sourceHash: _, ...unbound } = receipt;
    expect(validate("ValidationReceiptDTO", unbound)).toBe(false);
    // The server receipt reuses the publish request and response envelope and excludes any historical device
    // identifier, so clients can distinguish the two success proofs by origin.
    const { runtimeId, attemptId, ...common } = receipt;
    const serverReceipt = { ...common, serverCompilationId: id };
    expect(validate("ValidationReceiptDTO", serverReceipt)).toBe(true);
    expect(validate(responseSchema.split("/").at(-1), { ...response, data: serverReceipt })).toBe(true);
    expect(validate("ValidationReceiptDTO", { ...serverReceipt, runtimeId, attemptId })).toBe(false);
    expect(validate("ValidationReceiptDTO", { ...serverReceipt, attemptId })).toBe(false);
    expect(validate("ValidationReceiptDTO", { ...common, runtimeId })).toBe(false);
});

test("inert API errors preserve rejected expressions verbatim", () => {
    expect(
        validate("ErrorEnvelope", {
            code: "INVALID_DSL",
            message: "Invalid {{evil()}}",
            details: { actual: "{{customer.name}}" },
            requestId: "request-1",
        }),
    ).toBe(true);
});

test("claim, manifest, frozen subject, compiled bundle and files have exact-byte device addresses", () => {
    const route = "/api/v1/runtime/workspaces/{workspaceId}/attempts/{attemptId}/content/{sha256}";
    const operation = requirePresent(api.paths[route]).get;
    expect(operation).toBeDefined();
    const sample = (name: string) => structuredClone(fixtures.find((x: { name: string }) => x.name === name).value);
    const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
    // The test places the snapshot, manifest, and files into an in-memory map by exact-byte digest, verifying
    // item by item whether contract references point to the corresponding bytes.
    const content = new Map<string, string>();
    const store = (schema: string, value: unknown) => {
        const bytes = serializeContract(schema, value);
        const hash = digest(bytes);
        content.set(hash, bytes);
        return hash;
    };
    const fileBytes = "export const frozen = true;\n";
    const fileHash = digest(fileBytes);
    content.set(fileHash, fileBytes);
    const compiled = sample("compiled-bundle");
    compiled.files = [{ path: "case.ts", sha256: fileHash, sizeBytes: Buffer.byteLength(fileBytes) }];
    compiled.entrypoints = [{ caseVersionId: "11111111-1111-4111-8111-111111111111", path: "case.ts" }];
    const compiledHash = store("CompiledAssetBundle", compiled);
    for (const kind of ["TEST", "VALIDATE", "CLEANUP"]) {
        const subjectSchema = kind === "VALIDATE" ? "AssetSnapshotV1" : "ExecutionSnapshotV1";
        const subject = sample(kind === "VALIDATE" ? "asset-snapshot" : "execution-snapshot");
        const subjectHash = store(subjectSchema, subject);
        const manifest = sample(`job-${kind}`);
        manifest.snapshotSha256 = subjectHash;
        if (kind === "TEST")
            Object.assign(manifest, {
                executionSnapshotSha256: subjectHash,
                compiledBundleSha256: compiledHash,
            });
        const manifestHash = store("JobManifestV1", manifest);
        const claim = sample("claim-dto");
        Object.assign(claim, { jobKind: kind, snapshotSha256: manifestHash });
        const address = (hash: string) =>
            route
                .replace("{workspaceId}", manifest.workspaceId)
                .replace("{attemptId}", claim.attemptId)
                .replace("{sha256}", hash);
        claim.snapshotUrl = "https://control.example" + address(manifestHash);
        expect(validateSchema("ClaimDTO", claim)).toEqual([]);
        const getBytes = (hash: string) => {
            const url = new URL(address(hash), "https://control.example");
            expect(url.search).toBe("");
            const values: Record<string, unknown> = {
                workspaceId: manifest.workspaceId,
                attemptId: claim.attemptId,
                sha256: hash,
                "X-VeriQ-Lease-Token": claim.leaseToken,
                "X-VeriQ-Fencing-Token": claim.fencingToken,
            };
            for (const parameter of operation.parameters) {
                const schema = JSON.parse(
                    JSON.stringify(parameter.schema, (key, value: unknown) =>
                        key === "$ref" && typeof value === "string"
                            ? value.replace(/^#\/components\/schemas\//, `${apiId}#/$defs/`)
                            : value,
                    ),
                );
                expect(ajv.compile(schema)(values[parameter.name])).toBe(true);
            }
            const bytes = requirePresent(content.get(hash));
            expect(digest(bytes)).toBe(hash);
            return bytes;
        };
        const downloaded = parseContract("JobManifestV1", getBytes(claim.snapshotSha256)) as typeof manifest;
        expect(parseContract(subjectSchema, getBytes(downloaded.snapshotSha256))).toEqual(subject);
        if (kind === "TEST") {
            const bundle = parseContract(
                "CompiledAssetBundle",
                getBytes(downloaded.compiledBundleSha256),
            ) as typeof compiled;
            expect(getBytes(bundle.files[0].sha256)).toBe(fileBytes);
            expect(Buffer.byteLength(fileBytes)).toBe(bundle.files[0].sizeBytes);
        }
    }
});

test("issuance separates enrollment from scoped execution and rejects legacy maintenance grants", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const operations = ["expired-leases/reap", "fixture-cleanups/reconcile", "capacity/reconcile", "artifacts/expire"];
    expect(validate("ServiceTokenIssue", { purpose: "RUNTIME_ENROLLMENT" })).toBe(true);
    expect(validate("ServiceTokenIssue", { purpose: "MAINTENANCE", operations })).toBe(false);
    for (const operations of [["trigger", "trigger"], ["unknown"], ["capacity/reconcile"]]) {
        expect(validate("ServiceTokenIssue", { purpose: "EXECUTION", operations, planIds: [id] })).toBe(false);
    }
    expect(
        validate("ServiceTokenIssue", {
            purpose: "MAINTENANCE",
            operations: [operations[0], operations[0]],
        }),
    ).toBe(false);
    expect(validate("ServiceTokenIssue", { purpose: "MAINTENANCE", operations: ["unknown"] })).toBe(false);
    expect(validate("ServiceTokenIssue", { purpose: "MAINTENANCE", operations: ["trigger"] })).toBe(false);
    expect(
        validate("ServiceTokenIssue", {
            purpose: "EXECUTION",
            operations: ["trigger", "read"],
            planIds: [id],
        }),
    ).toBe(true);
    expect(
        validate("ServiceTokenIssue", {
            purpose: "EXECUTION",
            operations: ["trigger"],
            planIds: [],
        }),
    ).toBe(false);
    expect(validate("ServiceTokenIssue", { purpose: "EXECUTION", operations, planIds: [id] })).toBe(false);
    expect(validate("ServiceTokenIssue", { purpose: "RUNTIME_ENROLLMENT", planIds: [id] })).toBe(false);
});

/**
 * Runtime capability constrains the declarations of public registration and internal claiming simultaneously
 * through canonical references, reusing cross-language samples to check the four target groups and invalid
 * fields; the Mac positive case here only proves contract acceptance, not that the device has execution,
 * supervision, or installation capability.
 */
const runtimeCapabilityFixtures: { name: string; value: unknown; valid: boolean }[] = fixtures.filter(
    (sample: { schema: string }) => sample.schema === "RuntimeCapabilitiesV1",
);
test.each(runtimeCapabilityFixtures)("OpenAPI runtime capability contract: $name", ({ value, valid }) => {
    expect(validate("RuntimeCapabilitiesV1", value)).toBe(valid);
});

// The stop scope only describes the guarantee boundary declared by the client; legacy requests may still omit the
// field, but explicit null and unknown strings must be rejected by the shared formal contract to prevent
// propagating wrong facts.
test("reconciliation accepts only explicit known scopes and retains legacy omission", () => {
    const value = {
        fencingToken: 1,
        processStopped: false,
        cleanupStatus: "PENDING",
        stoppedAt: "2026-11-14T00:00:00Z",
    };
    expect(validate("ReconcileRequest", value)).toBe(true);
    for (const scope of ["FULL_DESCENDANT_TREE", "CONTROLLED_WORKER_BROWSER", "NO_PROCESS_SPAWNED"])
        expect(validate("ReconcileRequest", { ...value, processStopScope: scope })).toBe(true);
    for (const scope of [null, "UNKNOWN", false, 7])
        expect(validate("ReconcileRequest", { ...value, processStopScope: scope })).toBe(false);
});
