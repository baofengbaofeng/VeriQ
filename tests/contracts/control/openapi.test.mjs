import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");

// Validate wire formats and permissions directly against the public server contract.
const spec = JSON.parse(readFileSync(join(root, "contracts/openapi/v1/openapi.yaml"), "utf8"));
const agentFile = spec.paths["/api/v1/workspaces/{wid}/agent/sessions/{id}/turns/{turnId}/attachments/{attachmentId}"];
assert.equal(agentFile.get.responses[200].content["application/octet-stream"].schema.format, "binary");
{
    const review = "/api/v1/workspaces/{wid}/mcp-operations/{id}";
    const decide = spec.paths[review + "/decision"].post;
    assert.deepEqual(spec.paths[review].get.security, [{ cookie: [] }]);
    assert.deepEqual(decide.security, [{ cookie: [], csrf: [] }]);
    assert.match(decide.requestBody.content["application/json"].schema.$ref, /McpOperationDecision$/);
}
assert.deepEqual(spec.paths["/metrics"].get.security, [{ bearer: [] }]);
assert.ok(spec.paths["/metrics"].get.responses["200"].content["text/plain"]);
assert.deepEqual(spec.paths["/api/v1/auth/oauth/config"].get.security, []);
assert.ok(spec.components.securitySchemes.bearer.description.includes("workspace_id"));
for (const op of ["check-dataset", "preview-dataset", "import-dataset"]) {
    const operation = spec.paths["/api/v1/workspaces/{wid}/assets/" + op].post;
    const body = operation.requestBody.content["application/json"].schema;
    assert.equal(body.additionalProperties, false);
    assert.ok(body.required.includes("source") && !Object.hasOwn(body.properties, "url"));
    if (op === "preview-dataset") assert.ok(body.required.includes("expectedSha256"));
}
{
    const base = "/api/v1/workspaces/{wid}/manual-tests";
    for (const [suffix, method, required] of [
        ["", "post", ["requestId", "title", "steps"]],
        ["/{id}/steps/{number}", "put", ["revision", "outcome", "observation"]],
        ["/{id}/complete", "post", ["revision"]],
    ]) {
        const op = spec.paths[base + suffix][method];
        const body = op.requestBody.content["application/json"].schema;
        assert.equal(body.additionalProperties, false);
        assert.deepEqual(body.required, required);
        assert.deepEqual(op.security, [{ bearer: [] }, { cookie: [], csrf: [] }]);
    }
}
{
    const base = "/api/v1/workspaces/{wid}/test-defects";
    const create = spec.paths[base].post.requestBody.content["application/json"].schema;
    assert.equal(create.additionalProperties, false);
    assert.equal(create.properties.attachments.maxItems, 10);
    assert.equal(create.oneOf.length, 2);
    const edit = spec.paths[base + "/{id}"].patch;
    assert.deepEqual(edit.security, [{ bearer: [] }, { cookie: [], csrf: [] }]);
    assert.deepEqual(edit.requestBody.content["application/json"].schema.required, ["revision"]);
    assert.ok(
        spec.paths[base + "/{id}/attachments/{attachmentId}"].get.responses[200].content["application/octet-stream"],
    );
}
assert.deepEqual(
    spec.paths["/api/v1/workspaces/{wid}/quality/dashboard"].get.parameters.find((p) => p.name === "period").schema
        .enum,
    ["24H", "7D", "30D", "12M", "ALL"],
);
{
    const base = "/api/v1/workspaces/{wid}/table-queries";
    const item = spec.paths[base + "/{id}"];
    for (const op of [spec.paths[base].post, spec.paths[base + "/import-preview"].post, item.put]) {
        assert.equal(op.requestBody.content["application/json"].schema.additionalProperties, false);
    }
    assert.equal(spec.paths[base].post.requestBody.content["application/json"].schema.properties.kind.enum.length, 7);
    assert.ok(item.get.parameters.find((p) => p.name === "revision" && p.required));
    assert.ok(item.delete.responses[204]);
}
{
    const copy = spec.paths["/api/v1/workspaces/{wid}/resources/dataset-copies"];
    assert.ok(copy.get.parameters.find((p) => p.name === "sourceWorkspaceId" && p.required));
    const schema = copy.post.requestBody.content["application/json"].schema;
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, ["sourceWorkspaceId", "sourceDatasetVersionId", "key", "name"]);
    assert.ok(copy.post.responses[201]);
}
{
    const op = spec.paths["/api/v1/workspaces/{wid}/resources/{id}/http-preview"].post;
    const body = op.requestBody.content["application/json"].schema;
    assert.equal(body.additionalProperties, false);
    assert.deepEqual(body.not.required, ["samplePage", "verifySignature"]);
    const replies = op.responses[200].content["application/json"].schema.oneOf;
    assert.equal(replies.length, 4);
    assert.deepEqual(Object.keys(replies[1].properties.sample.items.properties), ["fields"]);
    assert.equal(replies[1].properties.sample.items.additionalProperties, false);
}
{
    const base = "/api/v1/workspaces/{wid}/";
    const endpoint = base + "quality/evidence-connections";
    const create = spec.paths[endpoint].post.requestBody.content["application/json"].schema;
    const defs = JSON.parse(
        readFileSync(join(root, "packages/contracts/schemas/platform-v1.schema.json"), "utf8"),
    ).$defs;
    assert.match(create.$ref, /EvidenceConnectionWrite$/);
    assert.match(
        spec.paths[endpoint + "/{id}"].put.requestBody.content["application/json"].schema.$ref,
        /EvidenceConnectionUpdate$/,
    );
    assert.deepEqual(defs.EvidenceConnectionWrite.oneOf.map((s) => s.properties.kind.const).sort(), [
        "DATABASE",
        "ELK",
        "GIT",
        "LOCAL",
        "SSH",
    ]);
    for (const schema of defs.EvidenceConnectionUpdate.oneOf) {
        assert.equal(schema.properties.secret.writeOnly, true);
        assert.ok(schema.required.includes("revision"));
    }
    assert.ok(spec.paths[base + "runs/{id}/system-logs"].get);
    assert.ok(spec.paths[base + "runs/{id}/system-logs/collect"].post);
    assert.ok(spec.paths[base + "attempts/{id}/source-evidence"].get);
    const verify = spec.paths[base + "runs/{id}/database-evidence/verify-v2"].post;
    assert.match(verify.requestBody.content["application/json"].schema.$ref, /DatabaseEvidenceVerifyV2$/);
    assert.match(verify.responses[200].content["application/json"].schema.$ref, /DatabaseEvidenceSnapshot$/);
}
{
    const request = spec.paths["/api/v1/runtime/attempts/{id}/datasets"].post;
    assert.deepEqual(request.security, [{ device: [] }]);
    const input = request.requestBody.content["application/json"].schema;
    assert.equal(input.additionalProperties, false);
    assert.deepEqual(input.required, [
        "sessionEpoch",
        "leaseToken",
        "fencingToken",
        "versionId",
        "parameters",
        "requestId",
    ]);
    const result = spec.paths["/api/v1/reports/{id}"].get.responses[200].content["application/json"].schema;
    const metadata = result.properties.datasetReads.items;
    assert.equal(metadata.properties.policy.const, "LIVE_PER_PHASE");
    assert.equal(metadata.properties.replayable.const, false);
    assert.ok(metadata.required.includes("responseSha256"));
    assert.ok(!metadata.properties.rows);
}
const ciPath = "/api/v1/workspaces/{wid}/runs/{id}/";
assert.ok(spec.paths[ciPath + "ci-report"].get.responses[200].content["application/json"]);
assert.ok(spec.paths[ciPath + "junit"].get.responses[200].content["application/xml"]);
assert.ok(spec.paths[ciPath + "junit"].get.responses[409]);
{
    const base = "/api/v1/workspaces/{wid}/";
    const artifact = "attempts/{id}/artifacts/{artifactId}";
    for (const path of [
        "runs",
        "runs/{id}/report",
        "runs/{id}/report/header",
        "runs/{id}/report/cases",
        "runs/{id}/report/artifacts",
        "runs/{id}/diagnostics",
        "runs/{id}/attempts/{attemptId}/display",
        "attempts/{id}/history",
        "attempts/{id}/artifacts",
        artifact,
    ]) {
        const op = spec.paths[base + path].get;
        assert.deepEqual(op.security, [{ bearer: [] }, { cookie: [] }]);
        assert.ok(op.responses["200"]);
    }
    assert.ok(spec.paths[base + artifact].get.responses["200"].content["application/octet-stream"]);
    const stream = spec.paths[base + "runs/{id}/events/stream"].post;
    assert.deepEqual(stream.security, [{ bearer: [] }, { cookie: [], csrf: [] }]);
    assert.ok(stream.responses["200"].content["text/event-stream"]);
    assert.equal(stream.requestBody.content["application/json"].schema.additionalProperties, false);
}
const report = spec.paths["/api/v1/reports/{id}"].get;
assert.deepEqual(
    report.parameters.map((p) => p.name),
    ["id", "after", "limit"],
);
assert.ok(report.responses["200"].content["application/json"].schema.required.includes("nextCursor"));
for (const base of ["admin", "workspaces/{wid}"]) {
    for (const suffix of ["", "/options"]) {
        const read = spec.paths["/api/v1/" + base + "/audit" + suffix].get;
        const fields = read.parameters.filter((p) => p.in === "query").map((p) => p.name);
        assert.equal(fields.includes("workspaceId"), base === "admin");
        assert.ok(fields.includes(suffix ? "field" : "period"));
    }
}
const notices = "/api/v1/notifications";
assert.ok(spec.paths[notices].get);
for (const suffix of ["/{id}/read", "/{id}/accept", "/read-all", "/agent-seen", "/stream"]) {
    const operation = spec.paths[notices + suffix].post;
    assert.deepEqual(operation.security, [{ bearer: [] }, { cookie: [], csrf: [] }]);
    assert.equal(operation.requestBody.content["application/json"].schema.additionalProperties, false);
}
assert.ok(spec.paths[notices + "/stream"].post.responses["200"].content["text/event-stream"]);
const setupApi = spec.paths["/api/v1/setup"];
assert.deepEqual(setupApi.post.security, [{ setupCookie: [], csrf: [] }]);
assert.equal(
    setupApi.post.requestBody.content["application/json"].schema.properties.installationSecret.writeOnly,
    true,
);
assert.ok(setupApi.post.responses["201"]);
const invitationsApi = spec.paths["/api/v1/workspaces/{wid}/invitations"];
assert.ok(invitationsApi.post.responses["201"]);
assert.ok(spec.paths["/api/v1/workspaces/{wid}/invitations/{id}"].delete);
const accepting =
    spec.paths["/api/v1/auth/invitations/accept"].post.requestBody.content["application/json"].schema.oneOf;
