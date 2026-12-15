// Run against two API processes sharing an isolated, freshly bootstrapped database.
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
await call(a, root + "devices", null, undefined, 401);
await call(b, "workspaces/" + randomUUID() + "/devices", token, undefined, 403);
await call(a, root + "devices", token, { name: "foo", quota: 0 }, 422);
await call(b, root + "devices", token, { name: "foo", quota: 1, admin: true }, 422);
await call(a, root + "devices", token, { name: "not-approved", engineId: "foreign" }, 422);
const enroll = await call(a, root + "devices", token, { name: "isolation", quota: 1 });
const device = await call(b, "runtime/enroll", null, { enrollmentToken: enroll.enrollmentToken });
await call(a, "runtime/enroll", null, { enrollmentToken: enroll.enrollmentToken }, 403);
const { runtimeId, sessionEpoch, engineId } = await call(a, "runtime/presence", device.token, {});
const claim = {
    runtimeId,
    sessionEpoch,
    requestId: randomUUID(),
    availableSlots: 2,
    capabilities: { os: "linux", arch: "x86_64", engineId, headless: true, isolation: "L2" },
};
const post = (base, data, status) => call(base, "runtime/claims", device.token, data, status);
await post(a, claim, 204);
await post(a, { ...claim, requestId: randomUUID(), capabilities: { ...claim.capabilities, os: "windows" } }, 422);
await post(
    b,
    {
        ...claim,
        requestId: randomUUID(),
        capabilities: { ...claim.capabilities, engineId: "node24-playwright1.65.0-chromium1254-darwin-arm64" },
    },
    422,
);
const publish = async (source, title = "case") => {
    const { compilationId } = await call(a, root + "publications", token, { title, source }, 202);
    for (let i = 0; i < 600; i++) {
        const found = await call(b, root + "compilations/" + compilationId, token);
        if (["FAILED", "PUBLISHED"].includes(found.state)) return found;
        await new Promise((r) => setTimeout(r, 200));
    }
    throw Error("compiler timeout");
};
assert.equal((await publish('export default async function test() {const x:number="bad";}')).state, "FAILED");
const pub = await publish(
    'export default async function test({page,expect,data}) {await page.setContent("<p>ok</p>"); await expect(page.locator("p")).toHaveText(data.expected);}',
);
assert.equal(pub.state, "PUBLISHED", JSON.stringify(pub));
await call(a, "runtime/presence", device.token, {});
await call(b, "runtime/presence", device.token, {}, 409, { "x-veriq-instance": randomUUID() });
const run = {
    requestId: randomUUID(),
    publicationId: pub.publicationId,
    matrix: [{ expected: "ok" }, { expected: "bad" }],
};
const result = await call(b, root + "runs", token, run);
assert.deepEqual(await call(a, root + "runs", token, run), result);
await call(a, root + "runs", token, { ...run, matrix: [{}] }, 409);
await post(b, claim, 204);
await post(a, { ...claim, availableSlots: 1 }, 409);
const requests = [a, b].map(() => ({ ...claim, requestId: randomUUID() }));
const race = await Promise.all(
    [a, b].map(async (base, i) => {
        const r = await fetch(base + "/api/v1/runtime/claims", {
            method: "POST",
            headers: {
                "x-veriq-instance": instance,
                authorization: "Bearer " + device.token,
                "content-type": "application/json",
            },
            body: JSON.stringify(requests[i]),
        });
        return r.status === 204 ? null : await r.json();
    }),
);
assert.equal(race.filter(Boolean).length, 1);
const i = race.findIndex(Boolean),
    old = race[i],
    grant = await post(b, requests[i]);
assert.equal(grant.attemptId, old.attemptId);
assert.notEqual(grant.leaseToken, old.leaseToken);
const { attemptId, fencingToken, leaseToken, nonce } = grant;
const auth = { sessionEpoch, fencingToken, leaseToken };
const act = (base, op, extra = {}, status = 200) =>
    call(base, "runtime/attempts/" + attemptId + "/" + op, device.token, { ...auth, ...extra }, status);
