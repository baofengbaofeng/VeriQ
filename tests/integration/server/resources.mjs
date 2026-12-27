import { business, exercise } from "../runtime/managed-case.mjs";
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
const key = "DEMO_" + randomUUID().toUpperCase(),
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
    { name: "🌱".repeat(201) },
    { key: ".BAD" },
    { key: " bad" },
    { key: "lower_case", content: { ...content, document: { ...content.document, caseKey: "lower_case" } } },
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
await update(a, detail, "PATCH", { name: "🌱".repeat(201) }, 422);
assert.equal((await call(b, detail, token)).name, data.name);
assert.deepEqual(await call(b, draft, token), after);
await update(a, detail, "PATCH", { name: "Retired", archived: true }, 200);
assert.equal((await list("&excludeStatus=ARCHIVED")).total, 0);
assert.equal((await list("&status=ARCHIVED")).items[0].name, "Retired");
await update(b, draft, "PUT", { ...replacement, revision: 2 }, 409);
await update(a, detail, "PATCH", { name: "Restored", archived: false }, 200);
assert.deepEqual(await call(a, draft, token), after);
console.log("PASS typed editor draft validation, concurrent retries, isolation, conflicts, archive and restore");
const placeholder = "00000000-0000-4000-8000-000000000000";
const documentSamples = {
    ELEMENT_CATALOG: {
        elements: [
            { key: "name", locator: { by: "veriqId", value: "name" } },
            { key: "file", locator: { by: "veriqId", value: "file" } },
        ],
    },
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
    const data = { content, kind, key: "EXAMPLE_" + randomUUID().toUpperCase(), name: kind };
    const resource = await call(a, root, token, data, 201);
    assert.equal(resource.kind, kind);
    const stored = await call(b, root + "/" + resource.id + "/draft", token);
    assert.deepEqual(stored.content, content);
    if (kind === "ASSERTION") {
        const initial = resource.assertionSummary;
        assert.deepEqual(initial.assertionTypes, ["ui"]);
        assert.deepEqual(initial.severities, ["BLOCK"]);
        assert.equal(initial.parameterCount, 0);
        assert.equal(initial.assertionCount, 1);
        assert.equal(initial.referenceCount, 0);
        assert.equal(initial.latestVersionNo, undefined);
        assert.equal(initial.hasUnpublishedChanges, false);
        assert.ok(initial.lastModifiedBy.displayName);
        const changed = structuredClone(content);
        const [check] = model.assertions;
        changed.document.parameters = { amount: "number", code: "string" };
        changed.document.assertions = [
            { ...check, id: "notice", severity: "WARN" },
            check,
            {
                id: "path",
                type: "url",
                source: "page",
                operator: "contains",
                expected: "/orders",
                severity: "CONTINUE_FAIL",
                expectedSource: "Review",
            },
            { ...check, id: "second" },
        ];
        await update(a, root + "/" + resource.id + "/draft", "PUT", { content: changed, revision: 1 }, 200);
        const query = "?kind=ASSERTION&size=1&page=1&sort=updatedAt:desc&q=" + data.key;
        const page = await call(b, root + query, token);
        assert.equal(page.total, 1);
        const summary = page.items[0].assertionSummary;
        assert.deepEqual(summary, {
            ...initial,
            assertionCount: 4,
            parameterCount: 2,
            assertionTypes: ["ui", "url"],
            severities: ["BLOCK", "CONTINUE_FAIL", "WARN"],
            hasUnpublishedChanges: true,
            lastSavedAt: summary.lastSavedAt,
        });
        assert.ok(Number.isFinite(Date.parse(summary.lastSavedAt)));
        assert.equal((await call(a, root.replace(ws, other) + query, token)).total, 0);
        assert.equal(JSON.stringify(summary).includes("/orders"), false);
        const filtered = await call(
            b,
            root + query + "&assertionTypes=request,url&severities=WARN,BLOCK&status=DRAFT",
            token,
        );
        assert.deepEqual(filtered.items, page.items);
        assert.equal(filtered.total, 1);
        // The two categories describe the whole template, including different assertions in that template.
        assert.equal((await call(b, root + query + "&assertionTypes=url&severities=WARN", token)).total, 1);
        for (const filter of ["assertionTypes=duration,template", "assertionTypes=ui&status=PUBLISHED"]) {
            assert.equal((await call(a, root + query + "&" + filter, token)).total, 0);
        }
        for (const invalid of [
            "kind=ASSERTION&assertionTypes=",
            "kind=ASSERTION&assertionTypes=unknown",
            "kind=ASSERTION&assertionTypes=ui,ui",
            "kind=ASSERTION&severities=WARN,",
            "kind=ASSERTION&severities=INVALID",
            "kind=ASSERTION&severities=BLOCK&severities=WARN",
            "kind=FIXTURE&assertionTypes=url",
            "severities=BLOCK",
        ])
            await call(b, root + "?" + invalid, token, undefined, 422);
        assert.deepEqual((await call(b, root + query, token)).items, page.items);
    }
    if (kind === "FIXTURE") {
        const initial = resource.fixtureSummary;
        assert.equal(initial.ttlSeconds, 3600);
        assert.equal(initial.inputParameterCount, 0);
        assert.equal(initial.outputParameterCount, 0);
        assert.equal(initial.referenceCount, 0);
        assert.equal(initial.hasUnpublishedChanges, false);
        assert.equal(initial.latestVersionNo, undefined);
        assert.ok(initial.lastModifiedBy.displayName);
        const changed = structuredClone(content);
        changed.document.inputSchema.properties = {
            id: { type: "string" },
            metadata: { type: "object", properties: { nested: { type: "number" } } },
        };
        changed.document.outputSchema.properties = { ok: { type: "boolean" } };
        changed.document.ttlSeconds = 90;
        await update(a, root + "/" + resource.id + "/draft", "PUT", { content: changed, revision: 1 }, 200);
        const page = await call(b, root + "?kind=FIXTURE&size=1&page=1&sort=updatedAt:desc", token);
        assert.equal(page.total, 1);
        const summary = page.items[0].fixtureSummary;
        assert.deepEqual(summary, {
            ...initial,
            ttlSeconds: 90,
            inputParameterCount: 2,
            outputParameterCount: 1,
            hasUnpublishedChanges: true,
            lastSavedAt: summary.lastSavedAt,
        });
        assert.ok(Number.isFinite(Date.parse(summary.lastSavedAt)));
    }
    if (kind === "DATASET") {
        assert.equal(resource.datasetSummary.entryCount, 1);
        assert.equal(resource.datasetSummary.fieldCount, 1);
        assert.equal(resource.datasetSummary.referenceCount, 0);
        assert.equal(resource.datasetSummary.latestVersionNo, undefined);
        assert.ok(resource.datasetSummary.lastModifiedBy.displayName);
        const query = "?kind=DATASET&status=DRAFT&size=1&q=" + data.key;
        const formats = "&datasetFormats=STATIC_TABLE,HTTP_TABLE";
        assert.deepEqual((await call(b, root + query + formats, token)).items, [resource]);
        assert.equal((await call(b, root.replace(ws, other) + query + formats, token)).total, 0);
        assert.equal((await call(b, root + query + "&datasetFormats=STATIC_TREE,HTTP_TREE", token)).total, 0);
        for (const invalid of [
            "kind=DATASET&datasetFormats=",
            "kind=DATASET&datasetFormats=STATIC_TABLE,STATIC_TABLE",
            "kind=DATASET&datasetFormats=UNKNOWN",
            "kind=DATASET&datasetFormats=HTTP_TABLE&datasetFormats=STATIC_TREE",
            "kind=FIXTURE&datasetFormats=HTTP_TREE",
            "datasetFormats=HTTP_TABLE",
            "kind=DATASET&severities=WARN",
        ]) {
            await call(a, root + "?" + invalid, token, undefined, 422);
        }
        assert.deepEqual(await call(b, root + "/" + resource.id + "/draft", token), stored);
        const target = root + "/" + resource.id + "/draft";
        const fieldDraft = (field) => ({
            kind,
            document: {
                ...model,
                fields: { [field]: model.fields.name },
                source: { kind: "STATIC", rows: [{ key: "r".repeat(160), values: { [field]: "Emmy" } }] },
            },
        });
        const mistyped = structuredClone(content);
        mistyped.document.source.rows[0].values.name = 1;
        for (const invalid of [mistyped, fieldDraft("a".repeat(101)), fieldDraft("api_key")]) {
            await update(b, target, "PUT", { content: invalid, revision: 1 }, 422);
            assert.deepEqual(await call(a, target, token), stored);
        }
        const valid = fieldDraft("a".repeat(100));
        await update(a, target, "PUT", { content: valid, revision: 1 }, 200);
        assert.deepEqual((await call(b, target, token)).content, valid);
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
    {
        kind: "ELEMENT_CATALOG",
        name: "First catalog",
        key: "ELEMENTS_" + randomUUID().toUpperCase(),
        content: catalogContent,
    },
    201,
);
const catalogPath = root + "/" + catalog.id;
const versions = async (path) => call(a, path + "/versions?page=1&size=10", token);
assert.equal((await versions(catalogPath)).total, 0);
const preview = async (path) => call(b, path + "/validation-preview", token);
const validate = async (path, success = true, forTrial = false) => {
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
    if (forTrial) return job.id;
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
const same = await preview(catalogPath);
assert.equal(same.candidateVersionId, firstVersion.id);
assert.equal(same.documentHash, firstVersion.sha256);
const replacementProof = await validate(catalogPath);
assert.notEqual(replacementProof.validationReceiptId, catalogProof.validationReceiptId);
await call(a, catalogPath + "/publish", token, replacementProof, 409);
assert.deepEqual((await versions(catalogPath)).items, [firstVersion]);
assert.deepEqual(firstVersion.content, catalogContent);
const options = await call(b, base + "/resource-version-options?kind=ELEMENT_CATALOG", token);
assert.equal(options.total, 1);
assert.equal(options.items[0].id, firstVersion.id);
assert.equal(Object.hasOwn(options.items[0], "content"), false);
assert.deepEqual(await call(a, base + "/resource-version-options/" + firstVersion.id, token), {
    ...options.items[0],
    content: catalogContent,
});
const proposed = {
    kind,
    document: {
        ...modified.document,
        steps: [...modified.document.steps, { id: "click", action: "click", target: "name" }],
        catalogVersionId: firstVersion.id,
    },
};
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
const references = catalogPath + "/dependents";
const initialReferences = await call(a, references, token);
assert.equal(initialReferences.items[0].id, resource.id);
for (const input of [
    "kinds=",
    "kinds=CASE,",
    "kinds=CASE,CASE",
    "kinds=UNKNOWN",
    "kinds=CASE&kinds=FLOW",
    "kinds=CASE&kind=FLOW",
    "kinds=CASE&excludeKind=CASE",
    "sort=kind:asc,kind:desc",
    "sort=kind:ASC",
    "sort=name:asc",
]) {
    await call(b, references + "?" + input, token, undefined, 422);
}
for (const input of ["sort=kind:asc", "kinds=CASE"]) await call(b, root + "?" + input, token, undefined, 422);
assert.deepEqual(await call(b, references, token), initialReferences);
const multi = "?kinds=CASE,FLOW&sort=kind:asc,status:desc,createdAt:asc&size=1";
assert.equal((await call(b, references + multi, token)).items[0].id, resource.id);
const beyond = await call(a, references + multi + "&page=2", token);
assert.equal(beyond.total, 1);
assert.deepEqual(beyond.items, []);
assert.equal((await call(a, references + "?kinds=FLOW&sort=kind:desc", token)).total, 0);
await call(a, references.replace(ws, other), token, undefined, 404);
assert.equal((await call(a, catalogPath, token)).catalogSummary.referenceCount, 1);
assert.equal((await call(a, detail, token)).caseSummary.hasUnpublishedChanges, false);
await update(
    a,
    draft,
    "PUT",
    {
        revision: 4,
        content: {
            kind,
            document: { ...proposed.document, steps: [{ id: "x", action: "click", target: "unknown" }] },
        },
    },
    200,
);
await validate(detail, false);
assert.equal((await versions(detail)).total, 1);
assert.deepEqual(await call(b, detail + "/versions/" + firstCase.id, token), firstCase);
console.log(
    "PASS managed editor compiler, snapshot dependencies, proof scoping, stale publish denial, " +
        "immutable history and failed validation",
);

const credentialPath = base + "/credentials";
const adapterPath = base + "/auth-adapters";
const secretRef = ("cred_" + randomUUID()).padEnd(160, "z");
const rawSecret = randomUUID();
const credential = { secretRef, value: { token: rawSecret }, allowedIdentityIds: ["employee"] };
const configuration = { kind: "HTTP_BEARER", identityPath: "/whoami", identityPointer: "/identity" };
const listCredentials = (filter = "") => call(a, credentialPath + "?secretRef=" + secretRef + filter, token);
assert.equal((await listCredentials()).total, 0);
for (const invalid of [
    { value: { token: " " } },
    { value: {} },
    { value: { apiKey: null } },
    { allowedIdentityIds: [""] },
    { secretRef: secretRef + "x" },
    { allowedIdentityIds: ["employee", "employee"] },
    { secretRef: " " },
    { unknown: true },
]) {
    await call(a, credentialPath, token, { ...credential, ...invalid }, 422);
}
await call(a, credentialPath, viewer, credential, 403);
await call(a, credentialPath, viewer, undefined, 403);
await call(a, adapterPath, viewer, { configuration }, 403);
await call(a, adapterPath, token, { configuration: { ...configuration, token: rawSecret } }, 422);
assert.equal((await listCredentials()).total, 0);
const created = await call(b, credentialPath, token, credential, 201);
assert.ok(!JSON.stringify(created).includes(rawSecret));
assert.equal(created.secretRef, secretRef);
assert.equal(created.revoked, false);
await call(a, credentialPath, token, credential, 409);
const rotations = credentialPath + "/" + secretRef + "/versions";
for (const invalid of [
    { value: { token: " " }, allowedIdentityIds: ["employee"] },
    { value: { password: 3 }, allowedIdentityIds: ["employee"] },
    { value: { username: " " }, allowedIdentityIds: ["employee"] },
    { value: { customLogin: { tenant: 1 } }, allowedIdentityIds: [] },
    credential,
])
    await call(a, rotations, token, invalid, 422);
assert.deepEqual((await listCredentials()).items, [created]);
for (const query of [
    "?versionId=invalid",
    "?sort=revoked:asc,revoked:desc",
    "?sort=key:asc",
    "?kind=HTTP_SESSION",
    "?size=101",
    "?unknown=1",
])
    await call(b, credentialPath + query, token, undefined, 422);
const rotatedSecret = randomUUID();
const rotated = await call(
    b,
    rotations,
    token,
    { value: { token: rotatedSecret }, allowedIdentityIds: ["employee"] },
    201,
);
assert.notEqual(rotated.versionId, created.versionId);
const versionsPage = await listCredentials("&sort=revoked:asc,createdAt:desc");
assert.deepEqual(versionsPage.items, [rotated, created]);
assert.equal((await listCredentials("&identityId=elsewhere")).total, 0);
assert.equal((await listCredentials("&distinctRef=true")).total, 1);
assert.equal((await listCredentials("&versionId=" + created.versionId)).items[0].versionId, created.versionId);
assert.equal((await call(b, credentialPath.replace(ws, other), token)).total, 0);
const identity = await call(b, adapterPath, token, { configuration }, 201);
assert.equal(identity.workspaceId, ws);
assert.deepEqual(identity.configuration, configuration);
assert.equal(
    identity.contentHash,
    createHash("sha256")
        .update(JSON.stringify(canonical(configuration)))
        .digest("hex"),
);
assert.equal((await call(a, adapterPath + "?kind=HTTP_SESSION", token)).total, 0);
assert.deepEqual((await call(a, adapterPath + "?revoked=false&kind=HTTP_BEARER&size=1", token)).items, [identity]);
const environment = { kind: "ENVIRONMENT", name: "QA environment", key: "QA_" + randomUUID().toUpperCase() };
const role = {
    roleKey: "reader",
    authAdapterVersionId: identity.versionId,
    secretRef,
    secretVersionId: created.versionId,
    allowedIdentityIds: ["employee"],
};
const fixtureSecret = randomUUID();
const fixtureKey = "service_" + randomUUID();
const fixtureCredential = await call(
    b,
    credentialPath,
    token,
    { secretRef: fixtureKey, value: { token: fixtureSecret }, allowedIdentityIds: ["setup"] },
    201,
);
const fixture = await business(rotatedSecret, fixtureSecret);
const fixtureIdentity = {
    authAdapterVersionId: identity.versionId,
    secretRef: fixtureKey,
    secretVersionId: fixtureCredential.versionId,
    allowedIdentityIds: ["setup"],
};
const envBody = (role) => ({
    ...environment,
    content: {
        kind: "ENVIRONMENT",
        document: {
            schemaVersion: "1.0",
            ...documentSamples.ENVIRONMENT,
            ...fixture.configuration,
            fixtureIdentity,
            roles: [role],
        },
    },
});
for (const invalid of [
    { secretVersionId: randomUUID() },
    { authAdapterVersionId: randomUUID() },
    { secretRef: "wrong" },
    { allowedIdentityIds: ["other"] },
]) {
    await call(a, root, token, envBody({ ...role, ...invalid }), 422);
}
await call(b, root.replace(ws, other), token, envBody(role), 422);
const env = await call(a, root, token, envBody(role), 201);
const envPath = root + "/" + env.id;
const validated = await validate(envPath);
const revokeCredential = rotations + "/" + created.versionId + "/revoke";
await call(a, revokeCredential, viewer, {}, 403);
assert.equal((await call(b, revokeCredential, token, {})).revoked, true);
await call(a, envPath + "/publish", token, validated, 422);
assert.equal((await versions(envPath)).total, 0);
assert.deepEqual((await listCredentials("&revoked=false")).items, [rotated]);
await update(
    a,
    envPath + "/draft",
    "PUT",
    { revision: 1, content: envBody({ ...role, secretVersionId: rotated.versionId }).content },
    200,
);
const environmentVersion = await publish(envPath, await validate(envPath));
assert.ok(!JSON.stringify(environmentVersion).includes(rawSecret));
assert.equal(environmentVersion.content.document.roles[0].secretVersionId, rotated.versionId);
const request = {
    requestId: randomUUID(),
    publicationId: firstCase.id,
    matrix: [{ environmentVersionId: environmentVersion.id, identity: "employee" }],
};
const publishDocument = async (kind, document) => {
    const key = kind + "_" + randomUUID().toUpperCase();
    const content = {
        kind,
        document: { schemaVersion: "1.0", ...document, ...(kind === "CASE" ? { caseKey: key } : {}) },
    };
    const record = await call(a, root, token, { kind, key, name: kind + " plan", content }, 201);
    const path = root + "/" + record.id;
    return publish(path, await validate(path));
};
const template = await publishDocument("ASSERTION", documentSamples.ASSERTION);
await publishDocument("ASSERTION", {
    assertions: [
        { id: "verify", type: "template", versionId: template.id, severity: "WARN", expectedSource: "Review" },
    ],
});
const publishedAssertion = (await call(b, root + "/" + template.resourceId, token)).assertionSummary;
assert.equal(publishedAssertion.latestVersionNo, template.versionNo);
assert.equal(publishedAssertion.referenceCount, 1);
assert.equal(publishedAssertion.hasUnpublishedChanges, false);
const typePage = await call(b, root + "?kind=ASSERTION&assertionTypes=ui&size=1&page=2", token);
assert.equal(typePage.total, 2);
assert.equal(typePage.items.length, 1);
const warningPage = await call(a, root + "?kind=ASSERTION&severities=WARN&status=PUBLISHED", token);
assert.equal(warningPage.total, 1);
assert.deepEqual(warningPage.items[0].assertionSummary.assertionTypes, ["template"]);
const setup = await publishDocument("FIXTURE", documentSamples.FIXTURE);
const withSetup = await publishDocument("CASE", { ...proposed.document, fixtureVersionId: setup.id });
const publishedFixture = (await call(b, root + "/" + setup.resourceId, token)).fixtureSummary;
assert.equal(publishedFixture.latestVersionNo, setup.versionNo);
assert.equal(publishedFixture.referenceCount, 1);
assert.equal(publishedFixture.hasUnpublishedChanges, false);
const table = await publishDocument("DATASET", {
    ...documentSamples.DATASET,
    source: {
        kind: "STATIC",
        rows: [
            { key: "z", values: { name: "one" } },
            { key: "a", values: { name: "two" } },
        ],
    },
});
const suite = await publishDocument("SUITE", {
    cases: [
        { versionId: firstCase.id, datasetVersionId: table.id, roleKeys: ["reader"], browsers: ["chromium"] },
        { versionId: withSetup.id },
    ],
});
const publishedDataset = (await call(b, root + "/" + table.resourceId, token)).datasetSummary;
assert.equal(publishedDataset.referenceCount, 1);
assert.equal(publishedDataset.latestVersionNo, table.versionNo);
assert.equal(publishedDataset.entryCount, 2);
assert.equal(publishedDataset.hasUnpublishedChanges, false);
const filteredDatasets = await call(
    a,
    root + "?kind=DATASET&datasetFormats=STATIC_TABLE,HTTP_TREE&size=1&page=2",
    token,
);
assert.equal(filteredDatasets.total, 2);
assert.equal(filteredDatasets.items.length, 1);
// Two distinct consumer kinds must sort before page selection. A single-kind
// request keeps the same total on the empty second page.
const consumer = await publishDocument("CASE", { ...proposed.document, datasetVersionId: table.id });
const consumers = root + "/" + table.resourceId + "/dependents?size=1";
for (const [direction, expected] of [
    ["asc", [consumer.resourceId, suite.resourceId]],
    ["desc", [suite.resourceId, consumer.resourceId]],
]) {
    const query = consumers + "&kinds=SUITE,CASE&sort=kind:" + direction;
    for (const [index, id] of expected.entries()) {
        const result = await call(index ? a : b, query + "&page=" + (index + 1), token);
        assert.equal(result.total, 2);
        assert.equal(result.items[0].id, id);
    }
}
const onlySuite = await call(b, consumers + "&kinds=SUITE&page=2", token);
assert.equal(onlySuite.total, 1);
assert.deepEqual(onlySuite.items, []);
const trialKey = "TRIAL_" + randomUUID().toUpperCase();
const trialContent = { kind, document: { ...proposed.document, caseKey: trialKey, datasetVersionId: table.id } };
const trialCase = await call(
    a,
    root,
    token,
    { kind, key: trialKey, name: "Unpublished trial", content: trialContent },
    201,
);
const trialPath = root + "/" + trialCase.id;
const trigger = await exercise({
    trial: {
        job: await validate(trialPath, true, true),
        candidate: (await preview(trialPath)).candidateVersionId,
        async advance() {
            assert.equal((await versions(trialPath)).total, 0);
            await update(
                b,
                trialPath + "/draft",
                "PUT",
                {
                    revision: 1,
                    content: { kind, document: { ...trialContent.document, title: "Changed trial" } },
                },
                200,
            );
        },
    },
    liveOptions: { accountId: session.accountId, catalogVersionId: firstVersion.id },
    suite,
    withSetup,
    fixtureSecret,
    a,
    b,
    base,
    ws,
    token,
    call,
    update,
    viewer,
    request,
    fixture,
    secret: rotatedSecret,
});
await call(b, credentialPath + "/" + fixtureKey + "/versions/" + fixtureCredential.versionId + "/revoke", token, {});
await call(a, base + "/plans/trigger", token, { ...trigger, requestId: randomUUID() }, 422);
const revokedAdapter = await call(b, adapterPath + "/" + identity.versionId + "/revoke", token, {});
assert.equal(revokedAdapter.revoked, true);
await call(a, base + "/plans/trigger", token, { ...trigger, requestId: randomUUID() }, 422);
await call(a, base + "/runs", token, { ...request, requestId: randomUUID() }, 422);
assert.equal((await call(a, adapterPath + "?revoked=false", token)).total, 0);
assert.deepEqual((await call(a, adapterPath + "?revoked=true", token)).items, [revokedAdapter]);
await call(b, envPath + "/validation-preview", token, undefined, 422);
assert.equal((await versions(envPath)).total, 1);
console.log("PASS environment version pins, encrypted credential rotation, revocation, adapter integrity and scope");
