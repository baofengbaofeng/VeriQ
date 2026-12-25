// Deployment account API used by the existing runtime page. Disposable two-API fixture only.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, stat, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
const { VERIQ_A: a, VERIQ_B: b, VERIQ_ADMIN_PASSWORD: password } = process.env;
for (const origin of [a, b]) assert.equal(new URL(origin).hostname, "127.0.0.1");
const instance = randomUUID();
async function request(origin, path, token, body) {
    return fetch(origin + "/api/v1/" + path, {
        method: body ? "POST" : "GET",
        redirect: "error",
        signal: AbortSignal.timeout(12000),
        headers: {
            "content-type": "application/json",
            "x-veriq-instance": instance,
            ...(token ? { authorization: "Bearer " + token } : {}),
        },
        body: JSON.stringify(body),
    });
}
async function call(origin, path, token, body, status = 200) {
    const result = await request(origin, path, token, body);
    assert.equal(result.status, status, path.split("?")[0] + " returned " + result.status);
    return result.json();
}
const { token: admin } = await call(a, "login", null, { email: "admin@example.test", password });
const workspace = async () =>
    (await call(a, "workspaces", admin, { name: randomUUID(), requestId: randomUUID() })).workspaceId;
const wid = await workspace(),
    other = await workspace();
const root = "workspaces/" + wid;
const base = root + "/service-accounts";
const foreign = "workspaces/" + other + "/service-accounts";
const email = randomUUID() + "@example.test",
    pass = randomUUID();
const link = await call(a, root + "/identity/invite", admin, { email, role: "VIEWER" });
await call(b, "identity/accept-invite", null, { token: link.token, password: pass });
const viewer = (await call(a, "login", null, { email, password: pass })).token;
await call(b, base, viewer, undefined, 403);
await call(a, base, viewer, { name: "unauthorized" }, 403);
for (const body of [{ name: " " }, { name: "x".repeat(161) }, { name: "example", disabled: false }])
    await call(a, base, admin, body, 422);
for (const filter of ["size=0", "sort=bad:asc", "sort=disabled:asc,disabled:desc", "disabled=true&disabled=false"])
    await call(a, base + "?" + filter, admin, undefined, 422);
assert.equal((await call(b, base, admin)).total, 0);
const name = "Deployment " + randomUUID() + "x".repeat(113);
const account = await call(a, base, admin, { name }, 201);
assert.equal(account.disabled, false);
const path = base + "/" + account.id;
const purpose = { purpose: "RUNTIME_ENROLLMENT" };
const issue = async () => await call(b, path + "/tokens", admin, purpose, 201);
await call(b, foreign + "/" + account.id + "/tokens", admin, purpose, 404);
await call(b, path + "/tokens", viewer, purpose, 403);
for (const extra of [{ purpose: "MAINTENANCE" }, { ...purpose, operations: ["trigger"] }])
    await call(b, path + "/tokens", admin, extra, 422);
const enrollment = "runtime/enrollments/service";
const payload = {
    name: "Service runner",
    sharedWithWorkspace: true,
    capabilities: { os: "linux", arch: "x64", engineVersion: "0.1.0", browsers: ["chromium"] },
};
const revoked = await issue();
await call(a, path + "/tokens/" + revoked.id + "/revoke", admin, {});
await call(b, enrollment, revoked.token, payload, 401);
const grant = await issue();
for (const invalid of [null, 4, "true"])
    await call(b, enrollment, grant.token, { ...payload, serverNode: invalid }, 422);
