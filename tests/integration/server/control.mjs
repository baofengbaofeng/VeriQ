import { cli } from "./cli.mjs";
// Run against two API processes sharing an isolated, freshly bootstrapped database.
import { isolatedApi } from "../distributed/isolated-api.mjs";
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
    'export default async function test({page,expect,data}) {await page.setContent("<p>ok</p>"); ' +
        'await expect(page.locator("p")).toHaveText(data.expected);}',
);
assert.equal(pub.state, "PUBLISHED", JSON.stringify(pub));
await call(a, "runtime/presence", device.token, {});
await call(b, "runtime/presence", device.token, {}, 409, { "x-veriq-instance": randomUUID() });
const run = {
    requestId: randomUUID(),
    publicationId: pub.publicationId,
    matrix: [{ expected: "ok" }, { expected: "bad" }],
};
// F18. The first server must refuse to report success on a lost COMMIT
// response. A conflicting replay before the first retry proves the row already
// exists. Both healthy processes must return the very same run afterwards.
await isolatedApi(
    async ({ api, mysql }) => {
        mysql.loseNextCommitReply();
        await call(api, root + "runs", token, run, 503);
        assert.equal(mysql.droppedCommitReply, true);
    },
    undefined,
    { commitFault: true },
);
await call(a, root + "runs", token, { ...run, matrix: [{}] }, 409);
const [result, replayed] = await Promise.all([a, b].map((base) => call(base, root + "runs", token, run)));
assert.deepEqual(replayed, result);
const runPath = root + "runs/" + result.runId;
assert.deepEqual(await call(b, runPath + "/step-files", token), { files: {} });
await call(a, root + "runs/" + randomUUID() + "/step-files", token, undefined, 404);
await call(b, runPath + "/system-logs/collect", token, { extra: true }, 422);
assert.deepEqual(await call(a, runPath + "/system-logs/collect", token, {}), {
    matched: 0,
    saved: 0,
    failedSources: 0,
});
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
await act(b, "reconcile", { fencingToken: "0" }, 409);
const active = await act(b, "reconcile");
assert.equal(active.capacity, "HELD");
assert.equal(active.phase, "ACTIVATED");
// This assignment has no managed credential delivery or bound files.
// It cannot use guessed references to read another job's inputs.
const part = { versionId: randomUUID(), part: 0 };
const dataset = { versionId: randomUUID(), requestId: randomUUID(), parameters: {} };
await act(b, "step-files", part, 403);
await act(b, "datasets", dataset, 409);
await post(a, requests[i], 409);
await act(b, "heartbeat");
await act(b, "events", { sequence: 1, event: { seq: 1, type: "STEP_FINISHED", outcome: "FAILED" } });
await act(a, "events", { sequence: 1, event: { seq: 1, type: "STEP_FINISHED", outcome: "FAILED" } });
await act(b, "events", { sequence: 1, event: { seq: 1, type: "COMPLETED" } }, 409);
const missing = { seq: 2, type: "ARTIFACT_MISSING", name: "video.webm" };
await act(a, "events", { sequence: 2, event: { ...missing, name: "../other" } }, 422);
await act(b, "events", { sequence: 2, event: missing });
// A long report must remain readable in order across nodes, even after settlement.
for (let seq = 3; seq <= 104; seq++) {
    await act(seq % 2 ? a : b, "events", { sequence: seq, event: { seq, type: "LOG", message: String(seq) } });
}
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
    sequence: 105,
};
await act(a, "stop", { proof: { ...proof, sequence: 2 } }, 409);
await act(b, "stop", { proof: { ...proof, attempt_id: randomUUID() } }, 409);
await act(b, "stop", { proof: { ...proof, scope: "windows_job" } }, 409);
await act(a, "stop", { proof: { ...proof, scope: "macos_controlled" } }, 409);
const done = { outcome: "FAILED", manifest: { artifacts: [], eventCount: 104 } };
await act(a, "complete", done, 409);
const stopped = await act(b, "stop", { proof });
assert.equal(stopped.capacity, "RELEASED");
assert.equal((await act(a, "stop", { proof })).capacity, "RELEASED");
const finalized = await act(a, "complete", done);
assert(finalized.receipt);
const closed = await act(b, "reconcile");
assert.equal(closed.receipt, finalized.receipt);
assert.equal(closed.capacity, "RELEASED");
await act(a, "datasets", dataset, 409);
await act(b, "step-files", part, 403);
assert.equal((await act(b, "complete", done)).receipt, finalized.receipt);
await act(b, "complete", { ...done, outcome: "PASSED" }, 409);
const failedReport = await call(a, "reports/" + attemptId, token);
assert.equal(failedReport.outcome, "FAILED");
assert.equal(failedReport.evidence, "INCOMPLETE");
assert.equal(failedReport.eventCount, 104);
assert.equal(failedReport.events.length, 100);
assert.equal(failedReport.nextCursor, 100);
assert.equal(failedReport.hasMore, true);
const more = (host, query, status) => call(host, "reports/" + attemptId + "?" + query, token, undefined, status);
const middle = await more(b, "after=100&limit=2");
assert.equal(middle.receipt, failedReport.receipt);
assert.deepEqual(await cli(a, ws, token, "report", attemptId, "--after", "100", "--limit", "2"), middle);
assert.equal(middle.hasMore, true);
assert.equal(middle.nextCursor, 102);
const last = await more(a, "after=102");
assert.equal(last.hasMore, false);
assert.equal(last.nextCursor, 104);
assert.deepEqual(
    [...failedReport.events, ...middle.events, ...last.events].map((e) => e.seq),
    Array.from({ length: 104 }, (_, i) => i + 1),
);
assert.deepEqual((await more(b, "after=104")).events, []);
for (const bad of ["after=-1", "after=105", "limit=0", "limit=101", "after=1&after=2", "cursor=0"])
    await more(a, bad, 422);
