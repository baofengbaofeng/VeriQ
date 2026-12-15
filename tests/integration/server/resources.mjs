import { strict as assert } from "node:assert";
import { randomUUID, createHash } from "node:crypto";
const [a, b] = [process.env.VERIQ_A, process.env.VERIQ_B];
assert(a && b && a !== b);
const instance = randomUUID();
const call = async (base, path, token, body, status = 200, headers = {}) => {
    const r = await fetch(base + "/api/v1/" + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            "x-veriq-instance": instance,
            ...(token ? { authorization: "Bearer " + token } : {}),
            "content-type": "application/json",
            ...headers,
        },
        body: JSON.stringify(body),
    });
    const raw = await r.text();
    assert.equal(r.status, status, path + " " + r.status + " " + (r.ok ? "" : raw.slice(0, 200)));
    return raw ? JSON.parse(raw) : null;
};
const session = await call(a, "login", null, {
    email: "admin@example.test",
    password: process.env.VERIQ_ADMIN_PASSWORD,
});
const { token } = session,
    ws = (await call(a, "workspaces", token, { requestId: randomUUID(), name: "Drafts " + randomUUID() })).workspaceId,
    root = "workspaces/" + ws + "/resources";
const key = "demo_" + randomUUID(),
    kind = "CASE";
const content = {
    kind,
    document: {
        schemaVersion: "1.0",
        title: "Read",
        caseKey: key,
        roleKey: "reader",
        kind: "READ",
        catalogVersionId: "00000000-0000-4000-8000-000000000000",
        steps: [{ id: "open", action: "goto", path: "/" }],
    },
};
const data = { kind, name: "Draft", key, content, clientDraftId: randomUUID() };
const list = (query = "") => call(b, root + "?kind=CASE" + query, token);
assert.equal((await list()).total, 0);
for (const changes of [
    { name: " " },
    { key: " bad" },
    { kind: "SUITE" },
    { status: "PUBLISHED" },
    { clientDraftId: "bad" },
    { clientDraftId: null },
    { content: { kind, document: {} } },
    { content: { ...content, extra: true } },
    { content: { kind, document: { ...content.document, steps: [{ action: "invalid" }] } } },
])
    await call(a, root, token, { ...data, ...changes }, 422);
assert.equal((await list()).total, 0);
const [resource, duplicate] = await Promise.all([a, b].map((host) => call(host, root, token, data, 201)));
assert.deepEqual(resource, duplicate);
assert.equal(resource.status, "DRAFT");
assert.equal(resource.caseSummary.draftStepCount, 1);
assert.equal(resource.workspaceId, ws);
await call(b, root, token, { ...data, name: "Changed" }, 409);
await call(b, root, token, { ...data, clientDraftId: randomUUID() }, 409);
assert.equal((await list("&sort=updatedAt:desc,status:asc&status=DRAFT&q=Draft")).total, 1);
for (const query of ["&sort=bogus:asc", "&sort=status:asc,status:desc", "&size=-1", "&status=bad", "&unused=true"])
    await call(b, root + "?kind=CASE" + query, token, undefined, 422);
const detail = root + "/" + resource.id,
    draft = detail + "/draft";
assert.deepEqual(await call(a, detail, token), resource);
const saved = await call(b, draft, token);
assert.deepEqual(saved.content, content);
assert.equal(saved.revision, 1);
const canonical = (value) =>
    value && typeof value === "object"
        ? Array.isArray(value)
            ? value.map(canonical)
            : Object.fromEntries(
                  Object.keys(value)
                      .sort()
                      .map((k) => [k, canonical(value[k])]),
              )
        : value;
assert.equal(
    saved.documentHash,
    createHash("sha256")
        .update(JSON.stringify(canonical(content)))
        .digest("hex"),
);
const update = async (host, path, method, input, status, bearer = token) => {
    const reply = await fetch(host + "/api/v1/" + path, {
        method,
        body: JSON.stringify(input),
        headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
    });
    if (status) assert.equal(reply.status, status);
    return reply;
};
const modified = { kind, document: { ...content.document, title: "Changed" } };
const replacement = { content: modified, revision: 1 };
const results = await Promise.all([a, b].map((host) => update(host, draft, "PUT", replacement)));
assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
const after = await call(a, draft, token);
assert.equal(after.revision, 2);
assert.notEqual(after.documentHash, saved.documentHash);
assert.deepEqual(after.content, modified);
await update(a, draft, "PUT", { ...replacement, revision: 2, content: { kind, document: {} } }, 422);
assert.deepEqual(await call(b, draft, token), after);
const other = (await call(b, "workspaces", token, { requestId: randomUUID(), name: "Elsewhere " + randomUUID() }))
    .workspaceId;
