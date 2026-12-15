// Validate the recorded evidence and optionally compare it with a local test build.
// node tests/acceptance/rust/check.mjs [directory-of-packages trusted-public-key]
import assert from "node:assert/strict";
import { controlLoad } from "./control.mjs";
import { idle, slots } from "./samples.mjs";
import { createHash, verify } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const load = (name) => JSON.parse(readFileSync(join(import.meta.dirname, name), "utf8"));
const matrix = load("coverage.json");
const probe = load("linux-probes.json");
const kits = load("linux-packages.json");
const root = resolve(import.meta.dirname, "../../..");
const range = (prefix, n, start = 1, digits = 2) =>
    Array.from({ length: n }, (_, i) => prefix + String(i + start).padStart(digits, "0"));
assert.deepEqual(Object.keys(matrix.requirements), range("R", 12));
assert.deepEqual(Object.keys(matrix.performance), range("P", 7));
assert.deepEqual(Object.keys(matrix.milestones), range("M", 7, 0, 1));
assert.deepEqual(
    matrix.faultGroups.flatMap((g) => g.slice(0, 3)),
    range("F", 30),
);
for (const [path, observed, pending] of Object.values(matrix.requirements)) {
    assert.ok(observed && pending && existsSync(join(root, path)), path);
}
for (const [, , , path, scope] of matrix.faultGroups) assert.ok(scope && existsSync(join(root, path)), path);
assert.ok(existsSync(join(root, matrix.environment.nativeSmoke)));
for (const key of ["source", "fixture", "sample", "report"]) {
    assert.ok(existsSync(join(root, matrix.linuxIdle[key])));
}
const daemon = idle();
assert.deepEqual(daemon, load("linux-idle.json"));
assert.equal(daemon.table.length, 3);
for (const r of daemon.table) {
    assert.ok(r.elapsedMs >= 1800000 && r.errors === 0 && r.emptyClaims > 0);
    assert.ok(r.cpuWithinTarget && r.memoryWithinTarget);
    assert.equal(r.systemUsedMiB.count, r.sampleCount);
    assert.deepEqual([r.supervisorPeakMiB, r.uiRssMiB, r.nodeRssMiB, r.browserRssMiB], [null, null, null, null]);
}
const measured = slots();
assert.deepEqual(measured, load("linux-slots.json"));
const capacity = matrix.linuxSlots.finalDatabase;
assert.equal(capacity.closedPassed, measured.attempts);
assert.equal(capacity.receipts, measured.receipts);
assert.equal(capacity.artifacts, measured.files);
assert.equal(capacity.releasedReservations, 4 * measured.attempts);
assert.equal(capacity.occupied, 0);
assert.equal(capacity.frozen, 0);
assert.deepEqual(
    measured.table.map((r) => r.observedInAllRounds),
    [true, true, true, false],
);
assert.ok(measured.restartMs.every((n) => n > 0 && n <= 10000));
for (const key of ["harness", "generator", "report", "replay"]) {
    assert.ok(existsSync(join(root, matrix.controlLoad[key])));
}
const control = controlLoad();
assert.deepEqual(control, load("linux-control.json"));
assert.deepEqual(
    control.map((s) => s.completed),
    [104, 1840, 6900, 9200, 0, 1840, 0],
);
assert.deepEqual(control[2].abort.statusCounts, { 409: 9 });
assert.equal(control[2].abort.peakConfirmed, 2000);
assert.equal(control[2].abort.round, 3);
assert.ok(control[2].rows.every((r) => r.overrunMs > 0));
const repeated = control[3];
const repeat = matrix.controlLoad.largeRepeat;
assert.ok(existsSync(join(root, repeat.sample)));
assert.equal(repeat.closed, repeated.completed);
assert.equal(repeat.receipts, repeated.completed);
assert.equal(repeat.completedCycles, repeated.rows.length);
assert.equal(repeat.sealedUploads * 4096, repeated.artifactBytes);
assert.equal(repeat.pools, 1 + 2 * repeated.workspaces + repeated.devices);
assert.deepEqual([repeat.occupied, repeat.frozen], [0, 0]);
assert.equal(repeated.artifactBytes, 8192000);
assert.equal(repeated.rows.length, 4);
assert.ok(
    repeated.rows.every((r) => r.scheduledRenewalsPerSecond < r.targetRenewalsPerSecond && !r.latencyWithinTargets),
);
const medium = matrix.controlLoad.mediumRepeat;
const fresh = control[5];
assert.ok(existsSync(join(root, medium.sample)));
assert.equal(fresh.devices, 200);
assert.equal(fresh.rows.length, 4);
assert.equal(fresh.completed, medium.closed);
assert.equal(fresh.completed, medium.receipts);
assert.equal(fresh.artifactBytes, medium.sealedUploads * 4096);
assert.equal(medium.pools, 1 + 2 * fresh.workspaces + fresh.devices);
assert.deepEqual([medium.occupied, medium.frozen], [0, 0]);
assert.ok(fresh.rows.every((r) => r.latencyWithinTargets && r.reconnectMs <= 30000));
const ramp = matrix.controlLoad.rampFailure;
const peak = control[4];
assert.ok(existsSync(join(root, ramp.sample)));
assert.equal(peak.devices, ramp.devices);
assert.equal(peak.abort.round, 0);
assert.equal(peak.abort.peakConfirmed, null);
assert.equal(peak.bytesPerCompletion, null);
assert.deepEqual(peak.abort.completedWindows, []);
assert.deepEqual(peak.abort.statusCounts, { 409: 1 });
assert.equal(peak.abort.ramp.heartbeatFailures, 1);
assert.equal(peak.abort.ramp.claims, ramp.running + ramp.activated);
assert.equal(peak.abort.ramp.activations, peak.abort.ramp.claims);
assert.equal(ramp.occupied, 4 * peak.abort.ramp.activations);
assert.equal(ramp.frozen, 0);
const second = control[6];
const retry = matrix.controlLoad.rampRepeat;
assert.ok(existsSync(join(root, retry.sample)));
assert.equal(second.devices, 5000);
assert.equal(second.abort.peakConfirmed, null);
assert.equal(second.abort.round, 0);
assert.deepEqual(second.abort.completedWindows, []);
assert.deepEqual(second.abort.statusCounts, { 409: 10 });
assert.equal(second.abort.ramp.heartbeatFailures, 10);
assert.equal(second.abort.ramp.activations, retry.running + retry.activated + retry.stopping);
assert.equal(second.abort.ramp.claims, second.abort.ramp.activations);
assert.equal(second.completed, retry.receipts);
assert.equal(second.bytesPerCompletion, null);
assert.equal(retry.heldReservations, 4 * (retry.running + retry.activated));
assert.equal(retry.quarantinedReservations, 4 * retry.stopping);
assert.equal(retry.occupied, retry.heldReservations + retry.quarantinedReservations);
assert.equal(retry.frozen, 0);
const stopped = matrix.controlLoad.interrupted;
assert.equal(stopped.devices, control[2].devices);
assert.equal(stopped.completedCycles, control[2].rows.length);
assert.equal(stopped.heldReservations, 4 * stopped.heldAttempts);
assert.equal(stopped.closedAtShutdown + stopped.heldAttempts + stopped.settling, 9200);
const connections = matrix.connections;
for (const key of [
    "control",
    "sources",
    "metrics",
    "https",
    "delivery",
    "model",
    "recording",
    "agent",
    "liveAgent",
    "ipc",
    "desktop",
]) {
    assert.ok(existsSync(join(root, connections[key])));
}
const limits = readFileSync(join(root, connections.control), "utf8");
assert.ok(limits.includes(connections.configuration));
for (const [lane, limit] of Object.entries(connections.defaults)) {
    assert.ok(limits.includes(lane + ": " + limit + ","));
}
assert.equal(
    Object.values(connections.defaults).reduce((sum, n) => sum + n, 0),
    24,
);
const sources = matrix.dataSources;
for (const key of [
    "implementation",
    "sharedAssertions",
    "https",
    "postgres",
    "mongo",
    "oracle",
    "offlineInstaller",
    "canonicalJson",
])
    assert.ok(existsSync(join(root, sources[key])));