await call(b, "runtime/presence", grant.token, {}, 401);
await call(a, "runtime/enroll", null, { enrollmentToken: grant.token }, 403);
await call(b, enrollment, grant.token, { ...payload, workspaceId: other }, 422);
await call(a, enrollment, grant.token, { ...payload, capabilities: { ...payload.capabilities, os: "unknown" } }, 422);
const directory = await call(a, base + "?disabled=false&sort=createdAt:asc&q=" + account.id, admin);
assert.equal(directory.total, 1);
assert.equal(directory.items[0].activeTokenCount, 1);
assert.ok(!JSON.stringify(directory).includes(grant.token));
const results = await Promise.all([a, b].map((origin) => request(origin, enrollment, grant.token, payload)));
assert.deepEqual(results.map((r) => r.status).sort(), [201, 401]);
const device = await results.find((r) => r.status === 201).json();
const runtime = root + "/devices/" + device.runnerId;
const state = await call(a, "runtime/presence", device.deviceToken, {});
assert.equal(state.runtimeId, device.runnerId);
assert.equal(state.quota, 1);
const replacement = randomBytes(32).toString("hex");
const stage = {
    sessionEpoch: state.sessionEpoch,
    credentialVersion: state.credentialVersion,
    rotationRevision: state.rotationRevision,
    nextTokenHash: createHash("sha256").update(replacement).digest("hex"),
};
const [left, right] = await Promise.all(
    [a, b].map((origin) => call(origin, "runtime/session/renew", device.deviceToken, stage)),
);
assert.deepEqual(left, right);
const confirmed = await Promise.all([a, b].map((origin) => call(origin, "runtime/presence", replacement, {})));
assert.deepEqual(confirmed[0], confirmed[1]);
assert.equal(confirmed[0].credentialVersion, "2");
await call(a, "runtime/presence", device.deviceToken, {}, 401);
const detail = await call(b, runtime, viewer);
assert.equal(detail.ownerId, account.id);
assert.equal(detail.ownerType, "SERVICE_ACCOUNT");
assert.equal(detail.trustStatus, "USER_REGISTERED");
assert.equal(detail.allowCredentialDelivery, false);
// The device drawer reads both endpoints together while the browser poll may still be in flight.
for (let i = 0; i < 5; i++) {
    const [browser, quota, poll] = await Promise.all([
        call(a, runtime + "/browser", admin),
        call(b, runtime + "/quota", admin),
        call(b, runtime + "/browser", admin),
    ]);
    assert.deepEqual(poll, browser);
    assert.equal(quota.quota, state.quota);
    assert.equal(quota.revision, detail.revision);
}
await call(b, runtime + "/quota", viewer, undefined, 403);
await call(a, "workspaces/" + other + "/devices/" + device.runnerId, admin, undefined, 404);
const again = await call(a, base + "?id=" + account.id, admin);
assert.equal(again.items[0].registeredDeviceCount, 1);
assert.equal(again.items[0].activeTokenCount, 0);
// An existing destination or malformed stdin must not consume the grant.
const folder = await mkdtemp(join(tmpdir(), "veriq-enroll-"));
let cliCredential;
try {
    const filename = join(folder, "device");
    const bin = process.env.VERIQ_TEST_BIN ?? resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug");
    const enroll = (input) =>
        spawnSync(
            process.env.VERIQ_CLI ?? join(bin, "veriq"),
            ["enroll", "--name", "Private service runner", "--server-node"],
            {
                timeout: 15000,
                encoding: "utf8",
                input: input + "\n",
                env: { VERIQ_SERVER: b, VERIQ_TOKEN_FILE: filename },
            },
        );
    assert.notEqual(enroll("bad").status, 0);
    const provision = await issue();
    const output = enroll(provision.token);
    assert.equal(output.status, 0);
    cliCredential = await readFile(filename, "utf8");
    assert.ok(/^[0-9a-f]{64}$/.test(cliCredential));
    assert.equal((await stat(filename)).mode & 0o077, 0);
    for (const value of [cliCredential, provision.token])
        assert.ok(![output.stdout, output.stderr].join("").includes(value));
    const { runtimeId } = JSON.parse(output.stdout);
    const node = await call(a, "runtime/presence", cliCredential, {});
    assert.equal(node.runtimeId, runtimeId);
    assert.equal(node.quota, 4);
    await call(a, root + "/devices/" + runtimeId, viewer, undefined, 404);
    const pending = await issue();
    assert.notEqual(enroll(pending.token).status, 0);
    assert.ok((await readFile(filename, "utf8")) === cliCredential);
    const pendingList = await call(a, base, admin);
    assert.equal(pendingList.items[0].activeTokenCount, 1);
    // A loss and restoration of the issuer's grant cannot revive an old token.
    const route = root + "/role-policy";
    const { roles } = await call(a, route, admin);
    const save = async (version, roles) => {
        const reply = await fetch(a + "/api/v1/" + route, {
            method: "PUT",
            headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
            body: JSON.stringify({ version, roles }),
        });
        assert.equal(reply.status, 200);
    };
    await save(1, { ...roles, OWNER: roles.OWNER.filter((p) => p !== "manage_workspace") });
    await call(b, path + "/tokens", admin, purpose, 403);
    await save(2, roles);
    await call(b, enrollment, pending.token, payload, 401);
    assert.equal((await call(b, base, admin)).items[0].activeTokenCount, 0);
} finally {
    await rm(folder, { recursive: true, force: true });
}
const unused = await issue();
await call(b, path + "/disable", viewer, {}, 403);
assert.equal((await call(b, path + "/disable", admin, {})).disabled, true);
assert.equal((await call(a, path + "/disable", admin, {})).disabled, true);
await call(a, "runtime/presence", replacement, {}, 401);
await call(b, "runtime/presence", cliCredential, {}, 401);
await call(a, enrollment, unused.token, payload, 401);
await call(a, path + "/tokens", admin, purpose, 403);
assert.equal((await call(b, base + "?disabled=true", admin)).total, 1);
assert.equal((await call(a, base + "?disabled=false", admin)).total, 0);
console.log("PASS deployment accounts, scoped issuance, concurrent single-use enrollment, token and device revocation");
