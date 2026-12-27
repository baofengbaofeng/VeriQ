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
    ws = (await call(a, "workspaces", token, { requestId: randomUUID(), name: "Manual " + randomUUID() }))
        .workspaceId,
    root = "workspaces/" + ws + "/";
const route = root + "manual-tests";
const document = await call(a, root + "requirement-documents", token, {
    requestId: randomUUID(),
    key: "DOC_" + randomUUID().toUpperCase(),
    title: "Approval",
    file: {
        name: "manual.md",
        mediaType: "text/markdown",
        dataBase64: Buffer.from("# Scope\n\nApproval required\n").toString("base64"),
    },
});
const fixture = {
    requestId: randomUUID(),
    title: "Manual review",
    documentId: document.documentId,
    steps: [
        { instruction: "Submit order", expected: "Review opened" },
        { instruction: "Save", expected: "Order held" },
    ],
};
const list = (query = "") => call(b, route + query, token);
assert.equal((await list()).total, 0);
for (const [entry, status] of [
    [{ requestId: null }, 422],
    [{ documentId: null }, 422],
    [{ assigneeId: randomUUID() }, 404],
    [{ caseVersionId: randomUUID() }, 404],
    [{ documentId: randomUUID() }, 404],
    [{ steps: [] }, 400],
    [{ title: " " }, 400],
    [{ state: "PASSED" }, 422],
]) {
    await call(a, route, token, { ...fixture, ...entry }, status);
}
assert.equal((await list()).total, 0);
const [original, replay] = await Promise.all([a, b].map((host) => call(host, route, token, fixture)));
assert.deepEqual(original, replay);
assert.equal(original.documentId, document.documentId);
assert.equal(original.state, "PENDING");
assert.equal(original.stepCount, 2);
assert.deepEqual(
    original.steps.map((x) => x.number),
    [1, 2],
);
await call(a, route, token, { ...fixture, title: "Changed" }, 409);
const path = route + "/" + original.id;
assert.deepEqual(await call(b, path, token), original);
async function checkDateBounds(endpoint, record) {
    const at = encodeURIComponent(record.createdAt);
    const matches = async (query) =>
        (await call(b, endpoint + "?q=" + record.id + "&" + query, token)).items.some(
            (item) => item.id === record.id,
        );
    assert.equal(await matches("fromAt=" + at), true);
    assert.equal(await matches("toAt=" + at), false);
    for (const query of [
        "fromAt=2026-06-30T00:00:00",
        "toAt=invalid",
        "fromAt=2026-06-30T00:00:00Z&toAt=2026-06-29T00:00:00Z",
        "fromAt=" + at + "&toAt=" + at,
        "fromAt=" + at + "&to=2026-06-30",
        "from=2026-06-30&toAt=" + at,
    ]) {
        await call(a, endpoint + "?" + query, token, undefined, 422);
    }
    assert.deepEqual(await call(a, endpoint + "/" + record.id, token), record);
}
await checkDateBounds(route, original);
const date = original.createdAt.slice(0, 10);
assert.equal(
    (
        await list(
            "?from=" +
                date +
                "&to=" +
                date +
                "&states=PENDING,FAILED&sort=createdAt:asc,state:desc&assigneeIds=" +
                original.assigneeId,
        )
    ).total,
    1,
);
for (const q of [
    "states=unknown",
    "assigneeIds=bad",
    "state=FAILED&states=PENDING",
    "sort=title:asc",
    "sort=state:asc,state:desc",
    "size=0",
    "extra=true",
])
    await call(b, route + "?" + q, token, undefined, 422);
console.log("PASS manual assignment receipt, submission rollback, requirement revision, filters and pagination");
const email = randomUUID() + "@example.test",
    password = randomUUID();
const invite = await call(a, root + "identity/invite", token, { email, role: "EXECUTOR" });
await call(b, "identity/accept-invite", null, { token: invite.token, password });
const actor = await call(a, "login", null, { email, password });
const pass = { revision: 1, outcome: "PASSED", observation: "" };
const save = (host, url, data, status = 200, who = token, index = 1) =>
    call(host, url + "/steps/" + index, who, data, status, "PUT");