assert.match(sources.installerSha256, /^[0-9a-f]{64}$/);
assert.ok(readFileSync(join(root, sources.offlineInstaller), "utf8").includes(sources.installerSha256));
const oauth = matrix.employeeOAuth;
for (const path of [oauth.implementation, oauth.test, oauth.contract]) assert.ok(existsSync(join(root, path)));
const spec = JSON.parse(readFileSync(join(root, oauth.contract), "utf8"));
const agentFile = spec.paths["/api/v1/workspaces/{wid}/agent/sessions/{id}/turns/{turnId}/attachments/{attachmentId}"];
assert.equal(agentFile.get.responses[200].content["application/octet-stream"].schema.format, "binary");
assert.ok(existsSync(join(root, "tests/integration/server/assistant-files.mjs")));
for (const key of ["api", "domain", "stdio", "integration", "browser"]) {
    assert.ok(existsSync(join(root, matrix.mcpReview[key])));
}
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
for (const key of ["api", "domain", "integration", "browser"]) assert.ok(existsSync(join(root, matrix.manual[key])));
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
for (const key of ["api", "queries", "integration", "browser"]) assert.ok(existsSync(join(root, matrix.defects[key])));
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
for (const key of ["api", "integration", "browser"]) assert.ok(existsSync(join(root, matrix.dashboard[key])));
assert.deepEqual(
    spec.paths["/api/v1/workspaces/{wid}/quality/dashboard"].get.parameters.find((p) => p.name === "period").schema
        .enum,
    ["24H", "7D", "30D", "12M", "ALL"],
);
{
    for (const key of ["api", "projection", "page", "preflight", "integration", "expiry", "browser"])
        assert.ok(existsSync(join(root, matrix.temporaryTables[key])));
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
    for (const key of ["api", "integration", "browser"]) assert.ok(existsSync(join(root, matrix.datasetCopies[key])));
    const copy = spec.paths["/api/v1/workspaces/{wid}/resources/dataset-copies"];
    assert.ok(copy.get.parameters.find((p) => p.name === "sourceWorkspaceId" && p.required));
    const schema = copy.post.requestBody.content["application/json"].schema;
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, ["sourceWorkspaceId", "sourceDatasetVersionId", "key", "name"]);
    assert.ok(copy.post.responses[201]);
}
{
    for (const key of ["api", "permissions", "wire", "signing", "mapping", "integration", "browser"])
        assert.ok(existsSync(join(root, matrix.httpPreviews[key])));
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
    for (const key of ["connections", "observations", "drivers", "browser", "integration"])
        assert.ok(existsSync(join(root, matrix.databaseObservations[key])));
    const base = "/api/v1/workspaces/{wid}/";
    const endpoint = base + "quality/evidence-connections";
    const create = spec.paths[endpoint].post.requestBody.content["application/json"].schema;
    assert.equal(create.properties.secret.writeOnly, true);
    assert.ok(create.required.includes("secret"));
    assert.equal(create.properties.kind.const, "DATABASE");
    assert.ok(
        spec.paths[endpoint + "/{id}"].put.requestBody.content["application/json"].schema.required.includes("revision"),
    );
    const verify = spec.paths[base + "runs/{id}/database-evidence/verify-v2"].post;
    assert.match(verify.requestBody.content["application/json"].schema.$ref, /DatabaseEvidenceVerifyV2$/);
    assert.match(verify.responses[200].content["application/json"].schema.$ref, /DatabaseEvidenceSnapshot$/);
}
{
    const source = matrix.dynamicHttp;
    for (const key of ["service", "agent", "supervisor", "worker", "sdk", "integration", "browser"])
        assert.ok(existsSync(join(root, source[key])));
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
    assert.equal(metadata.properties.policy.const, source.policy);
    assert.equal(metadata.properties.replayable.const, false);
    assert.ok(metadata.required.includes("responseSha256"));
    assert.ok(!metadata.properties.rows);
}
const reports = matrix.reports;
const ciPath = "/api/v1/workspaces/{wid}/runs/{id}/";
assert.ok(spec.paths[ciPath + "ci-report"].get.responses[200].content["application/json"]);
assert.ok(spec.paths[ciPath + "junit"].get.responses[200].content["application/xml"]);
assert.ok(spec.paths[ciPath + "junit"].get.responses[409]);
for (const key of [
    "console",
    "timeline",
    "ci",
    "ciTest",
    "browser",
    "pageTest",
    "cli",
    "download",
    "limits",
    "video",
    "localCleanup",
    "cleanupMigration",
    "videoTest",
    "captureBudget",
    "retention",
    "interruption",
    "visibility",
])
    assert.ok(existsSync(join(root, reports[key])));
