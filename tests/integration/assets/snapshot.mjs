// Run against an isolated read-only database view and a freshly initialized loopback API.
// Register "orders" for the test workspace and "foreign" for another workspace.
// Relational views expose row_key and row_json. MongoDB projects the two public fields.
// The API reader can read the projection while its owner manages the underlying rows.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";

const kind = process.argv[2] ?? "POSTGRESQL";
assert.ok(["POSTGRESQL", "MONGODB", "ORACLE"].includes(kind));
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
    assert.ok(
        !/(postgres(ql)?|mongodb|oracle):\/\/|veriq_reader/i.test(payload),
        "database identity must stay private",
    );
    return JSON.parse(payload);
}
const login = await call("login", { email: "admin@example.test", password: VERIQ_ADMIN_PASSWORD }, 200);
const prefix = "workspaces/" + login.workspaces[0].workspaceId + "/assets/";
const asset = (op, data, status = 200) => call(prefix + op, data, status, login.token);
const key = "DATA_" + randomUUID().toUpperCase();
const request = { key, title: key, expectedRevision: 0, source: "orders" };
await asset("import-dataset", { ...request, source: "foreign" }, 404);
await asset("import-dataset", { ...request, url: "http://invalid.invalid" }, 400);
assert.deepEqual((await asset("list-versions", { q: key })).items, []);
const locator = { source: "orders" };
const phase = process.argv[3] ?? "ready";
assert.ok(["ready", "revoked", "offline"].includes(phase));
if (phase === "ready") {
    await verifySnapshot();
} else {
    // A previously usable projection may disappear after admission. Reject all new reads
    // and writes without exposing the engine error or creating an asset or a version.
    await asset("check-dataset", locator, 502);
    await asset("preview-dataset", { ...locator, page: 1, size: 1, expectedSha256: "0".repeat(64) }, 502);
    await asset("import-dataset", request, 502);
    assert.deepEqual((await asset("list-versions", { q: key })).items, []);
    console.log("PASS", kind, phase, "denies check, preview and import without a new version");
}

async function verifySnapshot() {
    const check = await asset("check-dataset", locator);
    assert.equal(check.rowCount, 2);
    assert.equal(check.kind, kind);
    assert.match(check.sha256, /^[0-9a-f]{64}$/);
    assert.equal(check.rows, undefined);
    const preview = { ...locator, page: 1, size: 1, expectedSha256: check.sha256 };
    assert.deepEqual((await asset("preview-dataset", preview)).rows, [{ key: "a", quantity: 3 }]);
    assert.deepEqual((await asset("preview-dataset", { ...preview, page: 2 })).rows, [{ key: "z", quantity: 7 }]);
    assert.deepEqual((await asset("preview-dataset", { ...preview, page: 3 })).rows, []);
    await asset("check-dataset", { source: "foreign" }, 404);
    await asset("check-dataset", { ...locator, rows: [] }, 400);
    await asset("preview-dataset", { ...preview, page: 0 }, 400);
    await asset("preview-dataset", { ...preview, size: 101 }, 400);
    await asset("preview-dataset", { ...preview, expectedSha256: "0".repeat(64) }, 409);
    await asset("import-dataset", { ...request, expectedSha256: "0".repeat(64) }, 409);
    assert.deepEqual((await asset("list-versions", { q: key })).items, []);
    const saved = await asset("import-dataset", { ...request, expectedSha256: check.sha256 });
    await asset("import-dataset", request, 409);
    const original = await asset("get-version", { id: saved.id });
    assert.equal(original.body.provenance.kind, kind);
    assert.equal(original.body.provenance.sha256, check.sha256);
    assert.equal(original.body.provenance.policy, "SNAPSHOT");
    assert.deepEqual(original.body.rows, [
        { key: "a", quantity: 3 },
        { key: "z", quantity: 7 },
    ]);
    const next = await asset("import-dataset", { ...request, expectedRevision: 1 });
    assert.notEqual(next.id, saved.id);
    assert.equal(next.revision, 2);
    assert.deepEqual((await asset("get-version", { id: saved.id })).body, original.body);
    console.log("PASS", kind, "view, workspace denial, server-owned connection, ordered rows and immutable snapshots");
}
