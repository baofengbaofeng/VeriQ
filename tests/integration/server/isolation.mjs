// Protocol test with synthetic device receipts. Never launches a container.
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(new URL("../../../packages/compiler/package.json", import.meta.url));
const Ajv = require("ajv/dist/2020");
const spec = JSON.parse(readFileSync("contracts/openapi/v1/openapi.yaml", "utf8"));
const validateDevice = new Ajv({ strict: true, validateFormats: false }).compile(spec.components.schemas.DeviceV1);
const [a, b] = [process.env.VERIQ_A, process.env.VERIQ_B];
const owner = randomUUID();
async function call(base, path, token, body, status = 200, method = body ? "POST" : "GET") {
    const r = await fetch(base + "/api/v1/" + path, {
        method,
        headers: {
            "content-type": "application/json",
            "x-veriq-instance": owner,
            ...(token && { authorization: "Bearer " + token }),
        },
        body: JSON.stringify(body),
    });
    const text = await r.text();
    assert.equal(r.status, status, path + " " + r.status + " " + (r.ok ? "" : text.slice(0, 100)));
    return text ? JSON.parse(text) : null;
}
const { token } = await call(a, "login", null, {
    email: "admin@example.test",
    password: process.env.VERIQ_ADMIN_PASSWORD,
});
const { workspaceId } = await call(b, "workspaces", token, {
    key: "iso_" + randomUUID(),
    requestId: randomUUID(),
    name: "Isolation " + randomUUID(),
});
const root = "workspaces/" + workspaceId + "/";
const { compilationId } = await call(
    a,
    root + "publications",
    token,
    { title: "isolation", source: "export default async function test({page}) { await page.setContent('<b>ok</b>') }" },
    202,
);
let publicationId;
for (let i = 0; i < 300; i++) {
    const result = await call(b, root + "compilations/" + compilationId, token);
    assert.notEqual(result.state, "FAILED");
    if (result.state === "PUBLISHED") {
        publicationId = result.publicationId;
        break;
    }
    await sleep(200);
}
assert.ok(publicationId);
const enrollment = await call(a, root + "devices", token, { name: "managed", quota: 1, sharedWithWorkspace: true });
const device = await call(b, "runtime/enroll", null, { enrollmentToken: enrollment.enrollmentToken });
const { runtimeId, sessionEpoch, engineId } = await call(a, "runtime/presence", device.token, {});
const claim = (isolation) => ({
    runtimeId,
    sessionEpoch,
    requestId: randomUUID(),
    availableSlots: 1,
    capabilities: { os: "linux", arch: "x86_64", headless: true, engineId, isolation },
});
const post = (base, data, status) => call(base, "runtime/claims", device.token, data, status);
const trust = (trustStatus) => call(a, root + "devices/" + runtimeId + "/trust", token, { trustStatus }, 200, "PUT");
const seed = { publicationId, matrix: [{}], requestId: randomUUID() };
await call(a, root + "runs", token, { ...seed, minimumIsolation: "L5" }, 422);
const details = async () => {
    const item = await call(b, root + "devices/" + runtimeId, token);
    assert.ok(validateDevice(item), JSON.stringify(validateDevice.errors));
    return item;
};
assert.equal((await details()).capabilities, null);
await post(b, claim("L5"), 422);
assert.equal((await details()).capabilities, null);
const expected = { os: "linux", arch: "x64", browsers: ["chromium"] };
for (const level of ["L4", "L3"]) {
    const params = { ...seed, requestId: randomUUID(), minimumIsolation: level };
    const run = await call(a, root + "runs", token, params);
    assert.deepEqual(await call(b, root + "runs", token, params), run);
    await call(b, root + "runs", token, { ...params, minimumIsolation: "L1" }, 409);
    await post(a, claim(level), 204);
    assert.deepEqual((await details()).capabilities, expected);
    const devices = await call(b, root + "devices?q=managed", token);
    assert.deepEqual(devices.items.find((item) => item.runtimeId === runtimeId).capabilities, expected);
    await trust("MANAGED");
    for (const weaker of ["L1", "L2", "L3"].filter((n) => n < level)) await post(b, claim(weaker), 204);
    const request = claim(level);
    const first = await post(a, request, 200);
    const grant = await post(b, request, 200);
    assert.equal(grant.attemptId, first.attemptId);
    assert.equal(grant.isolation, level);
    assert.notEqual(grant.leaseToken, first.leaseToken);
    const { attemptId, fencingToken, nonce, leaseToken } = grant;
    const act = (op, extra = {}, status = 200) =>
        call(
            b,
            "runtime/attempts/" + attemptId + "/" + op,
            device.token,
            { sessionEpoch, fencingToken, leaseToken, ...extra },
            status,
        );
    await act("activate");
    const proof = {
        device_id: runtimeId,
        attempt_id: attemptId,
        fence: Number(fencingToken),
        nonce,
        supervisor_pid: 30,
        worker_pid: 31,
        supervisor_start: 100,
        worker_start: 101,
        boot_id: randomUUID(),
        scope: "linux_subreaper",
        gate_closed: true,
        drained: true,
        sequence: 1,
    };
    await act("stop", { proof }, 409);
    const sandbox = { level, id: randomBytes(32).toString("hex"), destroyed: true };
    for (const patch of [{ destroyed: false }, { level: "L2" }, { id: "invalid" }]) {
        await act("stop", { proof: { ...proof, sandbox: { ...sandbox, ...patch } } }, 409);
    }
    const state = async () => (await call(a, root + "runs/" + run.runId, token)).items[0];
    assert.equal((await state()).capacity, "HELD");
    assert.equal((await state()).minimumIsolation, level);
    assert.equal((await state()).isolation, level);
    assert.equal((await act("stop", { proof: { ...proof, sandbox } })).capacity, "RELEASED");
    await act("complete", { outcome: "ERROR", manifest: { artifacts: [], eventCount: 0 } });
    await trust("USER_REGISTERED");
}
console.log(
    "PASS minimum isolation across API peers, managed-only admission, fenced replay and mandatory destruction receipt",
);