assert.deepEqual(reports.events, [100, 2, 2]);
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
const external = matrix.externalEvidence;
assert.match(external.revision, /^[0-9a-f]{40}$/);
for (const path of [
    external.relay,
    external.fixture,
    external.source,
    external.repair,
    external.repairTest,
    external.migration,
    matrix.schemaUpgrade.drift,
    matrix.schemaUpgrade.inventory,
]) {
    assert.ok(existsSync(join(root, path)), path);
}
for (const key of ["query", "test", "browser", "desktopIngest"])
    assert.ok(existsSync(join(root, matrix.auditViews[key])));
for (const base of ["admin", "workspaces/{wid}"]) {
    for (const suffix of ["", "/options"]) {
        const read = spec.paths["/api/v1/" + base + "/audit" + suffix].get;
        const fields = read.parameters.filter((p) => p.in === "query").map((p) => p.name);
        assert.equal(fields.includes("workspaceId"), base === "admin");
        assert.ok(fields.includes(suffix ? "field" : "period"));
    }
}
for (const key of ["source", "inbox", "model", "plan", "browser"])
    assert.ok(existsSync(join(root, matrix.notifications[key])));
const notices = "/api/v1/notifications";
assert.ok(spec.paths[notices].get);
for (const suffix of ["/{id}/read", "/{id}/accept", "/read-all", "/agent-seen", "/stream"]) {
    const operation = spec.paths[notices + suffix].post;
    assert.deepEqual(operation.security, [{ bearer: [] }, { cookie: [], csrf: [] }]);
    assert.equal(operation.requestBody.content["application/json"].schema.additionalProperties, false);
}
assert.ok(spec.paths[notices + "/stream"].post.responses["200"].content["text/event-stream"]);
for (const key of ["source", "directory", "recovery", "browser"])
    assert.ok(existsSync(join(root, matrix.employees[key])));
