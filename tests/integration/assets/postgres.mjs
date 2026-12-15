// Run against an isolated PostgreSQL view and a freshly initialized loopback API.
// Register "orders" for the test workspace and "foreign" for another workspace.
// The view exposes row_key and row_json (JSONB) for the two rows asserted below.
// Only its owner populates the view. The API account has SELECT on that view alone.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";

const { VERIQ_A, VERIQ_ADMIN_PASSWORD } = process.env;
assert(VERIQ_A && VERIQ_ADMIN_PASSWORD);
const base = new URL(VERIQ_A);
assert.equal(base.hostname, "127.0.0.1");
async function call(path, body, expected, token) {
    const response = await fetch(new URL("/api/v1/" + path, base), {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
    });
    assert.equal(response.status, expected, path + " returned " + response.status);
    const payload = await response.text();
    assert.ok(!/postgres(ql)?:\/\/|veriq_reader/i.test(payload), "database identity must stay private");
    return JSON.parse(payload);
}
const login = await call("login", { email: "admin@example.test", password: VERIQ_ADMIN_PASSWORD }, 200);
const prefix = "workspaces/" + login.workspaces[0].workspaceId + "/assets/";
const asset = (op, data, status = 200) => call(prefix + op, data, status, login.token);
const key = randomUUID();
const request = { key, title: key, expectedRevision: 0, source: "orders" };
await asset("import-dataset", { ...request, source: "foreign" }, 404);
await asset("import-dataset", { ...request, url: "http://invalid.invalid" }, 400);
assert.deepEqual((await asset("list-versions", { q: key })).items, []);
const saved = await asset("import-dataset", request);
await asset("import-dataset", request, 409);
const original = await asset("get-version", { id: saved.id });
assert.equal(original.body.provenance.kind, "POSTGRESQL");
assert.equal(original.body.provenance.policy, "SNAPSHOT");
assert.deepEqual(original.body.rows, [
    { key: "a", quantity: 3 },
    { key: "z", quantity: 7 },
]);
const next = await asset("import-dataset", { ...request, expectedRevision: 1 });
assert.notEqual(next.id, saved.id);
assert.equal(next.revision, 2);
assert.deepEqual((await asset("get-version", { id: saved.id })).body, original.body);
console.log("PASS PostgreSQL view, workspace denial, server-owned connection, ordered JSONB and immutable snapshots");