assert.deepEqual(
    accepting.map((variant) => variant.required),
    [["token"], ["token", "password", "displayName"]],
);
assert.ok(accepting.every((variant) => variant.properties.token.writeOnly));
const memberApi = spec.paths["/api/v1/workspaces/{wid}/members/{id}"];
for (const verb of ["put", "delete"])
    assert.ok(memberApi[verb].requestBody.content["application/json"].schema.required.includes("expectedRevision"));
const serviceApi = "/api/v1/workspaces/{wid}/service-accounts";
assert.equal(spec.paths[serviceApi].post.requestBody.content["application/json"].schema.properties.name.maxLength, 160);
const tokenOps = spec.paths[serviceApi + "/{id}/tokens"];
const [deviceGrant, planGrant] = tokenOps.post.requestBody.content["application/json"].schema.oneOf;
assert.equal(deviceGrant.properties.purpose.const, "RUNTIME_ENROLLMENT");
assert.equal(planGrant.additionalProperties, false);
assert.equal(planGrant.properties.purpose.const, "EXECUTION");
assert.deepEqual(planGrant.properties.operations.items.enum, ["trigger", "read", "cancel"]);
assert.ok(planGrant.required.includes("planIds") && planGrant.properties.planIds.uniqueItems);
const metadata = tokenOps.get.responses["200"].content["application/json"].schema.properties.items.items;
assert.equal(metadata.additionalProperties, false);
assert.ok(!Object.hasOwn(metadata.properties, "token"));
const exchange = spec.paths["/api/v1/runtime/enrollments/service"].post;
assert.deepEqual(exchange.security, [{ enrollment: [] }]);
assert.deepEqual(exchange.requestBody.content["application/json"].schema.required, [
    "name",
    "sharedWithWorkspace",
    "capabilities",
]);
assert.equal(exchange.responses["201"].content["application/json"].schema.properties.deviceToken.readOnly, true);
const policy = spec.paths["/api/v1/workspaces/{wid}/role-policy"];
assert.deepEqual(policy.put.requestBody.content["application/json"].schema.required, ["version", "roles"]);
const roles = spec.components.schemas.WorkspaceRoleGrants.properties;
assert.deepEqual(
    roles.OWNER.allOf.map((item) => item.contains.const),
    ["manage_role_policy", "ownership", "view"],
);
for (const role of ["ADMIN", "EDITOR", "EXECUTOR", "VIEWER"])
    for (const reserved of ["manage_role_policy", "ownership"]) assert.ok(!roles[role].items.enum.includes(reserved));
