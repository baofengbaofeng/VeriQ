import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");

// Validate wire formats and permissions directly against the public server contract.
const spec = JSON.parse(readFileSync(join(root, "contracts/openapi/v1/openapi.yaml"), "utf8"));
{
    const connections = spec.paths["/api/v1/workspaces/{wid}/resources/http-connections"];
    assert.deepEqual(Object.keys(connections), ["get"]);
    assert.deepEqual(connections.get.security, [{ bearer: [] }, { cookie: [] }]);
    const row = connections.get.responses[200].content["application/json"].schema.properties.items.items;
    assert.deepEqual(Object.keys(row.properties).sort(), ["environmentVersionId", "id"]);
    assert.equal(row.additionalProperties, false);
}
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
    const history = spec.paths[base + "runs/{id}/database-evidence"].get;
    const params = Object.fromEntries(history.parameters.map(({ name, schema }) => [name, schema]));
    assert.equal(params.page.default, 1);
    assert.equal(params.size.default, 25);
    assert.equal(params.size.maximum, 100);
    assert.match("outcome:desc,createdAt:asc", new RegExp(params.sort.pattern));
    assert.doesNotMatch("object:asc", new RegExp(params.sort.pattern));
    for (const key of ["page", "size", "total", "totalPages"])
        assert.ok(defs.DatabaseEvidencePage.required.includes(key));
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
        if (!suffix) {
            const expected = base === "admin" ? ["domain", "ui", "desktop"] : ["domain", "ui"];
            const params = Object.fromEntries(read.parameters.map(({ name, schema }) => [name, schema]));
            assert.deepEqual(params.source.enum, expected);
            assert.deepEqual(params.sources.items.enum, expected);
            assert.equal(params.sources.maxItems, expected.length);
            assert.equal(params.sources.uniqueItems, true);
        }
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
{
    const config = spec.paths["/api/v1/admin/config"];
    assert.deepEqual(config.get.security, [{ cookie: [] }]);
    for (const [name, values] of Object.entries({
        roles: ["api", "worker", "scheduler"],
        statuses: ["applied", "syncing", "failed", "offline"],
    })) {
        const filter = config.get.parameters.find((p) => p.name === name);
        assert.equal(filter.style, "form");
        assert.equal(filter.explode, false);
        assert.equal(filter.schema.uniqueItems, true);
        assert.equal(filter.schema.minItems, 1);
        assert.deepEqual(filter.schema.items.enum, values);
    }
    assert.deepEqual(config.post.security, [{ cookie: [], csrf: [] }]);
    const changes = config.post.requestBody.content["application/json"].schema.oneOf;
    const groups = config.get.parameters.find((p) => p.name === "group").schema.enum;
    assert.deepEqual([...groups].sort(), ["OAUTH", "SMTP"]);
    assert.ok(!config.get.parameters.some((p) => p.name === "days"));
    for (const variant of changes) {
        assert.equal(variant.additionalProperties, false);
        assert.deepEqual(variant.required.sort(), Object.keys(variant.properties).sort());
        const op = variant.properties.action.enum[0];
        const read = ["inspect", "probe"].includes(op);
        if (!read) {
            const { pattern, maxLength } = variant.properties.reason;
            assert.equal(maxLength, 320);
            const valid = new RegExp(pattern, "u");
            for (const reason of ["First\nSecond", "First\r\nSecond", "\n理由"]) assert.match(reason, valid);
            for (const reason of ["\n ", "a\tb", "a\rb", "a\u007f"]) assert.doesNotMatch(reason, valid);
        }
        for (const key of ["group", "action", "expectedRevision", ...(read ? [] : ["reason", "requestId"])]) {
            assert.ok(variant.required.includes(key));
        }
        const { group, action } = variant.properties;
        assert.ok(!action.enum.includes("migrate"));
        if (read) {
            assert.deepEqual(group.enum, groups);
        } else if (op === "configure" || op === "validate") {
            assert.ok(groups.includes(group.const));
            assert.equal(variant.properties.profile.writeOnly, true);
        } else {
            assert.deepEqual(group.enum, groups);
            if (action.enum.includes("draft")) assert.ok(!new RegExp(variant.properties.candidate.pattern).test("90"));
        }
    }
    const profiles = JSON.parse(
        readFileSync(join(root, "packages/contracts/schemas/controlled-profiles.json"), "utf8"),
    );
    const platform = JSON.parse(readFileSync(join(root, "packages/contracts/openapi/platform.yaml"), "utf8"));
    assert.deepEqual(Object.keys(profiles), groups);
    for (const [key, definition] of Object.entries(profiles)) {
        assert.deepEqual(platform.components.schemas["Controlled_" + key], definition);
        for (const op of ["configure", "validate"]) {
            const entry = changes.find(
                (v) => v.properties.action.enum.includes(op) && v.properties.group.const === key,
            );
            assert.deepEqual(entry.properties.profile, { ...definition, writeOnly: true });
        }
    }
    const otherDraft = changes.find((v) => v.properties.group.enum && v.properties.candidate);
    const pattern = new RegExp(otherDraft.properties.candidate.pattern);
    for (const value of ["disabled", "11111111-1111-4111-8111-111111111111"]) assert.ok(pattern.test(value));
    for (const value of ["0", "1", "90", "3650", "01", "3651", "9999", "1.5"]) assert.ok(!pattern.test(value));
    const row = config.get.responses[200].content["application/json"].schema.properties.items.items;
    assert.equal(row.additionalProperties, false);
    assert.ok(!config.get.parameters.some((p) => p.name === "source"));
    assert.ok(!Object.hasOwn(row.properties, "source"));
    const auth = profiles.SMTP.properties.transport.properties.auth;
    assert.deepEqual(auth.required, ["username", "password"]);
    assert.ok(!Object.hasOwn(auth.properties, "passwordEnv"));
    assert.ok(profiles.OAUTH.required.includes("introspectionSecret"));
    const listing = platform.paths["/api/v1/admin/config"].get;
    assert.deepEqual(listing.parameters, config.get.parameters);
    assert.deepEqual(listing.responses[200].content, config.get.responses[200].content);
    for (const key of ["sealed", "fingerprint", "password", "secret"]) assert.ok(!Object.hasOwn(row.properties, key));
}
const employeesApi = spec.paths["/api/v1/admin/users"];
{
    const platform = JSON.parse(readFileSync(join(root, "packages/contracts/openapi/platform.yaml"), "utf8"));
    const users = platform.paths["/api/v1/admin/users"].get;
    assert.equal(users.description, employeesApi.get.description);
    for (const status of [422, 503]) {
        assert.equal(users.responses[status].description, employeesApi.get.responses[status].description);
        assert.equal(
            employeesApi.get.responses[status].content["application/json"].schema.$ref,
            "#/components/schemas/Error",
        );
        assert.equal(
            users.responses[status].content["application/json"].schema.$ref,
            "#/components/schemas/ErrorEnvelope",
        );
    }
    const query = employeesApi.get.parameters.find((p) => p.name === "export");
    assert.equal(query?.schema.type, "boolean");
    assert.equal(query?.schema.default, false);
    assert.deepEqual(
        users.parameters.find((p) => p.name === "export"),
        query,
    );
    assert.notEqual(query.required, true);
    const page = employeesApi.get.responses[200].content["application/json"].schema;
    assert.equal(page.additionalProperties, false);
    const listing = platform.components.schemas.AdminUsersDTO.properties.items.items;
    const wire = page.properties.items.items;
    assert.equal(listing.additionalProperties, false);
    assert.deepEqual([...listing.required].sort(), [...wire.required].sort());
    const { membershipRevision, ...person } = listing.properties;
    assert.deepEqual(membershipRevision, wire.properties.membershipRevision);
    assert.deepEqual(person, platform.components.schemas.AdminUserDTO.properties);
    assert.ok(!Object.hasOwn(platform.components.schemas.AdminUserDTO.properties, "membershipRevision"));
    for (const field of ["exportScope", "exportPageDigests"]) {
        const contract = platform.components.schemas.AdminUsersDTO;
        assert.ok(!page.required.includes(field));
        assert.ok(!contract.required.includes(field));
        assert.deepEqual(page.properties[field], contract.properties[field]);
    }
    assert.equal(page.properties.exportScope.pattern, "^[0-9a-f]{64}$");
    assert.equal(page.properties.exportPageDigests.type, "array");
    assert.equal(page.properties.exportPageDigests.items.pattern, page.properties.exportScope.pattern);
}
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
{
    const platform = JSON.parse(readFileSync(join(root, "packages/contracts/openapi/platform.yaml"), "utf8"));
    for (const route of [
        "resources",
        "resources/{resourceId}/dependents",
        "resources/{resourceId}/versions",
        "requirement-documents",
        "requirement-documents/{documentId}/case-links",
        "resource-version-options",
    ]) {
        const control = "/api/v1/workspaces/{wid}/" + route.replace(/\{(?:resource|document)Id\}/, "{id}");
        const consumer = "/api/v1/workspaces/{workspaceId}/" + route;
        for (const params of [spec.paths[control].get.parameters, platform.paths[consumer].get.parameters]) {
            const search = params.filter((entry) => entry.in === "query" && entry.name === "q");
            assert.equal(search.length, 1, route);
            assert.notEqual(search[0].required, true, route);
            assert.deepEqual(search[0].schema, { type: "string", maxLength: 254 }, route);
            for (const [name, value] of Object.entries({ page: 1, size: 25 })) {
                const query = params.filter((entry) => entry.in === "query" && entry.name === name);
                const context = `${route} ${name}`;
                assert.equal(query.length, 1, context);
                assert.notEqual(query[0].required, true, context);
                assert.equal(query[0].schema.type, "integer", context);
                assert.equal(query[0].schema.default, value, context);
                assert.equal(query[0].schema.minimum, 1, context);
                const lastPage = route === "resources/{resourceId}/versions" ? 10_000_000 : 1_000_000;
                assert.equal(query[0].schema.maximum, name === "size" ? 100 : lastPage, context);
            }
        }
    }
    const references = spec.paths[resourcePath + "/{id}/dependents"].get.parameters;
    const input = platform.paths["/api/v1/workspaces/{workspaceId}/resources/{resourceId}/dependents"].get.parameters;
    const parameter = (entries, name) => entries.find((item) => item.in === "query" && item.name === name);
    const history = resourcePath + "/{id}/versions";
    assert.equal(parameter(spec.paths[history + "/{versionId}"].get.parameters, "q"), undefined);
    for (const name of ["sort", "kinds"]) {
        assert.deepEqual(parameter(references, name), parameter(input, name));
    }
    const sort = new RegExp(parameter(references, "sort").schema.pattern);
    for (const valid of ["kind:asc", "status:asc,kind:desc,createdAt:asc", "updatedAt:asc,version:desc"]) {
        assert.match(valid, sort);
    }
    for (const invalid of ["name:asc", "kind:random", "kind:asc,"]) assert.doesNotMatch(invalid, sort);
    const kinds = new RegExp(parameter(references, "kinds").schema.pattern);
    assert.match("CASE,FLOW", kinds);
    for (const invalid of ["", "CASE,", "FLOW,missing"]) assert.doesNotMatch(invalid, kinds);
    const directory = spec.paths[resourcePath].get.parameters;
    assert.equal(parameter(directory, "kinds"), undefined);
    assert.doesNotMatch("kind:asc", new RegExp(parameter(directory, "sort").schema.pattern));
}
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
assert.ok(
    !Object.hasOwn(draftRoute.put.requestBody.content["application/json"].schema.properties, "httpDatasetMaxPages"),
);
for (const method of ["get", "put"]) {
    const response = draftRoute[method].responses[200].content["application/json"].schema;
    assert.ok(!Object.hasOwn(response.properties, "httpDatasetMaxPages"));
    assert.ok(!response.required.includes("httpDatasetMaxPages"));
}
const draftSchema = JSON.parse(readFileSync(join(root, draftSchemaPath), "utf8")).$defs;
assert.ok(draftSchema.ResourceDocumentV1);
const formats = spec.paths[resourcePath].get.parameters.find((entry) => entry.name === "datasetFormats");
assert.equal(formats.in, "query");
assert.equal(formats.style, "form");
assert.equal(formats.explode, false);
assert.deepEqual(formats.schema, {
    type: "array",
    uniqueItems: true,
    minItems: 1,
    maxItems: 4,
    items: { type: "string", enum: draftSchema.DatasetSummary.properties.format.enum },
});
for (const name of ["assertionTypes", "severities"]) {
    const filter = spec.paths[resourcePath].get.parameters.find((entry) => entry.name === name);
    const summary = draftSchema.AssertionSummary.properties[name];
    assert.equal(filter.in, "query");
    assert.equal(filter.required, false);
    assert.equal(filter.style, "form");
    assert.equal(filter.explode, false);
    assert.deepEqual(filter.schema, { ...summary, maxItems: summary.items.enum.length });
}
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
const stepUpload = operation("step-files");
assert.equal(stepUpload.additionalProperties, false);
assert.deepEqual(stepUpload.required, ["name", "mediaType", "uploadId", "sha256"]);
const triggerFiles = operation("execution-plans/{id}/trigger");
assert.deepEqual(triggerFiles.dependentRequired.fileOverrides, ["revision"]);
assert.equal(triggerFiles.properties.fileOverrides.maxItems, 10);
assert.deepEqual(triggerFiles.properties.fileOverrides.items.required, ["defaultId", "versionId"]);
const partRead = spec.paths["/api/v1/runtime/attempts/{id}/step-files"].post;
assert.deepEqual(partRead.security, spec.paths["/api/v1/runtime/attempts/{id}/datasets"].post.security);
assert.deepEqual(partRead.requestBody.content["application/json"].schema.required, [
    "sessionEpoch",
    "leaseToken",
    "fencingToken",
    "versionId",
    "part",
]);
const suiteFilter = spec.paths[plansPath].get.parameters.find((p) => p.name === "suiteResourceId");
assert.equal(suiteFilter?.in, "query");
assert.equal(suiteFilter.required, false);
assert.equal(suiteFilter.schema.format, "uuid");
assert.ok(!spec.paths[plansPath + "/{id}/matrix-preview"].get.parameters.some((p) => p.name === "suiteResourceId"));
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

const library = "/api/v1/workspaces/{wid}/attachment-library";
for (const suffix of ["", "/{id}/versions", "/{id}/references"]) {
    const params = spec.paths[library + suffix].get.parameters;
    assert.equal(params.find((p) => p.name === "size").schema.maximum, 100);
    assert.equal(params.find((p) => p.name === "page").schema.default, 1);
}
assert.deepEqual(operation("attachment-library"), stepUpload);
assert.deepEqual(operation("attachment-library/{id}/versions"), stepUpload);
assert.ok(spec.paths[library + "/{id}/content"].get.responses[200].content["application/octet-stream"]);
assert.ok(spec.paths[library + "/{id}"].delete.security.some((s) => s.csrf));
