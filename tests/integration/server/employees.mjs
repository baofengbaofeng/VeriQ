// Two API instances with independent sessions on a disposable installation.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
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
    "&export=true",
    "&size=10&export=true",
    "&size=101&export=true",
    "&size=100&export=1",
    "&size=100&export=",
    "&size=100&export=true&export=true",
    "&size=100&exportScope=spoof",
    "&size=100&export=true&exportPageDigests=spoof",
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
assert.equal(result.exportScope, undefined);
assert.equal(result.exportPageDigests, undefined);
assert.deepEqual(await search(rules + "&export=false"), result);
const download = "&export=true&size=100";
const extract = await search(rules + download);
assert.match(extract.exportScope, /^[0-9a-f]{64}$/);
assert.deepEqual(extract.items, result.items);
assert.deepEqual(extract.exportPageDigests, [createHash("sha256").update(JSON.stringify(result.items)).digest("hex")]);
const beyond = await search(rules + download + "&page=2");
assert.deepEqual(beyond.items, []);
assert.equal(beyond.total, 1);
assert.equal(beyond.exportScope, extract.exportScope);
assert.equal(beyond.exportPageDigests, undefined);
assert.notEqual((await search(download)).exportScope, extract.exportScope);
assert.deepEqual((await search(download + "&disabled=true")).exportPageDigests, []);
assert.equal((await search("&systemAdmin=true")).total, 0);
assert.equal((await search("&page=2&size=1")).items.length, 0);
const actor = (await login(user.email, user.password)).token;
await call(b, directory, actor, undefined, 403);
await call(a, directory + "?q=" + key + download, actor, undefined, 403);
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
// Installation administration alone does not authorize a workspace-scoped download.
const byEmployee = directory + "?q=" + key;
const otherExport = await call(a, byEmployee + download, promoted);
assert.notEqual(otherExport.exportScope, (await search(download)).exportScope);
await call(b, byEmployee + download + "&workspaceId=" + wid, promoted, undefined, 403);
const invitation = await call(a, "workspaces/" + wid + "/identity/invite", auth, { email: user.email, role: "VIEWER" });
await call(b, "identity/accept-invite", null, { token: invitation.token, password: changed });
await call(a, byEmployee + "&workspaceId=" + wid, promoted);
await call(b, byEmployee + download + "&workspaceId=" + wid, promoted, undefined, 403);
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

// Import timestamps deliberately run against the insertion order, with a tie
// at the front. Only the isolated loopback suite can create these fixtures.
if (process.env.VERIQ_TEST_RETENTION_DEFAULTS) {
    const { execFileSync } = await import("node:child_process");
    const db = new URL(process.env.VERIQ_DATABASE_URL);
    assert.equal(db.hostname, "127.0.0.1");
    assert.match(db.pathname, /^\/veriq_(retention_[0-9]+|ci|review_[0-9]+)_test$/);
    // The CI retention account cannot import employees. Use the disposable schema owner for both
    // the synthetic import and its cleanup, without adding INSERT to the fault-injection account.
    const writer = process.env.VERIQ_CI_MYSQL_DEFAULTS ?? process.env.VERIQ_TEST_RETENTION_DEFAULTS;
    const sql = (input) =>
        execFileSync(
            "mysql",
            [
                "--defaults-extra-file=" + writer,
                "--protocol=TCP",
                "--host=127.0.0.1",
                "--port=" + (db.port || 3306),
                "--database=" + db.pathname.slice(1),
            ],
            { input },
        );
    const prefix = "import-" + randomUUID();
    const ids = Array.from({ length: 102 }, () => randomUUID());
    const values = ids.map(
        (id, i) =>
            `('${id}','${prefix}-${i}@example.test','no-login',UTC_TIMESTAMP(6)-INTERVAL ${Math.max(1, i)} SECOND)`,
    );
    const expected = [ids[1], ids[0], ...ids.slice(2, 101)];
    const setBlocked = (id, disabled) => update(directory + "/" + id, { disabled }, 200);
    const digest = (reply) => createHash("sha256").update(JSON.stringify(reply.items)).digest("hex");
    sql(`INSERT INTO veriq_accounts(public_id,email,password_hash,created_at) VALUES ${values.join(",")};`);
    try {
        await setBlocked(ids[101], true);
        for (const workspace of ["", "&workspaceId=" + wid]) {
            const read = (params) => call(a, directory + "?q=" + prefix + "&disabled=false" + workspace + params, auth);
            const preview = await read("&size=2");
            assert.deepEqual(
                preview.items.map((row) => row.id),
                expected.slice(0, 2),
            );
            assert.deepEqual(await read("&size=2&sort=createdAt:desc"), preview);
            assert.equal((await read("&size=2&sort=createdAt:asc")).items[0].id, ids[100]);
            const first = await read(download);
            const last = await read(download + "&page=2");
            assert.deepEqual(
                [...first.items, ...last.items].map((row) => row.id),
                expected,
            );
            assert.deepEqual(first.exportPageDigests, [digest(first), digest(last)]);
            assert.equal(last.exportPageDigests, undefined);
            // A reversible swap leaves both reads of each page individually
            // stable while moving an always-active employee across the boundary.
            await setBlocked(expected[0], true);
            await setBlocked(ids[101], false);
            const changed = await read(download + "&page=2");
            assert.equal(changed.total, 101);
            assert.equal(changed.items[0].id, ids[101]);
            assert.equal(changed.exportScope, first.exportScope);
            assert.notEqual(digest(changed), first.exportPageDigests[1]);
            assert.deepEqual(await read(download + "&page=2"), changed);
            await setBlocked(ids[101], true);
            await setBlocked(expected[0], false);
            assert.deepEqual(await read(download), first);
        }
    } finally {
        sql(`UPDATE veriq_accounts SET deleted=1 WHERE email LIKE '${prefix}-%' AND password_hash='no-login';`);
    }
    console.log("PASS employee import order, creation tie, reverse sort and reversible cross-page replacement");
}
console.log(
    "PASS installation employees, scoped directory, reset rotation, active owner, cross-instance revocation and audit",
);