for (const key of ["source", "test"]) assert.ok(existsSync(join(root, matrix.firstAdministrator[key])));
const setupApi = spec.paths["/api/v1/setup"];
assert.deepEqual(setupApi.post.security, [{ setupCookie: [], csrf: [] }]);
assert.equal(
    setupApi.post.requestBody.content["application/json"].schema.properties.installationSecret.writeOnly,
    true,
);
assert.ok(setupApi.post.responses["201"]);
for (const key of ["test", "source", "mail", "web"])
    assert.ok(existsSync(join(root, matrix.workspaceInvitations[key])));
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
for (const path of [matrix.memberRoles.source, matrix.memberRoles.test]) assert.ok(existsSync(join(root, path)));
for (const key of ["source", "test", "browser"]) assert.ok(existsSync(join(root, matrix.rolePolicy[key])));
for (const key of ["source", "cli", "test", "browser"])
    assert.ok(existsSync(join(root, matrix.deploymentAccounts[key])));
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
const sessions = matrix.accountSessions;
for (const key of ["server", "test", "csrf", "browser"]) assert.ok(existsSync(join(root, sessions[key])));
for (const [verb, path] of [
    ["get", "sessions"],
    ["delete", "sessions/{id}"],
    ["post", "sessions/revoke"],
    ["post", "password"],
]) {
    const operation = spec.paths["/api/v1/account/" + path][verb];
    assert.deepEqual(operation.security, [{ bearer: [] }, { cookie: [], ...(verb === "get" ? {} : { csrf: [] }) }]);
}
const schema = matrix.schemaUpgrade;
for (const path of [
    schema.keyMigration,
    schema.auditMigration,
    schema.notificationsMigration,
    schema.employeesMigration,
    schema.memberRolesMigration,
    schema.rolePolicyMigration,
    schema.serviceAccountsMigration,
    schema.deviceCredentialsMigration,
    schema.requirementDocumentsMigration,
    schema.resourceDraftsMigration,
    schema.resourceVersionsMigration,
    schema.fixtureBindingsMigration,
    schema.consolePlansMigration,
    schema.executionTokensMigration,
    schema.manualSourcesMigration,
    schema.defectDetailsMigration,
    schema.editorQueriesMigration,
    schema.httpPreviewMigration,
    schema.databaseObservationMigration,
    schema.datasetReadMigration,
    schema.workspaceProviderMigration,
    schema.assistantMigration,
    schema.approvalMigration,
    schema.offlineMigration,
    schema.transferMigration,
    schema.trialMigration,
    schema.isolationMigration,
    schema.executionBindingsMigration,
    schema.migration,
    schema.rotationTest,
    schema.organization,
    schema.clientAudit,
    schema.clientAuditTest,
    schema.workspaceTest,
    schema.workspaceWeb,
    schema.reviewMigration,
    schema.workspaceMigration,
    schema.review,
    schema.reviewTest,
    schema.generation,
    schema.generationTest,
])
    assert.ok(existsSync(join(root, path)));
