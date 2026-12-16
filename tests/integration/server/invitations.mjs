// Two API instances with independent sessions on a disposable installation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
const { VERIQ_A: a, VERIQ_B: b, VERIQ_ADMIN_PASSWORD: password } = process.env;
for (const base of [a, b]) assert.equal(new URL(base).hostname, "127.0.0.1");
async function call(base, path, token, body, status = 200, method = body ? "POST" : "GET") {
    const reply = await fetch(base + "/api/v1/" + path, {
        method,
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
    });
    assert.equal(reply.status, status, method + " " + path.split("?")[0] + " status " + reply.status);
    return reply.json();
}
const login = (email, password) => call(b, "login", null, { email, password });
const root = await login("admin@example.test", password);
const ws = await call(a, "workspaces", root.token, { requestId: randomUUID(), name: "Invitations " + randomUUID() });
const path = "workspaces/" + ws.workspaceId + "/invitations";
const accept = "auth/invitations/accept";
const email = randomUUID() + "@example.test";
const list = (q = "", status) => call(b, path + q, root.token, undefined, status);
const issue = (email, options = {}, status = 201) =>
    call(a, path, root.token, { role: "EXECUTOR", email, sendEmail: false, ...options }, status);
const code = (receipt) => new URLSearchParams(new URL(receipt.invitationUrl).hash.slice(1)).get("token");
assert.equal((await list()).total, 0);
for (const invalid of [
    { role: "OWNER" },
    { role: "owner" },
    { email: "a@ci.veriq.invalid" },
    { sendEmail: 1 },
    { extra: 0 },
])
    await issue(email, invalid, 422);
for (const q of [
    "?role=ADMIN,ADMIN",
    "?role=OWNER",
    "?status=disabled",
    "?sort=email:asc",
    "?page=0",
    "?unknown=name",
    "?q=" + "x".repeat(255),
])
    await list(q, 422);
assert.equal((await list()).total, 0);
const previous = await issue(email);
assert.equal(previous.delivery, "NOT_REQUESTED");
const fresh = await issue(email, { sendEmail: true });
assert.equal(fresh.delivery, "FAILED");
assert.equal(new URL(fresh.invitationUrl).origin, a);
assert.equal(new URL(fresh.invitationUrl).pathname, "/invitations/accept");
const registration = { token: code(fresh), displayName: "Invited Employee", password: randomUUID() };
const pending = await list("?role=EXECUTOR,EDITOR&status=PENDING&sort=role:asc,createdAt:desc");
assert.equal(pending.total, 1);
assert.equal(pending.items[0].id, fresh.id);
assert.equal(Date.parse(fresh.expiresAt) - Date.parse(pending.items[0].createdAt), 7 * 86400000);
assert.equal((await list("?size=1&page=3")).total, 2);
assert.equal((await list("?q=" + encodeURIComponent(email.toUpperCase()))).total, 2);
assert.equal((await list("?q=" + randomUUID())).total, 0);
assert.equal((await list("?status=REVOKED")).items[0].id, previous.id);
assert.ok(!JSON.stringify(await list()).includes("vq_link_"));
await call(a, accept, null, { ...registration, token: code(previous) }, 403);
await call(a, accept, null, { ...registration, displayName: " " }, 422);
await call(a, accept, null, { ...registration, role: "ADMIN" }, 422);
await call(a, accept, root.token, { token: registration.token }, 403);
await call(b, accept, null, { token: registration.token }, 401);
const created = await call(b, accept, null, registration);
assert.equal(created.displayName, registration.displayName);
assert.equal(created.email, email);
assert.equal(created.systemAdmin, false);
await call(a, accept, null, registration, 403);
const user = await login(email, registration.password);
assert.equal(user.workspaces[0].role, "EXECUTOR");
await call(a, path, user.token, undefined, 403);
await call(a, path, user.token, { role: "ADMIN", email }, 403);
await issue(email, {}, 409);
assert.equal((await list("?status=ACCEPTED")).total, 1);
const other = "workspaces/" + root.workspaces[0].workspaceId + "/invitations";
const already = await call(a, other, root.token, { role: "VIEWER", email }, 201);
const token = code(already);
await call(b, accept, null, { ...registration, token, displayName: "Changed" }, 403);
await call(b, accept, root.token, { token }, 403);
assert.equal((await call(b, accept, user.token, { token })).id, created.id);
await call(a, accept, user.token, { token }, 403);
const pendingRemoval = await issue(randomUUID() + "@example.test");
const remove = (base, route, status) =>
    call(base, route + "/" + pendingRemoval.id, root.token, undefined, status, "DELETE");
await remove(a, other, 404);
await remove(b, path, 200);
await remove(a, path, 404);
await call(b, accept, null, { ...registration, token: code(pendingRemoval) }, 403);
const audit = await call(a, "admin/audit?q=" + pendingRemoval.id, root.token);
assert.ok(audit.items.some((r) => r.action === "invitation.revoke"));
assert.ok(!JSON.stringify(audit).includes("vq_link_"));
console.log("PASS invitation statuses, expiry, resend, revocation, existing identity and new employee acceptance");