await act(b, "activate", { leaseToken: old.leaseToken }, 409);
await act(a, "activate");
await post(a, requests[i], 409);
await act(b, "heartbeat");
await act(b, "events", { sequence: 1, event: { seq: 1, type: "STEP_FINISHED", outcome: "FAILED" } });
await act(a, "events", { sequence: 1, event: { seq: 1, type: "STEP_FINISHED", outcome: "FAILED" } });
await act(b, "events", { sequence: 1, event: { seq: 1, type: "COMPLETED" } }, 409);
const missing = { seq: 2, type: "ARTIFACT_MISSING", name: "video.webm" };
await act(a, "events", { sequence: 2, event: { ...missing, name: "../other" } }, 422);
await act(b, "events", { sequence: 2, event: missing });
await act(a, "stop", { proof: {} }, 422);
const proof = {
    device_id: runtimeId,
    attempt_id: attemptId,
    fence: Number(fencingToken),
    nonce,
    supervisor_pid: 123,
    worker_pid: 124,
    supervisor_start: 10,
    worker_start: 12,
    boot_id: randomUUID(),
    scope: "linux_subreaper",
    gate_closed: true,
    drained: true,
    sequence: 3,
};
await act(a, "stop", { proof: { ...proof, sequence: 2 } }, 409);
await act(b, "stop", { proof: { ...proof, attempt_id: randomUUID() } }, 409);
await act(b, "stop", { proof: { ...proof, scope: "windows_job" } }, 409);
await act(a, "stop", { proof: { ...proof, scope: "macos_controlled" } }, 409);
const done = { outcome: "FAILED", manifest: { artifacts: [], eventCount: 2 } };
await act(a, "complete", done, 409);
const stopped = await act(b, "stop", { proof });
assert.equal(stopped.capacity, "RELEASED");
assert.equal((await act(a, "stop", { proof })).capacity, "RELEASED");
const finalized = await act(a, "complete", done);
assert(finalized.receipt);
assert.equal((await act(b, "complete", done)).receipt, finalized.receipt);
await act(b, "complete", { ...done, outcome: "PASSED" }, 409);
const failedReport = await call(a, "reports/" + attemptId, token);
assert.equal(failedReport.outcome, "FAILED");
assert.equal(failedReport.evidence, "INCOMPLETE");
await call(a, "reports/" + attemptId, device.token, undefined, 401);
console.log("PASS two-node authorization, publication, claim, fencing, stop and receipt tests");
// Real byte integrity across nodes, wrong digest rejected before metadata becomes visible.
const second = await post(b, { ...claim, requestId: randomUUID() });
const endpoint = "runtime/attempts/" + second.attemptId + "/";
const current = { sessionEpoch, fencingToken: second.fencingToken, leaseToken: second.leaseToken };
await call(a, endpoint + "activate", device.token, current);
const bytes = Buffer.from("frozen evidence " + randomUUID());
const digest = createHash("sha256").update(bytes).digest("hex");
const url = endpoint + "artifacts/" + digest;
const headers = {
    "x-veriq-instance": instance,
    authorization: "Bearer " + device.token,
    "x-lease-token": second.leaseToken,
    "x-fencing-token": second.fencingToken,
};
const upload = (body) => fetch(a + "/api/v1/" + url, { method: "PUT", headers, body });
assert.equal((await upload("wrong")).status, 422);
assert.equal((await upload(bytes)).status, 200);
const read = await fetch(b + "/api/v1/reports/" + second.attemptId + "/artifacts/" + digest, {
    headers: { authorization: "Bearer " + token },
});
assert.equal(read.status, 200);
assert.deepEqual(Buffer.from(await read.arrayBuffer()), bytes);
const stoppedB = {
    ...proof,
    sequence: 1,
    attempt_id: second.attemptId,
    nonce: second.nonce,
    fence: Number(second.fencingToken),
};
await call(b, endpoint + "stop", device.token, { ...current, proof: stoppedB });
await call(a, endpoint + "complete", device.token, {
    ...current,
    outcome: "ERROR",
    manifest: { artifacts: [digest], eventCount: 0 },
});
assert.equal((await upload(bytes)).status, 409);
console.log("PASS object read from alternate API, invalid and late uploads denied");

// F21. A second employee can use this personal device only after an
// explicit grant. Withdrawal requests a stop but must not release capacity.
const email = randomUUID() + "@example.test";
const password = randomUUID();
const invite = await call(a, root + "identity/invite", token, { email, role: "EDITOR" });
const employee = await call(b, "identity/accept-invite", null, { token: invite.token, password });
const member = await call(a, "login", null, { email, password });
await call(b, root + "runs", member.token, { ...run, requestId: randomUUID(), matrix: [{}] });
await call(a, "runtime/presence", device.token, {});
await post(b, { ...claim, requestId: randomUUID() }, 204);
async function share(userIds) {
    const response = await fetch(a + "/api/v1/" + root + "devices/" + runtimeId + "/grants", {
        method: "PUT",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: ws, sharedWithWorkspace: false, userIds }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).sharedWithUserIds, userIds);
}
await share([employee.accountId]);
const delegated = await post(a, { ...claim, requestId: randomUUID() });
await operation(b, delegated, "activate");
await operation(b, delegated, "credentials", 403, { identity: "test", version: randomUUID() });
await share([]);
const revoked = await operation(b, delegated, "heartbeat");
assert.equal(revoked.cancel, true);
assert.equal(revoked.capacity, "HELD");
await operation(a, delegated, "credentials", 403, { identity: "test", version: randomUUID() });
const heldProof = {
    ...proof,
    attempt_id: delegated.attemptId,
    nonce: delegated.nonce,
    fence: Number(delegated.fencingToken),
    sequence: 1,
};
assert.equal((await operation(b, delegated, "stop", 200, { proof: heldProof })).capacity, "RELEASED");
const cancelled = await operation(a, delegated, "complete", 200, {
    outcome: "CANCELLED",
    manifest: { artifacts: [], eventCount: 0 },
});
assert.ok(cancelled.receipt);
await call(b, "logout", member.token, {});
console.log("PASS private claim denied, delegated claim activated and revocation held capacity until proof");