await call(b, draft.replace(ws, other), token, undefined, 404);
const email = randomUUID() + "@example.test",
    password = randomUUID();
const grant = await call(a, "workspaces/" + ws + "/identity/invite", token, { email, role: "VIEWER" });
await call(b, "identity/accept-invite", null, { token: grant.token, password });
const viewer = (await call(a, "login", null, { email, password })).token;
await call(a, root, viewer, data, 403);
await update(b, draft, "PUT", replacement, 403, viewer);
await update(a, detail, "PATCH", { name: "Retired", archived: null }, 422);
await update(a, detail, "PATCH", { name: "Retired", archived: true }, 200);
assert.equal((await list("&excludeStatus=ARCHIVED")).total, 0);
assert.equal((await list("&status=ARCHIVED")).items[0].name, "Retired");
await update(b, draft, "PUT", { ...replacement, revision: 2 }, 409);
await update(a, detail, "PATCH", { name: "Restored", archived: false }, 200);
assert.deepEqual(await call(a, draft, token), after);
console.log("PASS typed editor draft validation, concurrent retries, isolation, conflicts, archive and restore");
const placeholder = "00000000-0000-4000-8000-000000000000";
const documentSamples = {
    ELEMENT_CATALOG: { elements: [{ key: "name", locator: { by: "veriqId", value: "name" } }] },
    ASSERTION: {
        assertions: [
            {
                id: "check",
                type: "ui",
                target: "name",
                operator: "visible",
                expected: true,
                severity: "BLOCK",
                expectedSource: "Human review",
            },
        ],
    },
    DATASET: {
        schemaVersion: "2.0",
        shape: "TABLE",
        fields: { name: { type: "string", required: true, nullable: false } },
        source: { kind: "STATIC", rows: [{ key: "row_1", values: { name: "Emmy" } }] },
    },
    FLOW: { steps: [{ id: "open", action: "goto", path: "/" }] },
    FIXTURE: {
        prepare: { method: "POST", path: "/prepare" },
        query: { method: "GET", path: "/query" },
        cleanup: { method: "POST", path: "/cleanup" },
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        ttlSeconds: 3600,
    },
    SUITE: { cases: [{ versionId: placeholder, browsers: ["chromium"] }] },
    ENVIRONMENT: {
        baseURL: "http://localhost:3000",
        apiBaseURL: "http://localhost:3000",
        allowedOrigins: ["http://localhost:3000"],
        locale: "zh-CN",
        timezone: "Asia/Shanghai",
        roles: [
            {
                roleKey: "reader",
                authAdapterVersionId: placeholder,
                secretRef: "business",
                secretVersionId: placeholder,
            },
        ],
    },
};
for (const [kind, model] of Object.entries(documentSamples)) {
    const content = { kind, document: { schemaVersion: "1.0", ...model } };
    const data = { content, kind, key: "example_" + randomUUID(), name: kind };
    const resource = await call(a, root, token, data, 201);
    assert.equal(resource.kind, kind);
    const stored = await call(b, root + "/" + resource.id + "/draft", token);
    assert.deepEqual(stored.content, content);
    if (kind === "DATASET") {
        assert.equal(resource.datasetSummary.entryCount, 1);
        content.document.source.rows[0].values.name = 1;
        await update(b, root + "/" + resource.id + "/draft", "PUT", { content, revision: 1 }, 422);
    }
}
assert.equal((await call(b, root + "?size=100", token)).total, 8);
console.log("PASS all eight editor document families and invalid table field type rejected");

