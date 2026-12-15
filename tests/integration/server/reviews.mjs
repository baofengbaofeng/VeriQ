import { cli } from "./cli.mjs";
// Two API processes, a live compiler and an isolated workspace.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
const { VERIQ_A: a, VERIQ_B: b, VERIQ_ADMIN_PASSWORD: password } = process.env;
async function api(base, path, token, body, expected = 200) {
    const response = await fetch(base + "/api/v1/" + path, {
        method: body ? "POST" : "GET",
        headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
        body: JSON.stringify(body),
    });
    assert.equal(response.status, expected, path + " returned " + response.status);
    return response.json();
}
const session = await api(a, "login", null, { email: "admin@example.test", password });
const admin = session.token;
const workspace = await api(a, "workspaces", admin, { name: "Reviews", requestId: randomUUID() });
const root = "workspaces/" + workspace.workspaceId + "/";
const email = randomUUID() + "@example.test";
const pwd = randomUUID();
const invite = await api(a, root + "identity/invite", admin, { email, role: "EDITOR" });
const { accountId } = await api(b, "identity/accept-invite", null, { token: invite.token, password: pwd });
const { token } = await api(b, "login", null, { email, password: pwd });
const draft = {
    title: "Reviewed case",
    requestId: randomUUID(),
    source: 'export default async function test({ page }) { await page.setContent("<p>ok</p>"); }',
};
const submit = (base, input, status = 202) => api(base, root + "publications", token, input, status);
const list = (who = admin, status) => api(b, root + "compilations?page=1&size=5", who, undefined, status);
const view = (id) => api(b, root + "compilations/" + id, admin);
for (const invalid of [{ title: " " }, { source: " " }, { decision: "APPROVED" }, { requestId: null }])
    await submit(a, { ...draft, ...invalid }, 422);
await submit(b, { ...draft, dependencies: [randomUUID()] }, 404);
assert.equal((await list()).total, 0);
await list(token, 403);
const [one, two] = await Promise.all([a, b].map((base) => submit(base, draft)));
assert.deepEqual(one, two);
const cid = one.compilationId;
assert.equal((await list()).total, 1);
assert.equal((await list()).items[0].compilationId, cid);
const command = (...args) => cli(b, workspace.workspaceId, admin, ...args);
assert.deepEqual(await command("reviews", "--size", "5"), await list());
await submit(b, { ...draft, source: "changed" }, 409);
const frozen = await view(cid);
assert.equal(frozen.state, "PENDING_REVIEW");
assert.equal(frozen.source, draft.source);
assert.equal(frozen.publicationId, null);
assert.match(frozen.inputSha256, /^[0-9a-f]{64}$/);
const decision = { requestId: randomUUID(), expectedSha256: frozen.inputSha256, decision: "APPROVED" };
const route = "compilations/" + cid + "/review";
await api(a, "workspaces/" + session.workspaces[0].workspaceId + "/" + route, admin, decision, 404);
await api(a, root + route, token, decision, 403);
await api(b, root + route, admin, { ...decision, source: draft.source }, 422);
await api(b, root + route, admin, { ...decision, expectedSha256: "0".repeat(64) }, 409);
assert.deepEqual(await view(cid), frozen);
const [approved, replay] = await Promise.all([a, b].map((base) => api(base, root + route, admin, decision)));
assert.deepEqual(replay, approved);
assert.equal(approved.decision, "APPROVED");
assert.deepEqual(
    await command("review", cid, "approve", "--request-id", decision.requestId, "--sha256", decision.expectedSha256),
    approved,
);
await api(a, root + route, admin, { ...decision, decision: "REJECTED" }, 409);
assert.equal((await list()).total, 0);
for (let i = 0; i < 240; ++i) {
    const row = await view(cid);
    assert.notEqual(row.state, "FAILED");
    if (row.state === "PUBLISHED") break;
    await sleep(250);
}
const pub = await view(cid);
assert.equal(pub.state, "PUBLISHED");
assert.ok(pub.publicationId);
assert.equal(pub.inventory.reviewSha256, frozen.inputSha256);
assert.deepEqual(await submit(b, draft), one);
assert.deepEqual(await api(a, root + route, admin, decision), approved);
const fresh = async () => (await submit(a, { ...draft, requestId: randomUUID() })).compilationId;
const decline = await fresh();
const rejected = { ...decision, requestId: randomUUID(), decision: "REJECTED" };
const rejectPath = root + "compilations/" + decline + "/review";
const declined = await command(
    "review",
    decline,
    "reject",
    "--request-id",
    rejected.requestId,
    "--sha256",
    rejected.expectedSha256,
);
assert.deepEqual(await api(b, rejectPath, admin, rejected), declined);
await api(a, rejectPath, admin, decision, 409);
assert.equal((await view(decline)).state, "REJECTED");
assert.equal((await view(decline)).publicationId, null);
const lost = await fresh();
await api(a, root + "identity/remove-member", admin, { accountId, expectedRevision: 1 });
await api(b, root + "compilations/" + lost + "/review", admin, { ...decision, requestId: randomUUID() }, 403);
assert.equal((await view(lost)).state, "PENDING_REVIEW");
await submit(a, draft, 403);
console.log("PASS publication review, cross-API idempotency, rejection, scope and author revocation");