// F28/F29. Reuse the first job, occupy both slots and lower the limit during execution.
const quotaPath = root + "devices/" + runtimeId + "/quota";
let { revision } = await call(a, quotaPath, token);
async function resize(base, quota, expectedRevision, status = 200) {
    const response = await fetch(base + "/api/v1/" + quotaPath, {
        method: "PUT",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ expectedRevision, quota }),
    });
    assert.equal(response.status, status);
    return response.json();
}
revision = (await resize(b, 2, revision)).revision;
await call(a, root + "attempts/" + attemptId + "/retry", token, { fencingToken });
await call(b, root + "runs", token, { ...run, requestId: randomUUID(), matrix: [{}] });
await call(a, "runtime/presence", device.token, {});
const next = () => ({ ...claim, requestId: randomUUID() });
const [retry, sibling] = [await post(a, next()), await post(b, next())];
assert.equal(retry.jobId, grant.jobId);
assert.notEqual(retry.fencingToken, fencingToken);
function operation(base, attempt, name, status = 200, extra = {}) {
    const { attemptId, fencingToken, leaseToken } = attempt;
    return call(
        base,
        "runtime/attempts/" + attemptId + "/" + name,
        device.token,
        { sessionEpoch, fencingToken, leaseToken, ...extra },
        status,
    );
}
await operation(a, retry, "activate");
await operation(b, sibling, "activate");
await call(a, root + "attempts/" + attemptId + "/cancel", token, { fencingToken }, 409);
await resize(a, 1, revision);
await resize(b, 2, revision, 409);
assert.equal((await call(b, quotaPath, token)).quota, 1);
for (const attempt of [retry, sibling]) {
    const running = await operation(b, attempt, "heartbeat");
    assert.equal(running.phase, "RUNNING");
    assert.equal(running.cancel, false);
}
const releaseProof = {
    ...proof,
    attempt_id: retry.attemptId,
    nonce: retry.nonce,
    fence: Number(retry.fencingToken),
    sequence: 1,
};
await operation(a, retry, "stop", 200, { proof: releaseProof });
await operation(b, retry, "complete", 200, { outcome: "ERROR", manifest: { artifacts: [], eventCount: 0 } });
await call(b, root + "runs", token, { ...run, requestId: randomUUID(), matrix: [{}] });
await post(a, next(), 204);
console.log("PASS stale cancellation after retry and quota reduction during parallel execution");

// F21/F24. This virtual device has no process tree. Its permission is revoked while
// active. Never invent a stop receipt for a lost worker or infer safety from expiry.
await call(a, root + "devices/" + runtimeId + "/revoke", token, {});
await operation(b, sibling, "heartbeat", 401);
await post(b, next(), 401);
const details = () => call(b, "reports/" + sibling.attemptId, token);
assert.equal((await details()).capacity, "HELD");
const verify = root + "attempts/" + sibling.attemptId + "/verify-shutdown";
const review = {
    runtimeId,
    fencingToken: sibling.fencingToken,
    confirmedStopped: true,
    reason: "Isolated virtual API client stopped without launching a worker",
    evidenceId: randomUUID(),
    evidenceSha256: createHash("sha256")
        .update(JSON.stringify({ runtimeId, attemptId: sibling.attemptId, worker: null }))
        .digest("hex"),
};
await call(b, verify, token, review, 409);
const deadline = Date.now() + 90000;
while ((await details()).capacity === "HELD") {
    assert.ok(Date.now() < deadline, "expired assignment was never quarantined");
    await new Promise((resolve) => setTimeout(resolve, 1000));
}
const quarantined = await details();
assert.equal(quarantined.capacity, "QUARANTINED");
assert.equal(quarantined.proof, null);
await call(a, root + "attempts/" + sibling.attemptId + "/retry", token, { fencingToken: sibling.fencingToken }, 409);
await call(b, verify, token, { ...review, confirmedStopped: false }, 422);
assert.equal((await details()).capacity, "QUARANTINED");
assert.equal((await call(a, verify, token, review)).capacity, "RELEASED");
await call(b, verify, token, review, 409);
const reviewed = await details();
assert.equal(reviewed.outcome, "INCOMPLETE");
assert.equal(reviewed.evidence, "INCOMPLETE");
assert.equal(reviewed.proof.scope, "external_verification");
console.log("PASS revocation, genuine lease expiry, quarantine, retry denial and reviewed release");
