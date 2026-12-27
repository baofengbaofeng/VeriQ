// Drive the real stdio process and two loopback HTTP adapters. The employee
// decides in a Web session. Only the original grant can consume its decision.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

const { VERIQ_A: a, VERIQ_B: b, VERIQ_DATABASE_URL, VERIQ_ADMIN_PASSWORD } = process.env;
for (const origin of [a, b]) assert.equal(new URL(origin).hostname, "127.0.0.1");
const login = { email: "admin@example.test", password: VERIQ_ADMIN_PASSWORD };
async function api(host, path, headers, body, status = 200, method = body ? "POST" : "GET") {
    const result = await fetch(host + "/api/v1/" + path, {
        method,
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
    });
    assert.equal(result.status, status, method + " " + path + " " + result.status);
    return result;
}
async function webLogin(credentials) {
    const session = await api(a, "login", { origin: a }, credentials);
    const cookie = session.headers
        .getSetCookie()
        .map((s) => s.split(";")[0])
        .join("; ");
    return { cookie, origin: a, "x-csrf-token": cookie.match(/veriq_csrf=([^;]+)/)[1] };
}
const web = await webLogin(login);
const { cookie } = web;
const cli = { authorization: "Bearer " + (await (await api(a, "login", {}, login)).json()).token };
const read = async (...args) => (await api(...args)).json();
const name = "Approval " + randomUUID();
const { workspaceId } = await read(a, "workspaces", web, { requestId: randomUUID(), name });
const root = "workspaces/" + workspaceId + "/";
const manual = root + "manual-tests";
const test = await read(a, manual, web, {
    title: "Checkout",
    requestId: randomUUID(),
    steps: [{ instruction: "Pay", expected: "Receipt" }],
});
const path = manual + "/" + test.id;
await api(b, path + "/steps/1", web, { revision: 1, outcome: "FAILED", observation: "No receipt" }, 200, "PUT");
const failed = await read(b, path + "/complete", web, { revision: 2 });
assert.equal(failed.state, "FAILED");
const input = { manualId: test.id, expectedRevision: failed.revision, title: "Missing receipt" };
const mint = () => read(a, root + "ai/grant-mcp", web, {});
await api(a, root + "ai/grant-mcp", cli, {}, 403);
const [grant, other] = await Promise.all([mint(), mint()]);
const binary = resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug/veriq-mcp");
function tool(name, args, isError = false, token = grant.token) {
    const rpc = { jsonrpc: "2.0", method: "tools/call", id: 1, params: { name, arguments: args } };
    const output = execFileSync(binary, [], {
        input: JSON.stringify(rpc) + "\n",
        encoding: "utf8",
        timeout: 10000,
        env: { VERIQ_DATABASE_URL, VERIQ_MCP_TOKEN: token },
    });
    const { result } = JSON.parse(output);
    assert.equal(result.isError, isError, name);
    if (!isError) return JSON.parse(result.content[0].text);
}
const proposal = tool("propose", input);
const item = { id: proposal.id };
const review = root + "mcp-operations/" + proposal.id;
const decide = review + "/decision";
const approval = { decision: "APPROVE", payloadHash: proposal.digest };
const view = (await read(b, review, web)).data;
assert.equal(view.payloadHash, proposal.digest);
assert.equal(view.workspaceName, name);
assert.equal(view.status, "PENDING_APPROVAL");
assert.equal(view.diff[0].after, input.title);
assert.deepEqual(view.referenceIds, [test.id]);
assert.equal(
    proposal.reviewPath,
    "/integrations/mcp/review?workspaceId=" + workspaceId + "&operationId=" + proposal.id,
);
const employee = { email: randomUUID() + "@example.test", password: randomUUID() };
const invite = await read(b, root + "identity/invite", cli, { email: employee.email, role: "EDITOR" });
await api(b, "identity/accept-invite", {}, { token: invite.token, password: employee.password });
const peer = await webLogin(employee);
await api(a, review, peer, undefined, 404);
await api(b, decide, peer, approval, 404);
await api(a, review, cli, undefined, 403);
await api(a, decide, cli, approval, 403);
await api(a, decide, { cookie, origin: a }, approval, 403);
await api(a, decide, { ...web, origin: "https://other.invalid" }, approval, 403);
await api(b, decide, web, { ...approval, payloadHash: "0".repeat(64) }, 409);
await api(b, decide, web, { ...approval, title: "replacement" }, 422);
await api(b, decide, web, { ...approval, decision: "YES" }, 422);
assert.equal(tool("approval", item).state, "PENDING");
tool("decide", item, true);
tool("apply", item, true);
async function reviewInBrowser(operation, title, decision) {
    const { checkMcp } = await import("../../e2e/browser/journeys/rust-mcp.mjs");
    await checkMcp({
        baseURL: a,
        language: (await read(a, "account/preferences", web)).language ?? "en",
        login,
        proposal: operation,
        name,
        title,
        decision,
        status: () => tool("approval", { id: operation.id }).state,
    });
}
const browser = process.env.VERIQ_TEST_WORKSPACE_UI === "1";
if (browser) {
    await reviewInBrowser(proposal, input.title, "APPROVE");
    console.log("PASS Chromium MCP review, title comparison, approval and reload without execution");
} else {
    assert.equal((await read(a, decide, web, approval)).data.status, "APPROVED");
}
await api(b, decide, web, approval, 409);
tool("apply", item, true, other.token);
const receipt = tool("apply", item);
assert.ok(receipt.id);
assert.deepEqual(tool("apply", item), receipt);
assert.equal((await read(b, review, web)).data.status, "APPLIED");
const defects = root + "test-defects?page=1&size=25";
const before = await read(a, defects, web);
assert.equal(before.total, 1);
assert.equal(before.items[0].id, receipt.id);
const manualBefore = await read(a, path, web);
const rejectedTitle = "Rejected duplicate receipt";
const reject = tool("propose", { ...input, title: rejectedTitle });
const second = root + "mcp-operations/" + reject.id;
const rejection = { decision: "REJECT", payloadHash: reject.digest };
if (browser) {
    await reviewInBrowser(reject, rejectedTitle, rejection.decision);
    console.log("PASS Chromium MCP rejection, reload and read-only decision");
} else {
    await api(b, second + "/decision", web, rejection);
}
assert.equal((await read(b, second, web)).data.status, "REJECTED");
await api(b, second + "/decision", web, rejection, 409);
await api(a, second + "/decision", web, { ...rejection, decision: "APPROVE" }, 409);
tool("apply", { id: reject.id }, true);
assert.equal(tool("approval", { id: reject.id }).state, "REJECTED");
assert.deepEqual(await read(b, defects, web), before);
assert.deepEqual(await read(b, path, web), manualBefore);
assert.deepEqual(tool("apply", item), receipt);
await api(a, root + "ai/revoke-mcp", web, { id: grant.id });
await api(b, review, web, undefined, 403);
tool("apply", item, true);
console.log(
    "PASS MCP stdio, browser-bound approval, digest and CSRF, rejected edits, scope, receipt and revoked replay",
);