const base = "workspaces/" + ws;
const catalogContent = {
    kind: "ELEMENT_CATALOG",
    document: { schemaVersion: "1.0", ...documentSamples.ELEMENT_CATALOG },
};
const catalog = await call(
    a,
    root,
    token,
    { kind: "ELEMENT_CATALOG", name: "First catalog", key: "elements_" + randomUUID(), content: catalogContent },
    201,
);
const catalogPath = root + "/" + catalog.id;
const versions = async (path) => call(a, path + "/versions?page=1&size=10", token);
assert.equal((await versions(catalogPath)).total, 0);
const preview = async (path) => call(b, path + "/validation-preview", token);
const validate = async (path, success = true) => {
    const p = await preview(path);
    const input = { revision: p.revision, sourceHash: p.sourceHash };
    await call(a, path + "/validate", token, { ...input, sourceHash: "0".repeat(64) }, 409);
    await call(b, path + "/validate", viewer, input, 403);
    let job = await call(a, path + "/validate", token, input, 202);
    assert.equal(job.kind, "VALIDATE");
    const jobPath = base + "/jobs/" + job.id;
    await call(b, jobPath.replace(ws, other), token, undefined, 404);
    for (let i = 0; i < 450 && job.state !== "FINISHED"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        job = await call(i % 2 ? a : b, jobPath, token);
    }
    assert.equal(job.state, "FINISHED");
    if (!success) {
        assert.equal(job.outcome, "FAILED");
        assert.ok(job.diagnostics.length);
        await call(b, jobPath + "/validation-receipt", token, undefined, 404);
        return;
    }
    assert.equal(job.outcome, "PASSED", JSON.stringify(job));
    const receipt = await call(b, jobPath + "/validation-receipt", token);
    assert.equal(receipt.sourceHash, p.sourceHash);
    assert.equal(receipt.serverCompilationId, job.id);
    assert.match(receipt.compiledBundleSha256, /^[0-9a-f]{64}$/);
    assert.equal(receipt.compilerTrust, "MANAGED");
    return { revision: p.revision, validationReceiptId: receipt.id };
};
const publish = async (path, proof) => {
    await call(a, path + "/publish", viewer, proof, 403);
    const [first, second] = await Promise.all([a, b].map((host) => call(host, path + "/publish", token, proof, 201)));
    assert.deepEqual(second, first);
    assert.deepEqual((await versions(path)).items[0], first);
    assert.deepEqual(await call(b, path + "/versions/" + first.id, token), first);
    assert.equal((await call(b, path, token)).latestVersionId, first.id);
    return first;
};
await call(b, detail + "/validation-preview", token, undefined, 422);
const catalogProof = await validate(catalogPath);
await call(b, detail + "/publish", token, { ...catalogProof, revision: 2 }, 409);
const firstVersion = await publish(catalogPath, catalogProof);
assert.equal(firstVersion.versionNo, 1);
assert.deepEqual(firstVersion.content, catalogContent);
const options = await call(b, base + "/resource-version-options?kind=ELEMENT_CATALOG", token);
assert.equal(options.total, 1);
assert.equal(options.items[0].id, firstVersion.id);
assert.deepEqual(await call(a, base + "/resource-version-options/" + firstVersion.id, token), options.items[0]);
const proposed = { kind, document: { ...modified.document, catalogVersionId: firstVersion.id } };
for (const v of [randomUUID(), resource.id]) {
    await update(
        b,
        draft,
        "PUT",
        { revision: 2, content: { kind, document: { ...proposed.document, catalogVersionId: v } } },
        422,
    );
}
await update(b, draft, "PUT", { revision: 2, content: proposed }, 200);
const proof = await validate(detail);
await update(
    a,
    draft,
    "PUT",
    { revision: 3, content: { kind, document: { ...proposed.document, title: "New title" } } },
    200,
);
await call(b, detail + "/publish", token, proof, 409);
assert.equal((await versions(detail)).total, 0);
const firstCase = await publish(detail, await validate(detail));
assert.equal(firstCase.versionNo, 1);
const generated = detail + "/versions/" + firstCase.id + "/compiled-source";
const manifest = await call(b, generated, token);
assert.ok(manifest.files.length >= 2);
const page = await call(a, generated + "/files?size=1&sort=sizeBytes:desc", token);
assert.equal(page.descriptorSha256, manifest.descriptorSha256);
assert.equal(page.items.length, 1);
assert.equal(page.total, manifest.files.length);
for (const file of manifest.files) {
    const path = "?path=" + encodeURIComponent(file.path);
    const bytes = await fetch(a + "/api/v1/" + generated + path, { headers: { authorization: "Bearer " + token } });
    assert.equal(bytes.status, 200);
    const raw = Buffer.from(await bytes.arrayBuffer());
    assert.equal(raw.byteLength, file.sizeBytes);
    assert.equal(createHash("sha256").update(raw).digest("hex"), file.sha256);
}
await call(b, generated + "?path=..%2Fsettings", token, undefined, 404);
await call(a, generated.replace(ws, other), token, undefined, 404);
await call(b, generated + "/files?sort=path:asc", token, undefined, 422);
console.log("PASS paginated compiled sources, digest-verified readback, exact member and workspace isolation");
assert.equal((await call(a, catalogPath + "/dependents", token)).items[0].id, resource.id);
assert.equal((await call(a, catalogPath, token)).catalogSummary.referenceCount, 1);
assert.equal((await call(a, detail, token)).caseSummary.hasUnpublishedChanges, false);
await update(
    a,
    draft,
    "PUT",
    {
        revision: 4,
        content: { kind, document: { ...proposed.document, steps: [{ id: "x", action: "click", target: "unknown" }] } },
    },
    200,
);
await validate(detail, false);
assert.equal((await versions(detail)).total, 1);
assert.deepEqual(await call(b, detail + "/versions/" + firstCase.id, token), firstCase);
console.log(
    "PASS managed editor compiler, snapshot dependencies, proof scoping, stale publish denial, immutable history and failed validation",
);