const employeesApi = spec.paths["/api/v1/admin/users"];
assert.ok(employeesApi.post.responses["201"]);
assert.equal(employeesApi.post.requestBody.content["application/json"].schema.properties.password.writeOnly, true);
assert.equal(
    spec.paths["/api/v1/admin/users/{id}"].patch.requestBody.content["application/json"].schema.minProperties,
    1,
);
assert.deepEqual(spec.paths["/api/v1/auth/password-reset/confirm"].post.security, []);
for (const [verb, path] of [
    ["get", "sessions"],
    ["delete", "sessions/{id}"],
    ["post", "sessions/revoke"],
    ["post", "password"],
]) {
    const operation = spec.paths["/api/v1/account/" + path][verb];
    assert.deepEqual(operation.security, [{ bearer: [] }, { cookie: [], ...(verb === "get" ? {} : { csrf: [] }) }]);
}
const renew = spec.paths["/api/v1/runtime/session/renew"].post;
assert.deepEqual(renew.security, [{ device: [] }]);
const proposal = renew.requestBody.content["application/json"].schema;
assert.deepEqual(proposal.required, ["sessionEpoch", "credentialVersion", "rotationRevision", "nextTokenHash"]);
assert.equal(proposal.additionalProperties, false);
assert.equal(proposal.properties.nextTokenHash.writeOnly, true);
const creation = spec.paths["/api/v1/workspaces"].post.requestBody.content["application/json"].schema;
assert.equal(creation.properties.key.maxLength, 160);
assert.deepEqual(creation.required, ["requestId", "name"]);
const operation = (action) =>
    spec.paths["/api/v1/workspaces/{wid}/" + action].post.requestBody.content["application/json"].schema;
