import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
const [a, b] = [process.env.VERIQ_A, process.env.VERIQ_B];
assert(a && b && a !== b);
const instance = randomUUID();
const call = async (base, path, token, body, status = 200, method) => {
    const r = await fetch(base + "/api/v1/" + path, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: {
            "x-veriq-instance": instance,
            ...(token ? { authorization: "Bearer " + token } : {}),
            "content-type": "application/json",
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
    ws = (
        await call(a, "workspaces", token, {
            requestId: randomUUID(),
            name: "Order fixtures " + randomUUID().slice(0, 8),
        })
    ).workspaceId,
    root = "workspaces/" + ws + "/";
const target = (await call(b, "workspaces", token, { requestId: randomUUID(), name: "Copy destination" }))
    .workspaceId;
const dest = "workspaces/" + target + "/",
    endpoint = dest + "resources/dataset-copies",
    catalog = endpoint + "?sourceWorkspaceId=" + ws;
const resource = {
    kind: "DATASET",
    name: "Original",
    key: "ORIGINAL_DATA",
    content: {
        kind: "DATASET",
        document: {
            schemaVersion: "2.0",
            shape: "TABLE",
            fields: { name: { type: "string", required: true, nullable: false } },
            source: { kind: "STATIC", rows: [{ key: "row", values: { name: "Published" } }] },
        },
    },
};
const original = await call(a, root + "resources", token, resource, 201);
const detail = root + "resources/" + original.id;
assert.equal((await call(b, catalog, token)).total, 0);
const preview = await call(a, detail + "/validation-preview", token);
let job = await call(
    a,
    detail + "/validate",
    token,
    { revision: preview.revision, sourceHash: preview.sourceHash },
    202,
);
for (let i = 0; i < 450 && job.state !== "FINISHED"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    job = await call(b, root + "jobs/" + job.id, token);
}
assert.equal(job.outcome, "PASSED");
const receipt = await call(b, root + "jobs/" + job.id + "/validation-receipt", token);
const version = await call(a, detail + "/publish", token, { revision: 1, validationReceiptId: receipt.id }, 201);
const changed = structuredClone(resource.content);
changed.document.source.rows[0].values.name = "Unpublished";
await call(b, detail + "/draft", token, { revision: 1, content: changed }, 200, "PUT");
const from = await call(a, "workspaces/" + ws, token);
const list = await call(
    a,
    "workspaces?role=OWNER,ADMIN,EDITOR,EXECUTOR&excludeId=" + target + "&q=" + encodeURIComponent(from.name),
    token,
);
assert.deepEqual(list.items, [from]);
await call(a, "workspaces?role=OWNER,OWNER", token, undefined, 422);
assert.equal((await call(b, "workspaces?excludeId=" + ws + "&q=" + encodeURIComponent(from.name), token)).total, 0);
const entry = {
    resourceId: original.id,
    key: resource.key,
    name: resource.name,
    versionId: version.id,
    versionNo: 1,
};
for (const q of ["Original", "ORIGINAL_DATA", version.id, "1"])
    assert.deepEqual((await call(a, catalog + "&size=1&q=" + q, token)).items, [entry]);
assert.equal((await call(a, catalog + "&page=2&size=1", token)).total, 1);
assert.equal((await call(a, catalog + "&q=missing", token)).total, 0);
const request = { sourceWorkspaceId: ws, sourceDatasetVersionId: version.id, key: "MY_COPY", name: "My copy" };
for (const invalid of [{ name: "   " }, { name: "🌱".repeat(201) }, { key: ".COPY" }]) {
    await call(b, endpoint, token, { ...request, ...invalid }, 422);
    assert.equal((await call(a, dest + "resources?kind=DATASET", token)).total, 0);
}
await call(b, endpoint, token, { ...request, content: changed }, 422);
await call(b, endpoint, token, { ...request, sourceWorkspaceId: target }, 404);
await call(b, endpoint, token, { ...request, sourceDatasetVersionId: original.id }, 404);
const email = randomUUID() + "@example.test",
    password = randomUUID();
async function invite(path, role) {
    const grant = await call(a, path + "identity/invite", token, { email, role });
    return call(b, "identity/accept-invite", null, { token: grant.token, password });
}
const { accountId } = await invite(root, "EXECUTOR");
await invite(dest, "VIEWER");
const peer = (await call(b, "login", null, { email, password })).token;
await call(a, catalog, peer, undefined, 403);
await call(a, endpoint, peer, request, 403);
await call(
    b,
    dest + "members/" + accountId,
    token,
    { expectedRevision: 1, role: "EDITOR", status: "ACTIVE" },
    200,
    "PUT",
);
assert.deepEqual((await call(a, catalog, peer)).items, [entry]);
await call(
    b,
    root + "members/" + accountId,
    token,
    { expectedRevision: 1, role: "VIEWER", status: "ACTIVE" },
    200,
    "PUT",
);
await call(a, endpoint, peer, request, 403);
await call(b, catalog, peer, undefined, 403);
const copied = await call(a, endpoint, token, request, 201);
assert.equal(copied.workspaceId, target);
assert.equal(copied.status, "DRAFT");
assert.notEqual(copied.id, original.id);
const check = async (id) =>
    assert.deepEqual((await call(b, dest + "resources/" + id + "/draft", token)).content, resource.content);
await check(copied.id);
await call(b, endpoint, token, request, 409);
assert.deepEqual((await call(a, detail + "/draft", token)).content, changed);
console.log(
    "PASS published-only dataset directory, copied frozen rows, duplicate conflict, target edit and " +
        "revoked source download",
);
if (process.env.VERIQ_TEST_WORKSPACE_UI === "1")
    await check(await (await import("../../e2e/browser/journeys/rust-copies.mjs")).checkCopies(target, from.name));