await call(b, route, actor.token, fixture, 403);
await save(b, path, pass, 403, actor.token);
await save(a, path, pass, 422, token, 0);
await save(a, path, { ...pass, outcome: "FAILED" }, 400);
await save(a, path, { ...pass, unknown: true }, 422);
await call(b, path + "/complete", token, { revision: 1 }, 409);
assert.deepEqual(await call(b, path, token), original);
const partial = await save(a, path, pass);
assert.equal(partial.state, "IN_PROGRESS");
assert.equal(partial.steps[0].observation, "");
await save(b, path, pass, 409);
const fail = { revision: 2, outcome: "FAILED", observation: "Could submit without approval" };
await save(b, path, fail, 200, token, 2);
const failed = await call(a, path + "/complete", token, { revision: 3 });
assert.equal(failed.state, "FAILED");
await save(b, path, { ...pass, revision: 4 }, 409);
const retest = { ...fixture, requestId: randomUUID(), retestOfId: original.id, assigneeId: actor.accountId };
for (const patch of [{ steps: [fixture.steps[0]] }, { documentId: undefined }]) {
    await call(a, route, token, { ...retest, ...patch }, 409);
}
const child = await call(b, route, token, retest);
assert.equal(child.retestOfId, failed.id);
assert.equal(child.assigneeId, actor.accountId);
const current = route + "/" + child.id;
await save(b, current, pass, 403);
await save(a, current, pass, 200, actor.token);
await save(b, current, { ...pass, revision: 2 }, 200, actor.token, 2);
assert.equal((await call(a, current + "/complete", actor.token, { revision: 3 })).state, "PASSED");
assert.deepEqual(await call(b, path, token), failed);
assert.equal((await list("?states=FAILED&q=review")).total, 1);
assert.equal((await list("?page=3&size=1")).items.length, 0);
console.log(
    "PASS manual assignee authorization, step revisions, terminal lock, frozen retest instructions " +
        "and preserved failure",
);
const paused = await call(b, route, token, { ...fixture, requestId: randomUUID(), documentId: undefined });
const pausedPath = route + "/" + paused.id;
await save(b, pausedPath, { revision: 1, outcome: "BLOCKED", observation: "Offline" });
const stopped = await call(a, pausedPath + "/complete", token, { revision: 2 });
assert.equal(stopped.state, "BLOCKED");
assert.equal(stopped.steps[1].outcome, undefined);
const defect = await call(a, root + "assets/open-defect", token, {
    manualId: failed.id,
    title: "Missing approval",
});
const unrelated = await call(b, route, token, {
    title: "Unrelated",
    requestId: randomUUID(),
    steps: [fixture.steps[0]],
});
await save(a, route + "/" + unrelated.id, pass);
await call(b, route + "/" + unrelated.id + "/complete", token, { revision: 2 });
const resolveFailure = (manualId) => ({ id: defect.id, expectedRevision: 1, manualId });
await call(a, root + "assets/record-retest", token, resolveFailure(unrelated.id), 409);
const result = await call(b, root + "assets/record-retest", token, resolveFailure(child.id));
assert.equal(result.state, "CLOSED");
const history = await call(a, root + "assets/get-defect", token, { id: defect.id });
assert.equal(history.manualId, failed.id);
assert.deepEqual(
    history.retests.map((row) => row.manualId),
    [child.id],
);
console.log("PASS partial blocked task and defect closure restricted to a linked passing retest");
if (process.env.VERIQ_TEST_WORKSPACE_UI === "1") {
    const { checkManual } = await import("../../e2e/browser/journeys/rust-manual.mjs");
    await checkManual(ws);
}
const { checkDefects, checkLargeAttachments } = await import("./defects.mjs");
await checkDefects({ call, root, a, b, token, actor, failed, child, unrelated, paused });
const { checkQuality } = await import("./dashboard.mjs");
await checkQuality({ call, a, b, root, token, actor });
if (process.env.VERIQ_TEST_LARGE_ATTACHMENTS === "1") {
    await checkLargeAttachments({ call, root, a, b, token, failed });
}

const existing = root + "test-defects/" + defect.id;
await checkDateBounds(root + "test-defects", await call(b, existing, token));
const revise = (body, status = 200, who = token) => call(b, existing, who, body, status, "PATCH");
for (const revision of [2, 3]) {
    const issueKey = "APP-" + revision;
    await revise({ revision, issueKey }, 403, actor.token);
    const saved = await revise({ revision, issueKey });
    assert.equal(saved.revision, revision + 1);
    assert.equal(saved.retestExecutionId, child.id);
    await revise({ revision, issueKey: "stale" }, 409);
    assert.deepEqual(await call(a, existing, token), saved);
    const page = await call(a, root + "test-defects?q=" + issueKey, token);
    assert.equal(page.items[0].retestExecutionId, child.id);
}
assert.equal((await revise({ revision: 4, state: "OPEN" })).retestExecutionId, undefined);
assert.equal((await revise({ revision: 5, issueKey: "APP-5" })).retestExecutionId, undefined);
assert.deepEqual((await call(a, root + "assets/get-defect", token, { id: defect.id })).retests, history.retests);
const retry = await call(a, route, token, { ...retest, requestId: randomUUID() });
await save(a, route + "/" + retry.id, pass, 200, actor.token);
await save(b, route + "/" + retry.id, fail, 200, actor.token, 2);
await call(a, route + "/" + retry.id + "/complete", actor.token, { revision: 3 });
const pending = await call(a, root + "assets/open-defect", token, { manualId: failed.id, title: "Still open" });
const recorded = await call(a, root + "assets/record-retest", token, {
    id: pending.id,
    expectedRevision: 1,
    manualId: retry.id,
});
assert.equal(recorded.state, "OPEN");
const patched = await call(
    b,
    root + "test-defects/" + pending.id,
    token,
    { revision: 2, issueKey: "APP-6" },
    200,
    "PATCH",
);
assert.equal(patched.retestExecutionId, retry.id);
console.log("PASS first issue-key edit retains manual retests and reopening clears the selection");