console.log("PASS complete 104-event report replay across APIs and invalid cursor rejection");
await call(a, "reports/" + attemptId, device.token, undefined, 401);
console.log("PASS two-node authorization, publication, claim, fencing, stop and receipt tests");
// Real byte integrity across nodes, wrong digest rejected before metadata becomes visible.
const second = await post(b, { ...claim, requestId: randomUUID() });
const endpoint = "runtime/attempts/" + second.attemptId + "/";
const current = { sessionEpoch, fencingToken: second.fencingToken, leaseToken: second.leaseToken };
await call(a, endpoint + "activate", device.token, current);
const headers = {
    "x-veriq-instance": instance,
    authorization: "Bearer " + device.token,
    "x-lease-token": second.leaseToken,
    "x-fencing-token": second.fencingToken,
};
// Unrestricted single-shot uploads would bypass the immutable stop declaration.
assert.equal(
    (
        await fetch(a + "/api/v1/" + endpoint + "artifacts/" + "a".repeat(64), {
            method: "PUT",
            headers,
            body: "anything",
        })
    ).status,
    404,
);
const stoppedB = {
    ...proof,
    sequence: 1,
    attempt_id: second.attemptId,
    nonce: second.nonce,
    fence: Number(second.fencingToken),
};
// F19. Bind the digest and total to a verified stop. A torn upload is never a readable artifact.
const block = Buffer.alloc(1024 * 1024, 7);
const tail = Buffer.from(randomUUID());
const parts = process.env.VERIQ_TEST_LARGE_UPLOAD === "1" ? 33 : 1;
const whole = Buffer.concat([...Array(parts).fill(block), tail]);
const nextChunk = whole.subarray(block.length, 2 * block.length);
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const hash = sha(whole);
const route = "/api/v1/uploads/" + second.attemptId + "/" + hash;
const evidence = "/api/v1/reports/" + second.attemptId + "/artifacts/" + hash;
const access = { headers: { authorization: "Bearer " + token } };
const cursor = async (base) => {
    const response = await fetch(base + route, { headers });
    assert.equal(response.status, 200);
    return response.json();
};
const put = (base, offset, chunk, sum = sha(chunk)) =>
    fetch(base + route, {
        method: "PUT",
        headers: {
            ...headers,
            "content-type": "application/octet-stream",
            "x-upload-offset": String(offset),
            "x-chunk-sha256": sum,
        },
        body: chunk,
    });
