// Run against both API processes on a newly bootstrapped disposable schema.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
const { VERIQ_A: a, VERIQ_B: b, VERIQ_ADMIN_PASSWORD: password } = process.env;
async function call(base, path, token, body, status = 200, method = body ? "POST" : "GET") {
    const response = await fetch(base + "/api/v1/" + path, {
        method,
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
    });
    assert.equal(response.status, status, path + " status " + response.status);
    return response.json();
}
const session = await call(a, "login", null, { email: "admin@example.test", password });
const admin = session.token;
const original = session.workspaces[0].workspaceId;
const create = { key: "qa_" + randomUUID(), requestId: randomUUID(), name: "交付验收 " + randomUUID() };
const listing = async (token = admin) => call(b, "workspaces", token);
const before = await listing();
for (const invalid of [
    { key: "invalid path" },
    { key: "01" },
    { key: "p".repeat(161) },
    { key: "a" + randomUUID().slice(1) },
    { name: " " },
    { name: "x".repeat(201) },
    { requestId: null },
    { owner: session.accountId },
    { name: "X\nY" },
]) {
    await call(a, "workspaces", admin, { ...create, ...invalid }, 422);
}
assert.deepEqual(await listing(), before);
const [one, two] = await Promise.all([a, b].map((base) => call(base, "workspaces", admin, create)));
assert.deepEqual(one, two);
assert.equal(one.revision, 1);
assert.equal(one.key, create.key);
assert.ok(Date.parse(one.createdAt));
assert.deepEqual((await call(a, "workspaces?q=" + create.key, admin)).items, [one]);
await call(a, "workspaces", admin, { ...create, requestId: randomUUID() }, 409);
await call(a, "workspaces", admin, { ...create, key: "switched" }, 409);
assert.equal(one.name, create.name);
assert.equal(one.role, "OWNER");
assert.notEqual(one.workspaceId, original);
assert.equal((await listing()).total, before.total + 1);
await call(a, "workspaces", admin, { ...create, name: "different" }, 409);
const path = "workspaces/" + one.workspaceId;
const rename = { requestId: randomUUID(), expectedRevision: 1, name: "新版 " + randomUUID() };
const edit = (base, actor, input, status) => call(base, path, actor, input, status, "PATCH");
await edit(a, admin, { ...rename, name: "  　" }, 422);
assert.deepEqual(await call(b, path, admin), one);
const changed = await edit(b, admin, rename);
assert.equal(changed.revision, 2);
assert.equal(changed.key, create.key);
assert.equal(changed.createdAt, one.createdAt);
assert.equal(changed.name, rename.name);
assert.deepEqual(await edit(a, admin, rename), changed);
await edit(a, admin, { ...rename, requestId: randomUUID() }, 409);
await edit(a, admin, { ...rename, name: "substituted" }, 409);
assert.deepEqual(await call(a, path, admin), changed);
assert.deepEqual(await call(a, "workspaces", admin, create), one);

const email = randomUUID() + "@example.test";
const pwd = randomUUID();
const invite = async (wid, role) => {
    const link = await call(a, "workspaces/" + wid + "/identity/invite", admin, { email, role });
    return call(b, "identity/accept-invite", null, { token: link.token, password: pwd });
};
const { accountId } = await invite(original, "EDITOR");
const { token } = await call(a, "login", null, { email, password: pwd });
await call(a, path, token, undefined, 403);
await call(a, "workspaces", token, { requestId: randomUUID(), name: create.name }, 403);
await invite(one.workspaceId, "VIEWER");
assert.equal((await listing(token)).total, 2);
assert.equal((await call(a, path, token)).role, "VIEWER");
await edit(a, token, { ...rename, expectedRevision: 2, requestId: randomUUID() }, 403);
const key = "DOC_" + randomUUID().toUpperCase();
const file = { name: "journey.md", dataBase64: Buffer.from("Dedicated workspace").toString("base64") };
const input = { key, title: key, files: [file], expectedRevision: 0 };
const doc = await call(a, "workspaces/" + original + "/assets/import-requirement", token, input);
await call(b, path + "/assets/import-requirement", token, input, 403);
await call(b, path + "/assets/get-version", token, { id: doc.id }, 404);
assert.deepEqual((await call(b, path + "/assets/list-versions", token, { q: key })).items, []);
const scoped = "me?workspaceId=" + one.workspaceId;
assert.equal((await call(a, scoped, token)).workspaces[0].workspaceId, one.workspaceId);
await call(a, path + "/identity/remove-member", admin, { accountId, expectedRevision: 1 });
assert.deepEqual((await call(b, scoped, token)).workspaces, []);
await call(b, path, token, undefined, 403);
assert.equal((await listing(token)).total, 1);
assert.equal((await call(b, "workspaces/" + original + "/assets/get-version", token, { id: doc.id })).id, doc.id);
assert.deepEqual(await call(a, path, admin), changed);
await call(a, path, admin, { expectedRevision: changed.revision }, 200, "DELETE");
const archived = await call(b, path, admin);
assert.equal(archived.archived, true);
assert.equal(archived.permissions.includes("manage_workspace"), false);
await call(b, "workspaces", admin, create, 403);
await edit(a, admin, rename, 403);
assert.deepEqual(await call(a, path, admin), archived);
console.log("PASS workspace creation and retry, revision conflict, role isolation, revocation and scoped asset reads");

for (const query of [
    "workspaceId=",
    "workspaceId=bad",
    "extra=1",
    "workspaceId=" + original + "&workspaceId=" + original,
])
    await call(a, "me?" + query, admin, undefined, 422);
// Use an independent account so the large directory does not affect later journeys.
const memberEmail = randomUUID() + "@example.test";
await call(
    a,
    "admin/users",
    admin,
    { email: memberEmail, displayName: "Directory", systemAdmin: true, password: pwd },
    201,
);
const newcomer = await call(b, "login", null, { email: memberEmail, password: pwd });
for (let i = 1; i <= 201; i++) {
    const last = await call(i % 2 ? a : b, "workspaces", newcomer.token, {
        key: "page_" + randomUUID(),
        name: "Page " + i,
        requestId: randomUUID(),
    });
    if (i !== 101 && i !== 201) continue;
    assert.equal((await call(a, "me", newcomer.token)).workspaces.length, 100);
    const targeted = await call(b, "me?workspaceId=" + last.workspaceId, newcomer.token);
    assert.equal(targeted.accountId, newcomer.accountId);
    assert.deepEqual(targeted.workspaces, [last]);
    assert.deepEqual((await call(a, "workspaces?q=" + last.key, newcomer.token)).items, [last]);
}
console.log("PASS targeted desktop membership beyond the first 100 workspaces and after revocation");