const generated = operation("ai/save-generated-case");
assert.equal(generated.additionalProperties, false);
assert.deepEqual(Object.keys(generated.properties), generated.required);
assert.ok(!Object.hasOwn(generated.properties, "source"));
assert.deepEqual(operation("compilations/{id}/review").properties.decision.enum, ["APPROVED", "REJECTED"]);
const [inline, selected] = operation("publications").oneOf;
assert.ok(inline.required.includes("source"));
assert.ok(selected.required.includes("caseVersionId") && !Object.hasOwn(selected.properties, "source"));
assert.equal(operation("runs").properties.debug.default, false);
const packages = spec.paths["/api/v1/workspaces/{wid}/offline-packages"].post;
assert.equal(packages.requestBody.content["application/json"].schema.properties.validSeconds.maximum, 86400);
const sync = spec.paths["/api/v1/runtime/offline"].post;
assert.ok(sync.parameters.some((p) => p.name === "x-veriq-instance" && p.required));
assert.equal(
    sync.requestBody.content["application/json"].schema.properties.manifest.properties.source.const,
    "OFFLINE",
);
assert.equal(sync.responses[200].content["application/json"].schema.properties.transfer.const, "CHUNKED");
assert.ok(
    spec.paths["/api/v1/workspaces/{wid}/offline-packages/{id}/artifacts/{hash}"].get.responses[200].content[
        "application/octet-stream"
    ],
);
const draftSchemaPath = "packages/contracts/schemas/platform-v1.schema.json";
const resourcePath = "/api/v1/workspaces/{wid}/resources";
const createDraft = spec.paths[resourcePath].post;
assert.ok(createDraft.responses[201]);
assert.deepEqual(createDraft.requestBody.content["application/json"].schema.properties.kind.enum, [
    "CASE",
    "ELEMENT_CATALOG",
    "ASSERTION",
    "DATASET",
    "FLOW",
    "FIXTURE",
    "SUITE",
    "ENVIRONMENT",
]);
const draftRoute = spec.paths[resourcePath + "/{id}/draft"];
for (const input of [
    createDraft.requestBody,
    draftRoute.put.requestBody,
    draftRoute.get.responses[200],
    draftRoute.put.responses[200],
]) {
    const schema = input.content["application/json"].schema;
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.properties.content.$ref, "../../../" + draftSchemaPath + "#/$defs/ResourceDocumentV1");
}
const draftSchema = JSON.parse(readFileSync(join(root, draftSchemaPath), "utf8")).$defs;
assert.ok(draftSchema.ResourceDocumentV1);
assert.deepEqual(
    { ...draftSchema.Key, pattern: "^[A-Z_][A-Z0-9_.-]*$" },
    createDraft.requestBody.content["application/json"].schema.properties.key,
);
const editorResource = resourcePath + "/{id}";
for (const [action, status, required] of [
    ["validate", 202, ["revision", "sourceHash"]],
    ["publish", 201, ["revision", "validationReceiptId"]],
]) {
    const op = spec.paths[editorResource + "/" + action].post;
    assert.ok(op.responses[status]);
    const request = op.requestBody.content["application/json"].schema;
    assert.equal(request.additionalProperties, false);
    assert.deepEqual(request.required, required);
}
assert.equal(
    spec.paths["/api/v1/workspaces/{wid}/jobs/{id}/validation-receipt"].get.responses[200].content["application/json"]
        .schema.properties.compilerTrust.const,
    "MANAGED",
);
assert.ok(
    spec.paths[editorResource + "/versions/{versionId}/compiled-source"].get.responses[200].content["text/plain"],
);
const vaultPath = "/api/v1/workspaces/{wid}/credentials";
for (const route of [vaultPath, vaultPath + "/{ref}/versions"]) {
    const operation = spec.paths[route].post;
    const input = operation.requestBody.content["application/json"].schema;
    assert.equal(input.properties.value.writeOnly, true);
    assert.equal(input.properties.allowedIdentityIds.uniqueItems, true);
    assert.equal(input.additionalProperties, false);
    const output = operation.responses[201].content["application/json"].schema;
    assert.equal(output.additionalProperties, false);
    assert.equal(output.properties.value, undefined);
    assert.equal(output.properties.secretRef.maxLength, draftSchema.Key.maxLength);
}
assert.ok(
    spec.paths["/api/v1/workspaces/{wid}/auth-adapters"].post.requestBody.content[
        "application/json"
    ].schema.properties.configuration.$ref.endsWith("/AuthAdapterConfigV1"),
);
const selection =
    spec.paths["/api/v1/workspaces/{wid}/runs"].post.requestBody.content["application/json"].schema.properties.matrix
        .items["x-editor-selection"];