assert.equal(schema.version, 36);
assert.equal(schema.columns, 1239);
const manifest = readFileSync(join(root, "crates/server/control/src/maintenance.rs"), "utf8");
assert.ok(manifest.includes("const MIGRATIONS: [(i64, &str); " + schema.version + "]"));
for (const migration of [
    schema.workspaceMigration,
    schema.reviewMigration,
    schema.generationMigration,
    schema.keyMigration,
    schema.auditMigration,
    schema.notificationsMigration,
    schema.employeesMigration,
    schema.memberRolesMigration,
    schema.rolePolicyMigration,
    schema.serviceAccountsMigration,
    schema.deviceCredentialsMigration,
    schema.requirementDocumentsMigration,
    schema.resourceDraftsMigration,
    schema.resourceVersionsMigration,
    schema.fixtureBindingsMigration,
    schema.consolePlansMigration,
    schema.executionTokensMigration,
    schema.manualSourcesMigration,
    schema.defectDetailsMigration,
    schema.editorQueriesMigration,
    schema.httpPreviewMigration,
    schema.databaseObservationMigration,
    schema.datasetReadMigration,
    schema.workspaceProviderMigration,
    schema.assistantMigration,
    schema.approvalMigration,
    schema.offlineMigration,
    schema.transferMigration,
    schema.trialMigration,
    schema.isolationMigration,
    schema.executionBindingsMigration,
    schema.migration,
]) {
    assert.ok(manifest.includes(migration));
    assert.ok(readFileSync(join(root, schema.script), "utf8").includes(migration));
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
assert.match(schema.inventorySha256, /^[0-9a-f]{64}$/);
assert.ok(
    readFileSync(join(root, "crates/server/control/src/maintenance.rs"), "utf8").includes(schema.inventorySha256),
);
assert.deepEqual([external.receipts, external.attachments, external.hashesVerified, external.published], [2, 2, 2, 2]);
const editor = matrix.recordingEditor;
for (const path of [
    editor.migration,
    editor.store,
    editor.selectors,
    editor.bridge,
    editor.webview,
    editor.probe,
    editor.observer,
    editor.isolated,
    editor.chromium,
]) {
    assert.ok(existsSync(join(root, path)), path);
}
assert.deepEqual(editor.actors, ["EDITOR", "VIEWER", "ADMIN"]);
assert.equal(editor.orderedWrites, 3);
assert.equal(editor.rejectedViewerOperations, 2);
assert.equal(editor.conflicts, 1);
const localReports = matrix.localReports;
for (const key of [
    "wire",
    "read",
    "pool",
    "webview",
    "native",
    "inventory",
    "save",
    "stop",
    "restart",
    "enrollment",
    "enrollmentTest",
    "enrollmentProbe",
    "enrollmentPolicy",
    "reattach",
    "reattachProbe",
    "sampler",
    "cgroup",
    "sandbox",
    "guest",
    "isolationPolicy",
    "delegation",
    "launcher",
    "preview",
    "trace",
]) {
    assert.ok(existsSync(join(root, localReports[key])), key);
}
const offline = matrix.offlinePackages;
for (const file of [offline.server, offline.agent, offline.test, offline.cursor, offline.upload, offline.contract])
    assert.ok(existsSync(join(root, file)), file);
const packages = spec.paths["/api/v1/workspaces/{wid}/offline-packages"].post;
assert.equal(
    packages.requestBody.content["application/json"].schema.properties.validSeconds.maximum,
    offline.maxValiditySeconds,
);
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
const nativeCloud = matrix.desktopCloud;
for (const path of [
    nativeCloud.host,
    nativeCloud.bridge,
    nativeCloud.fixture,
    nativeCloud.probe,
    nativeCloud.connection,
    nativeCloud.connectionProbe,
]) {
    assert.ok(existsSync(join(root, path)), path);
}
assert.deepEqual([nativeCloud.requestLimit, nativeCloud.streamLimit, nativeCloud.bulkLimit], [8, 4, 2]);
const admitted = readFileSync(join(root, nativeCloud.operations), "utf8").split("const ALLOWED:")[1].split("];")[0];
assert.equal(admitted.match(/"[A-Za-z0-9]+"/g).length, nativeCloud.admitted);
const logs = matrix.diagnostics;
assert.deepEqual(Object.keys(logs.checks), range("LOG", 4));
for (const path of [logs.baseline, logs.fixture, logs.source, logs.web, logs.native, logs.agent]) {
    assert.ok(existsSync(join(root, path)), path);
}
assert.equal(logs.parallelRequests, 12);
assert.equal(logs.serverPairs, logs.parallelRequests);
assert.equal(logs.browserConsoleProbes, 6);
assert.equal(logs.rendererConsoleProbes, 6);
assert.ok(logs.nativeHttpRecords >= 2);
assert.equal(kits.revision, matrix.revision);
const lifecycle = matrix.installation;
for (const file of [
    lifecycle.script,
    lifecycle.manager,
    lifecycle.upgradeTest,
    lifecycle.nativeCandidates,
    lifecycle.nativeInventory,
    ...lifecycle.userAgent,
    lifecycle.preparation,
    lifecycle.controlBackup,
    lifecycle.workflow,
])
    assert.ok(existsSync(join(root, file)), file);
assert.deepEqual(lifecycle.installed.toSorted(), Object.keys(kits.products).sort());
assert.equal(lifecycle.removed, lifecycle.installed.length);
assert.equal(lifecycle.externalFilesRetained, lifecycle.installed.length);
assert.equal(lifecycle.runningRemovalDenied, true);
for (const name of [
    "script",
    "browser",
    "control",
    "pool",
    "accounting",
    "review",
    "history",
    "context",
    "journey",
    "editor",
    "assistant",
    "stream",
    "tasks",
    "approval",
    "approvalTest",
    "assistantTest",
    "taskTest",
    "chat",
]) {
    const file = matrix.workspaceModels[name];
    assert.ok(existsSync(join(root, file)), file);
}
const stream = matrix.modelStream;
assert.ok(existsSync(join(root, stream.script)));
assert.equal(stream.calls, 2);
assert.deepEqual(stream.states, ["INCOMPLETE", "INCOMPLETE"]);
assert.deepEqual(stream.savedEvents, [2, 2]);
assert.equal(stream.reported[0], null);
assert.ok(stream.reported[1] > 0 && stream.reported[1] < stream.reserved[1]);
assert.deepEqual(
    stream.charged,
    stream.reserved.map((amount, i) => stream.reported[i] ?? amount),
);
assert.equal(
    stream.spent,
    stream.charged.reduce((total, n) => total + n, 0),
);
assert.equal(stream.remainingReservation, 0);
const upload = matrix.resumableUpload;
const drafts = matrix.resourceDrafts;
const resourcePath = "/api/v1/workspaces/{wid}/resources";
const createDraft = spec.paths[resourcePath].post;
assert.ok(createDraft.responses[201]);
assert.deepEqual(createDraft.requestBody.content["application/json"].schema.properties.kind.enum, drafts.kinds);
const draftRoute = spec.paths[resourcePath + "/{id}/draft"];
for (const input of [
    createDraft.requestBody,
    draftRoute.put.requestBody,
    draftRoute.get.responses[200],
    draftRoute.put.responses[200],
]) {
    const schema = input.content["application/json"].schema;
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.properties.content.$ref, "../../../" + drafts.schema + "#/$defs/ResourceDocumentV1");
}
const draftSchema = JSON.parse(readFileSync(join(root, drafts.schema), "utf8")).$defs;
assert.ok(draftSchema.ResourceDocumentV1);
assert.deepEqual(draftSchema.Key, createDraft.requestBody.content["application/json"].schema.properties.key);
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
const docs = matrix.documentImport;
for (const path of [
    upload.script,
    upload.agentTest,
    docs.http,
    docs.unit,
    docs.console,
    docs.api,
    drafts.console,
    drafts.api,
    drafts.validator,
    drafts.compiler,
    drafts.publisher,
    drafts.identity,
    drafts.identityConsole,
    drafts.execution,
    drafts.runtime,
    drafts.runtimeTest,
    drafts.suspension,
    drafts.consolePlans,
    drafts.planTokens,
    drafts.planBrowser,
    drafts.workerContract,
    drafts.suite,
    drafts.snapshot,
    drafts.sources,
    matrix.schemaUpgrade.script,
]) {
    assert.ok(existsSync(join(root, path)), path);
}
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
assert.match(docs.testsRevision, /^[0-9a-f]{40}$/);
assert.deepEqual(docs.formats, ["txt", "md", "docx", "xlsx", "xmind"]);
assert.equal(docs.perFormat * docs.formats.length, docs.locations);
assert.equal(docs.locations, 10000);
assert.equal(docs.overLimitRejected, 6);
assert.equal(docs.originalSourcesVerified, 6);
assert.equal(upload.largeFlag, "VERIQ_TEST_LARGE_UPLOAD=1");
assert.equal(upload.partBytes, 1024 ** 2);
assert.ok(upload.bytes > 32 * 1024 ** 2 && upload.bytes <= upload.limitBytes);
assert.equal(Math.ceil(upload.bytes / upload.partBytes), upload.parts);
assert.ok(upload.cleanupHours > upload.leaseWindowHours);
assert.equal(upload.stagingBefore, upload.parts);
assert.equal(upload.stagingAfter, 0);
assert.ok(upload.downloadRehashed);
assert.equal(upload.confirmedFiles, matrix.journey.storedArtifacts);
assert.match(kits.revision, /^[0-9a-f]{40}$/);
const recovery = matrix.recovery;
for (const path of [recovery.script, recovery.tool, recovery.pool]) assert.ok(existsSync(join(root, path)));
assert.ok(recovery.wrongPairRejectedBeforeCreate);
assert.ok(recovery.binlogFiles >= 2 && recovery.rowChanges >= 2);
assert.ok(recovery.verifiedBytes > 0 && recovery.verifiedObjects > 0);
assert.ok(recovery.poolsFrozen > 0 && recovery.occupied === 0);
assert.equal(recovery.receipts + 1, recovery.attempts);
const journey = matrix.journey;
assert.equal(
    journey.receipts + journey.externalShutdownReviews,
    journey.browser.length + journey.controlFixtures.length,
);
assert.equal(journey.slotsFlag, "VERIQ_TEST_DEVICE_SLOTS=2");
assert.ok(existsSync(join(root, journey.crashScript)));
assert.deepEqual(journey.browser.slice(-3), ["ERROR", "PASSED", "PASSED"]);
assert.equal(journey.occupiedAfterSettlement, 0);
assert.equal(journey.frozenAfterSettlement, 0);
assert.ok(journey.survivingApiVerifiedTrace);
for (const [slots, runs] of Object.entries(probe.slots)) {
    assert.equal(runs.length, 4);
    for (const [i, run] of runs.entries()) {
        assert.equal(run.cold, i === 0);
        assert.equal(run.peak, Number(slots));
        assert.equal(run.successes, probe.tasksPerRound);
        assert.equal(run.failureRate, 0);
        for (const [metric, route, rank, target] of [
            ["claimP95", "claim", "p95", 200],
            ["queryP95", "query", "p95", 200],
            ["heartbeatP99", "heartbeat", "p99", 500],
        ]) {
            const measurements = run.requestTimesMs[route];
            assert.equal(run.withinTargets[metric], measurements === null ? null : measurements[rank] <= target);
        }
    }
}
assert.ok(existsSync(join(root, journey.inboxCursorReplay)));
assert.ok(existsSync(join(root, journey.dependencyOutage)));
for (const sample of [probe.idleOptimized.before, probe.idleOptimized.after]) {
    assert.equal(sample.peakActive, 0);
    assert.ok(sample.elapsedMs >= 60000);
    assert.ok(sample.agentOneCorePercent >= 0 && sample.agentRssMiB.count >= 60);
    assert.ok(sample.agentRssMiB.max >= sample.agentRssMiB.p99);
}
assert.equal(probe.optimizedSoak.completed, probe.optimizedSoak.checked);
assert.equal(probe.optimizedSoak.soak.fullDuration, probe.optimizedSoak.soak.elapsedMs >= 168 * 3600000);
assert.equal(probe.shortSoak.completed, probe.shortSoak.verifiedReceipts);
assert.equal(probe.shortSoak.fullDuration, probe.shortSoak.elapsedMs >= 168 * 3600000);
assert.equal(probe.statusQueryAfterRestartMs.after.length, 3);
assert.ok(probe.statusQueryAfterRestartMs.after.every((ms) => ms > 0 && ms <= 10000));
assert.equal(kits.publicRelease, false);
assert.deepEqual(Object.keys(kits.products).sort(), ["cli", "desktop", "runtime", "server"]);
const [directory, publicKey] = process.argv.slice(2);
assert.equal(Boolean(directory), Boolean(publicKey), "Provide both archive directory and trusted public key");
for (const info of Object.values(kits.products)) {
    assert.match(info.sha256, /^[a-f0-9]{64}$/);
    if (!directory) continue;
    const archive = join(directory, info.file);
    assert.equal(info.file, basename(info.file));
    assert.equal(statSync(archive).size, info.bytes);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    assert.equal(hash.digest("hex"), info.sha256);
    const checksum = readFileSync(archive + ".sha256");
    assert.equal(checksum.toString(), info.sha256 + "  " + info.file + "\n");
    assert.ok(verify(null, checksum, readFileSync(publicKey), readFileSync(archive + ".sig")));
    console.log("Signature and digest matched", info.file);
}
console.log("Evidence inventory checked for", matrix.revision, "Release status", matrix.release);
