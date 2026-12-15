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
    ws = session.workspaces[0].workspaceId,
    root = "workspaces/" + ws + "/";
const enroll = await call(a, root + "devices", token, { name: "rotate", quota: 1 });
const { token: old } = await call(b, "runtime/enroll", null, { enrollmentToken: enroll.enrollmentToken });
const path = "runtime/session/renew";
const presence = (host, key, status, headers) => call(host, "runtime/presence", key, {}, status, headers);
const initial = await presence(a, old);
const { runtimeId, sessionEpoch } = initial;
assert.equal(initial.credentialVersion, "1");
assert.equal(initial.rotationRevision, "0");
assert.equal(initial.rotationDue, false);
const hash = (v) => createHash("sha256").update(v).digest("hex");
const next = hash(randomUUID()),
    abandoned = hash(randomUUID());
const stage = { sessionEpoch, credentialVersion: "1", rotationRevision: "0", nextTokenHash: hash(abandoned) };
for (const changes of [
    { credentialVersion: 1 },
    { sessionEpoch: "01" },
    { rotationRevision: "-1" },
    { expiresAt: "2099" },
    { nextTokenHash: hash(old) },
    { nextTokenHash: "A".repeat(64) },
    { nextTokenHash: "" },
    { nextTokenHash: undefined },
]) {
    await call(b, path, old, { ...stage, ...changes }, 422);
}
const other = { "x-veriq-instance": randomUUID() };
await call(a, path, old, stage, 409, other);
for (const changes of [{ sessionEpoch: "2" }, { credentialVersion: "2" }, { rotationRevision: "1" }])
    await call(b, path, old, { ...stage, ...changes }, 409);
assert.deepEqual(await presence(b, old), initial);
const ack = await call(a, path, old, stage);
assert.deepEqual(ack, { runtimeId, sessionEpoch, credentialVersion: "1", rotationRevision: "1", pending: true });
assert.deepEqual(await call(b, path, old, stage), ack);
await call(b, path, abandoned, stage, 401);
await presence(b, abandoned, 409, other);
const resumed = await presence(a, old);
assert.equal(resumed.rotationRevision, "1");
const second = { ...stage, rotationRevision: "1", nextTokenHash: hash(next) };
assert.equal((await call(b, path, old, second)).rotationRevision, "2");
await call(a, path, old, stage, 409);
await presence(a, abandoned, 401);
await call(a, "runtime/claims", next, {}, 401);
await call(b, "runtime/presence", next, { extra: true }, 422);
assert.equal((await presence(b, old)).credentialVersion, "1");
const promoted = await presence(a, next);
assert.deepEqual(promoted, { ...initial, credentialVersion: "2", rotationRevision: "2" });
assert.deepEqual(await presence(b, next), promoted);
await presence(b, old, 401);
await call(a, path, old, second, 401);
await call(b, path, next, stage, 409);
await call(a, path, next, { ...stage, credentialVersion: "2", rotationRevision: "2" });
await call(b, root + "devices/" + runtimeId + "/revoke", token, {});
await presence(a, abandoned, 401);
await presence(b, next, 401);
console.log("PASS device credential rotation, lost acknowledgements, fencing and revocation");