assert.deepEqual(selection.required, ["environmentVersionId", "identity"]);
assert.equal(selection.additionalProperties, false);
const suiteSelection =
    spec.paths["/api/v1/workspaces/{wid}/runs"].post.requestBody.content["application/json"].schema.properties.matrix
        .items["x-suite-selection"];
assert.deepEqual(suiteSelection.required, ["environmentVersionId", "roleKeys", "browsers"]);
assert.equal(suiteSelection.additionalProperties, false);
const plansPath = "/api/v1/workspaces/{wid}/execution-plans";
const planItem = spec.paths[plansPath + "/{id}"];
assert.ok(planItem.get && planItem.put && planItem.delete);
assert.ok(!operation("execution-plans").required.includes("revision"));
assert.ok(planItem.put.requestBody.content["application/json"].schema.required.includes("revision"));
assert.deepEqual(operation("execution-plans").properties.overlapPolicy.enum, ["QUEUE", "SKIP", "REJECT"]);
assert.equal(operation("execution-plans").properties.maxCaseRetries.maximum, 1);
assert.ok(
    spec.paths[plansPath + "/{id}/matrix-preview"].get.parameters.some((p) => p.name === "revision" && p.required),
);
assert.ok(
    spec.paths[plansPath + "/{id}/trigger"].post.parameters.some(
        (p) => p.name === "Idempotency-Key" && p.required && p.in === "header",
    ),
);
assert.equal(operation("runs/{id}/cancel").additionalProperties, false);
const documentRoute = "/api/v1/workspaces/{wid}/requirement-documents";
const submitDocument = spec.paths[documentRoute].post.requestBody.content["application/json"].schema;
assert.deepEqual(
    submitDocument.oneOf.map((input) => input.required.at(-1)),
    ["file", "files"],
);
for (const input of submitDocument.oneOf) {
    assert.equal(input.additionalProperties, false);
    assert.equal(input.properties.key.maxLength, 160);
}
const editDocument = spec.paths[documentRoute + "/{id}"].patch.requestBody.content["application/json"].schema;
assert.equal(editDocument.properties.markdown.maxLength, 65536);

