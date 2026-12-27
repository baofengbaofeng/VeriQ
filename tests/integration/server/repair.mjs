// A live Git mirror and the two isolated API processes from verify.sh.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const { VERIQ_A: a, VERIQ_B: b, VERIQ_ADMIN_PASSWORD: password, VERIQ_EVIDENCE_SOURCES: sources } = process.env;
const { release, handbook } = JSON.parse(sources);
for (const host of [a, b]) assert.equal(new URL(host).hostname, "127.0.0.1");
const root = "workspaces/" + release.workspaceId + "/";
async function call(host, path, body, token, method = body ? "POST" : "GET") {
    const result = await fetch(host + "/api/v1/" + path, {
        method,
        headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
        body: JSON.stringify(body),
        redirect: "error",
    });
    assert.equal(result.status, 200, path + " " + result.status);
    return result.json();
}
const admin = await call(a, "login", { email: "admin@example.test", password });
const run = (path, body, method) => call(a, root + path, body, admin.token, method);
const test = await run("manual-tests", {
    requestId: randomUUID(),
    title: "Repair checkout",
    steps: [{ instruction: "Pay", expected: "Receipt" }],
});
const job = "manual-tests/" + test.id;
await run(job + "/steps/1", { revision: 1, outcome: "FAILED", observation: "No receipt" }, "PUT");
await run(job + "/complete", { revision: 2 });
const defect = await run("test-defects", {
    manualExecutionId: test.id,
    requestId: randomUUID(),
    title: "Checkout failed",
    description: "No receipt",
    attachments: [{ name: "data.bin", dataBase64: "/w==" }],
});
const path = root + "test-defects/" + defect.id + "/repair-context";
const context = (token = admin.token) => call(b, path, undefined, token);
const withheld = (view) => {
    assert.equal(view.repositoryConfigured, false);
    assert.equal(view.sourceRepository, null);
    assert.equal(view.knowledgeRepository, null);
    assert.deepEqual(view.repositoryEvidence, []);
};
withheld(await context());
const capture = (source, commit) =>
    run("assets/capture-evidence", {
        requestId: randomUUID(),
        defectId: defect.id,
        expectedRevision: 1,
        selection: { source, commit },
    });
await capture("handbook", handbook.commit);
withheld(await context());
await capture("release", release.commit);
const view = await context();
assert.equal(view.repositoryConfigured, true);
assert.deepEqual(view.sourceRepository, { url: release.repository.url, ref: release.commit });
assert.equal(view.knowledgeRepository, null);
assert.deepEqual(view.repositoryEvidence, [
    {
        kind: "SOURCE",
        commit: release.commit,
        path: "README.md",
        sha256: release.repository.readmeSha256,
        excerpt: ("Checkout testing guide\n" + "计算".repeat(1100)).slice(0, 2048),
    },
]);
assert.ok(view.suggestedActions.includes("CHECK_SOURCE_REF"));
assert.doesNotMatch(JSON.stringify(view), /private message|example\.test|\.git/);
const email = randomUUID() + "@example.test";
const invitation = await run("identity/invite", { email, role: "VIEWER" });
const user = { email, password: randomUUID() };
await call(b, "identity/accept-invite", { token: invitation.token, password: user.password });
withheld(await context((await call(a, "login", user)).token));
console.log(
    "PASS repair evidence requires a matching capture, a verified README, an immutable commit and " +
        "current workspace permissions",
);
