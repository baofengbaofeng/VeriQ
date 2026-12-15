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
const login = (email, pw, status) => call(a, "login", null, { email, password: pw }, status);
const admin = await login("admin@example.test", password);
const auth = admin.token;
const directory = "admin/users";
const key = randomUUID();
const user = {
    email: key + "@example.test",
    displayName: "Employee " + key,
    password: randomUUID(),
    systemAdmin: false,
};
const search = (query = "") => call(b, directory + "?q=" + key + query, auth);
assert.equal((await search()).total, 0);
for (const bad of [
    { email: "a@ci.veriq.invalid" },
    { displayName: "  " },
    { password: "测试密码" },
    { systemAdmin: 1 },
    { unknown: true },
]) {
    await call(b, directory, auth, { ...user, ...bad }, 422);
}
assert.equal((await search()).total, 0);
const employee = await call(a, directory, auth, user, 201);
assert.deepEqual(Object.keys(employee).sort(), ["createdAt", "disabled", "displayName", "email", "id", "systemAdmin"]);
assert.equal(employee.email, user.email);
assert.equal(employee.disabled, false);
await call(b, directory, auth, user, 409);
const root = directory + "/" + employee.id;
const self = directory + "/" + admin.accountId;
const update = (path, data, status, as = auth) => call(b, path, as, data, status, "PATCH");
await update(self, { systemAdmin: false }, 409);
await update(self, { disabled: true }, 409);
for (const sub of ["/reset-link", "/sessions/revoke"]) await call(a, self + sub, auth, {}, 409);
for (const patch of [{}, { systemAdmin: null }, { disabled: 1 }, { displayName: "spoof" }])
    await update(root, patch, 422);
for (const filter of [
    "&size=0",
    "&page=0",
    "&sort=id:desc",
    "&sort=disabled:desc,disabled:asc",
    "&permissions=owner",
    "&disabled=1",
    "&q=repeat",
    "&membership=bad",
]) {
    await call(a, directory + "?q=" + key + filter, auth, undefined, 422);
}
const wid = admin.workspaces[0].workspaceId;
const rules =
    "&workspaceId=" +
    wid +
    "&disabled=false&accountRole=standard&permissions=standard&membership=non-member&sort=disabled:asc,createdAt:desc";
const result = await search(rules);
assert.equal(result.total, 1);
assert.equal(result.items[0].isMember, false);
assert.equal((await search("&systemAdmin=true")).total, 0);
assert.equal((await search("&page=2&size=1")).items.length, 0);
const actor = (await login(user.email, user.password)).token;
await call(b, directory, actor, undefined, 403);
await call(b, directory, actor, { ...user, systemAdmin: true }, 403);
await update(self, { disabled: true }, 403, actor);
await call(a, self + "/reset-link", actor, {}, 403);
await call(a, root + "/sessions/revoke", auth, { accountId: admin.accountId }, 422);
await call(b, "me", actor);
await call(a, root + "/sessions/revoke", auth, {});
await call(b, "me", actor, undefined, 401);
const enabled = await login(user.email, user.password);
const issue = async () => {
    const receipt = await call(a, root + "/reset-link", auth, {});
    const link = new URL(receipt.url);
    assert.equal(link.origin, a);
    assert.equal(link.pathname, "/reset/confirm");
    assert.equal(link.search, "");
    assert.ok(Date.parse(receipt.expiresAt) > Date.now());
    const token = new URLSearchParams(link.hash.slice(1)).get("token");
    assert.ok(token?.length >= 64);
    return token;
};
const confirm = (token, newPassword, status) =>
    call(b, "auth/password-reset/confirm", null, { token, newPassword }, status);
const previous = await issue();
const current = await issue();
const changed = randomUUID();
await confirm(previous, changed, 403);
await confirm(current, "short", 422);
await confirm(current, changed, 200);
await confirm(current, randomUUID(), 403);
await call(b, "me", enabled.token, undefined, 401);
await login(user.email, user.password, 401);
const target = (await login(user.email, changed)).token;
const pending = await issue();
await update(root, { disabled: true }, 200);
await login(user.email, changed, 401);
await call(a, "me", target, undefined, 401);
await call(a, root + "/reset-link", auth, {}, 409);
assert.equal((await search("&disabled=true")).total, 1);
await update(root, { disabled: false, systemAdmin: true }, 200);
await confirm(pending, randomUUID(), 403);
await call(a, "me", target, undefined, 401);
const promoted = (await login(user.email, changed)).token;
await call(a, directory, promoted);
const invitation = await call(a, "workspaces/" + wid + "/identity/invite", auth, { email: user.email, role: "VIEWER" });
await call(b, "identity/accept-invite", null, { token: invitation.token, password: changed });
await call(
    b,
    "workspaces/" + wid + "/identity/issue-reset",
    auth,
    { accountId: employee.id, expectedRevision: 1 },
    403,
);
assert.equal((await search("&membership=member&workspaceId=" + wid + "&role=VIEWER")).total, 1);
await call(a, "workspaces", auth, { name: "Owner guard " + randomUUID(), requestId: randomUUID() });
await update(self, { disabled: true }, 409, promoted);
await update(root, { systemAdmin: false }, 200);
await call(a, directory, promoted, undefined, 401);
const audit = await call(b, "admin/audit?q=" + employee.id, auth);
for (const action of ["user.created", "user.updated", "sessions.revoked", "reset.issued", "password.reset"])
    assert.ok(audit.items.some((row) => row.action === action));
for (const secret of [current, previous, pending, changed, user.password])
    assert.ok(!JSON.stringify(audit).includes(secret));
console.log(
    "PASS installation employees, scoped directory, reset rotation, active owner, cross-instance revocation and audit",
);
