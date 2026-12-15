import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
const { VERIQ_A: a, VERIQ_B: b, VERIQ_ADMIN_PASSWORD: adminPassword } = process.env;
async function call(base, path, auth, body, status = 200, method = body ? "POST" : "GET") {
    const res = await fetch(base + "/api/v1/" + path, {
        method,
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify(body),
    });
    assert.equal(res.status, status, method + " " + path + " returned " + res.status);
    return res.json();
}
const login = async (email, password, status) => call(a, "login", {}, { email, password }, status);
const admin = await login("admin@example.test", adminPassword);
const bearer = (token) => ({ authorization: "Bearer " + token });
const email = randomUUID() + "@example.test";
const password = randomUUID();
const { token } = await call(
    b,
    "workspaces/" + admin.workspaces[0].workspaceId + "/identity/invite",
    bearer(admin.token),
    { email, role: "VIEWER" },
);
await call(a, "identity/accept-invite", {}, { token, password });
const old = await login(email, password);
const latest = await login(email, password);
const auth = bearer(latest.token);
const path = "account/sessions";
const rows = await call(b, path + "?page=1&size=2&sort=createdAt:desc", auth);
assert.equal(rows.total, 2);
assert.deepEqual(
    rows.items.map((r) => r.current),
    [true, false],
);
assert.equal(JSON.stringify(rows).includes(old.token), false);
const [current, other] = rows.items;
for (const item of rows.items) {
    assert.match(item.id, /^[a-f0-9-]{36}$/);
    assert.ok(Date.parse(item.createdAt) < Date.parse(item.expiresAt));
    assert.deepEqual(Object.keys(item).sort(), ["createdAt", "current", "expiresAt", "id", "lastActiveAt"]);
}
assert.deepEqual((await call(a, path + "?q=" + other.id, auth)).items, [other]);
assert.equal((await call(a, path + "?size=1&page=2", auth)).totalPages, 2);
for (const query of ["?size=0", "?owner=2", "?sort=token:desc", "?sort=createdAt:desc,createdAt:asc"])
    await call(b, path + query, auth, undefined, 422);
const revoke = (actor, id, status) => call(a, path + "/" + id, actor, undefined, status, "DELETE");
await revoke(bearer(admin.token), other.id, 404);
await revoke(auth, current.id, 409);
assert.equal((await call(b, path, auth)).total, 2);
await revoke(auth, other.id, 200);
await call(b, "me", bearer(old.token), undefined, 401);
assert.equal((await call(b, path, auth)).total, 1);
const change = { currentPassword: password, newPassword: randomUUID() };
await call(a, "account/password", auth, { ...change, newPassword: "  " }, 422);
await call(a, "account/password", auth, { ...change, newPassword: "四字密码" }, 422);
await call(b, "account/password", auth, { ...change, userId: admin.accountId }, 422);
await call(a, "account/password", auth, { ...change, currentPassword: "wrong" }, 403);
await call(b, "me", auth);
const extra = await login(email, password);
await call(b, "account/password", auth, change);
await login(email, password, 401);
for (const token of [latest.token, extra.token]) await call(a, "me", bearer(token), undefined, 401);
const currentToken = (await login(email, change.newPassword)).token;
await call(a, path + "/revoke", bearer(currentToken), { all: true }, 422);
await call(b, path + "/revoke", bearer(currentToken), {});
await call(a, "me", bearer(currentToken), undefined, 401);
await call(a, "me", bearer(admin.token));
console.log(
    "PASS paged account sessions, cross-user and self protection, password rotation and all-session revocation",
);