// Exercise actual wire examples against both the server and consumer schemas.
{
    const { createRequire } = await import("node:module");
    const require = createRequire(join(root, "packages/contracts/package.json"));
    const Ajv = require("ajv/dist/2020");
    const ajv = new Ajv({ strict: false });
    require("ajv-formats")(ajv);
    const { $defs } = JSON.parse(readFileSync(join(root, "packages/contracts/schemas/platform-v1.schema.json")));
    const validate = (name) => ajv.compile({ $defs, $ref: "#/$defs/" + name });
    const id = "405c7cd4-c25b-4448-92f8-f5b398c9a0cd";
    const inline = { name: "rules.md", mediaType: "text/markdown", dataBase64: "eA==" };
    const staged = { name: "other.md", mediaType: "text/markdown", uploadId: id, sha256: "a".repeat(64) };
    const input = { requestId: id, title: "Rule", key: "RULE" };
    for (const valid of [ajv.compile(submitDocument), validate("RequirementDocumentImport")]) {
        for (const file of [inline, staged]) assert.ok(valid({ ...input, file }));
        assert.ok(valid({ ...input, files: [inline, staged] }));
        for (const patch of [
            { title: undefined },
            { title: " " },
            { key: "rule" },
            { files: [staged] },
            { file: undefined },
            { file: { ...inline, ...staged } },
            { file: { ...inline, extra: true } },
            { file: { ...staged, sha256: undefined } },
            { file: { ...inline, mediaType: undefined } },
        ])
            assert.equal(valid({ ...input, file: inline, ...patch }), false);
        for (const n of [180, 181, 255, 256]) {
            const name = "测".repeat(n - 3) + ".md";
            assert.equal(valid({ ...input, file: { ...staged, name } }), n <= 255);
        }
    }
    const defect = { requestId: id, manualExecutionId: id, title: "Issue", description: "Details" };
    const direct = { name: inline.name, dataBase64: inline.dataBase64 };
    const reference = { name: staged.name, uploadId: id, sha256: staged.sha256 };
    for (const valid of [ajv.compile(operation("test-defects")), validate("TestDefectCreate")]) {
        for (const attachments of [undefined, [], [direct, reference]]) assert.ok(valid({ ...defect, attachments }));
        for (const item of [inline, staged, { ...direct, ...reference }, { ...reference, sha256: undefined }])
            assert.equal(valid({ ...defect, attachments: [item] }), false);
        assert.equal(valid({ ...defect, caseExecutionId: id }), false);
    }
    const validDetails = validate("AgentAttachmentDetailsDTO");
    const validDefect = validate("DefectAttachmentDTO");
    const validUpload = validate("AgentAttachmentUpload");
    const validLegacy = validate("AgentAttachmentDTO");
    for (const n of [180, 181, 255, 256]) {
        const name = "文".repeat(n - 3) + ".md";
        const details = { name, mediaType: "text/markdown", sizeBytes: 1 };
        assert.equal(validDetails({ ...details, attachmentId: id }), n <= 255);
        assert.equal(validDefect({ name, id, sizeBytes: 1 }), n <= 255);
        assert.equal(validUpload({ ...inline, name }), n <= 255);
        assert.equal(validLegacy(details), n <= 180);
    }
    const location = validate("RequirementLocation");
    for (const line of [24999, 25000, 25001, 0, -1, 0.5])
        assert.equal(location({ line }), Number.isInteger(line) && line > 0);
}

// Authorization uses method-specific keys. Telemetry may independently collapse paths.
{
    const control = join(root, "crates/server/control/src");
    const entry = readFileSync(join(control, "lib.rs"), "utf8");
    const check = entry.slice(entry.indexOf("fn check_operation("), entry.indexOf("async fn recheck("));
    assert.ok(check.includes("routes::permission_key("));
    assert.ok(!check.includes("route_label("));
    const authorized = readFileSync(join(control, "auth/authorized.rs"), "utf8");
    assert.equal(authorized.match(/device_access::handle\(/g)?.length, 1);
    assert.ok(!authorized.includes("device_access::browser("));
}