const seal = (base) => fetch(base + route, { method: "POST", headers });
const stop = { ...current, proof: stoppedB, uploads: [{ sha256: hash, size: whole.length }] };
assert.equal((await put(a, 0, block)).status, 409);
await call(a, endpoint + "stop", device.token, { ...stop, uploads: [{ sha256: hash, size: -1 }] }, 422);
await call(a, endpoint + "stop", device.token, { ...stop, uploads: [...stop.uploads, ...stop.uploads] }, 422);
const released = await call(b, endpoint + "stop", device.token, stop);
assert.equal(released.capacity, "RELEASED");
assert.equal(released.phase, "SETTLING");
await call(a, endpoint + "stop", device.token, stop);
await call(a, endpoint + "stop", device.token, { ...stop, uploads: [] }, 409);
assert.equal((await fetch(a + route, { headers: { ...headers, "x-lease-token": randomUUID() } })).status, 409);
assert.equal((await fetch(a + route, { headers: { ...headers, "x-fencing-token": "99999" } })).status, 409);
assert.equal((await put(a, block.length, tail)).status, 409);
assert.equal((await put(a, 0, block, sha(tail))).status, 422);
assert.equal((await cursor(b)).offset, 0);
const twin = await Promise.all([put(a, 0, block), put(b, 0, block)]);
assert.deepEqual(
    twin.map((r) => r.status),
    [200, 200],
);
assert.equal((await put(b, 0, Buffer.alloc(block.length, 1))).status, 409);
assert.equal((await cursor(a)).offset, block.length);
assert.equal((await seal(b)).status, 409);
assert.equal((await fetch(b + evidence, access)).status, 404);
const submit = { ...current, outcome: "ERROR", manifest: { artifacts: [hash], eventCount: 0 } };
await call(a, endpoint + "complete", device.token, submit, 409);
if (process.env.VERIQ_S3_BUCKET) {
    const pulse = setInterval(() => call(a, "runtime/presence", device.token, {}), 4000);
    try {
        await isolatedApi(async ({ api, bucket }) => {
            bucket.disconnect();
            assert.equal((await put(api, block.length, nextChunk)).status, 503);
            assert.equal((await cursor(b)).offset, block.length);
            assert.equal((await fetch(b + evidence, access)).status, 404);
            bucket.restore();
            console.log("PASS S3 connection loss preserved the confirmed offset without publishing partial bytes");
        });
    } finally {
        clearInterval(pulse);
    }
}
for (let n = 1; n <= parts; n++) {
    if (n % 4 === 1) await call(a, "runtime/presence", device.token, {});
    const start = n * block.length;
    const segment = whole.subarray(start, start + block.length);
    assert.equal((await put(n % 2 ? b : a, start, segment)).status, 200);
}
assert.equal((await cursor(a)).offset, whole.length);
assert.equal((await fetch(a + evidence, access)).status, 404);
assert.equal((await seal(a)).status, 200);
assert.equal((await seal(b)).status, 200);
assert.equal((await cursor(b)).complete, true);
assert.equal((await cursor(b)).chunks.length, parts + 1);
await call(b, endpoint + "complete", device.token, { ...submit, manifest: { artifacts: [], eventCount: 0 } }, 409);
const verified = await fetch(b + evidence, access);
assert.equal(verified.status, 200);
assert.deepEqual(Buffer.from(await verified.arrayBuffer()), whole);
await call(a, endpoint + "complete", device.token, submit);
assert.equal((await put(b, block.length, tail)).status, 409);
console.log("PASS stopped upload, duplicate chunk, tamper rejection, cross-node resume, final digest and replay");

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
const evidenceReport = await call(b, "reports/" + second.attemptId, token);
assert.equal(evidenceReport.artifacts.length, 1);
const file = evidenceReport.artifacts[0];
assert.deepEqual(file, { id: file.id, sha256: hash, size: whole.length });
assert.match(file.id, /^[a-f0-9-]{36}$/);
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
await new Promise((resolve) => setTimeout(resolve, 1100));
const scrape = await fetch(a + "/metrics", { headers: { authorization: "Bearer " + token } });
assert.equal(scrape.status, 200);
const measurements = Object.fromEntries(
    (await scrape.text())
        .trim()
        .split("\n")
        .map((line) => line.split(" ")),
);
for (const metric of ["quarantine_age_seconds", "claim_seconds_count", "claim_seconds_sum", "claim_empty_total"]) {
    assert.ok(+measurements["veriq_" + metric] > 0, metric);
}
await call(
    a,
    root + "attempts/" + sibling.attemptId + "/retry",
    token,
    { fencingToken: sibling.fencingToken },
    409,
);
await call(b, verify, token, { ...review, confirmedStopped: false }, 422);
assert.equal((await details()).capacity, "QUARANTINED");
assert.equal((await call(a, verify, token, review)).capacity, "RELEASED");
await call(b, verify, token, review, 409);
const reviewed = await details();
assert.equal(reviewed.outcome, "INCOMPLETE");
assert.equal(reviewed.evidence, "INCOMPLETE");
assert.equal(reviewed.proof.scope, "external_verification");
console.log("PASS revocation, genuine lease expiry, quarantine, retry denial and reviewed release");
