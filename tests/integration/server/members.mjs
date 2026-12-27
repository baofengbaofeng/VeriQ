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
const root = await call(a, "login", null, { email: "admin@example.test", password });
const { workspaceId: wid } = await call(a, "workspaces", root.token, {
    name: "Members " + randomUUID(),
    requestId: randomUUID(),
});
const path = "workspaces/" + wid;
const members = path + "/members";
const issue = (email, role, status) => call(a, path + "/identity/invite", root.token, { email, role }, status);
async function join(role) {
    const email = randomUUID() + "@example.test",
        password = randomUUID();
    const grant = await issue(email, role);
    await call(b, "identity/accept-invite", null, { token: grant.token, password });
    return call(a, "login", null, { email, password });
}
const manager = await join("ADMIN");
const executor = await join("EXECUTOR");
const put = (target, expectedRevision, role, status = "ACTIVE", by = root, code = 200) =>
    call(b, members + "/" + target.accountId, by.token, { expectedRevision, role, status }, code, "PUT");
const remove = (target, expectedRevision, by = root, code = 200) =>
    call(a, members + "/" + target.accountId, by.token, { expectedRevision }, code, "DELETE");
const row = async (target) => (await call(a, members + "?userId=" + target.accountId, root.token)).items[0];
const ids = [manager.accountId, executor.accountId, root.accountId];
const batch = (keys, options = "", actor = root, code = 200) =>
    call(b, members + "?userIds=" + keys.join(",") + options, actor.token, undefined, code);
const keys = (result) => result.items.map((item) => item.userId);
assert.deepEqual(keys(await batch([ids[0]])), [ids[0]]);
assert.deepEqual(keys(await batch(ids, "&active=true&userDisabled=false")), ids);
const hundred = [...ids, ...Array.from({ length: 97 }, () => randomUUID())];
const second = await batch(hundred, "&page=2&size=2");
assert.deepEqual(keys(second), [root.accountId]);
assert.equal(second.total, 3);
assert.equal(second.totalPages, 2);
assert.equal((await batch(hundred, "&page=3&size=2")).items.length, 0);
for (const invalid of [[], [""], ["not-a-uuid"], [ids[0], ""], [ids[0], ids[0]], [...hundred, randomUUID()]]) {
    await batch(invalid, "", root, 422);
}
for (const option of [
    "active=false",
    "userDisabled=true",
    "userId=" + ids[0],
    "userIds=" + ids[0],
    "q=x",
    "sort=role:asc",
]) {
    await batch(ids, "&" + option, root, 422);
}
const elsewhere = await call(a, "workspaces", root.token, {
    name: "Other " + randomUUID(),
    requestId: randomUUID(),
});
const scoped = "workspaces/" + elsewhere.workspaceId + "/members?userIds=" + ids.join(",");
assert.deepEqual(keys(await call(b, scoped, root.token)), [root.accountId]);
await call(b, scoped, executor.token, undefined, 403);
console.log("PASS bounded workspace member batch, original order, count, paging, input rejection and isolation");
assert.equal((await row(root)).role, "OWNER");
await put(root, 1, "VIEWER", "ACTIVE", manager, 403);
await put(root, 1, "ADMIN", "ACTIVE", root, 403);
await put(executor, 1, "OWNER", "ACTIVE", manager, 403);
await remove(root, 1, manager, 403);
await call(
    b,
    path + "/identity/remove-member",
    manager.token,
    { accountId: root.accountId, expectedRevision: 1 },
    403,
);
await call(a, path + "/assets/create-requirement", executor.token, {}, 403);
await call(
    a,
    path + "/runs",
    executor.token,
    { publicationId: randomUUID(), requestId: randomUUID(), matrix: [{}] },
    404,
);
await call(
    a,
    members + "/" + executor.accountId,
    manager.token,
    { role: "OWNER", status: "DISABLED", expectedRevision: 1, extra: 0 },
    422,
    "PUT",
);
assert.equal((await row(executor)).revision, 1);
const revisions = await Promise.all(
    [a, b].map(async (base) => {
        const reply = await fetch(base + "/api/v1/" + members + "/" + executor.accountId, {
            method: "PUT",
            headers: { authorization: "Bearer " + manager.token, "content-type": "application/json" },
            body: JSON.stringify({ role: "EDITOR", status: "ACTIVE", expectedRevision: 1 }),
        });
        return reply.status;
    }),
);
assert.deepEqual(revisions.sort(), [200, 409]);
assert.equal((await row(executor)).revision, 2);
await remove(executor, 1, manager, 409);
const frozen = await put(executor, 2, "VIEWER", "DISABLED", manager);
assert.equal(frozen.revision, 3);
assert.deepEqual(keys(await batch(ids)), [manager.accountId, root.accountId]);
await batch(ids, "", executor, 403);
await call(a, path, executor.token, undefined, 403);
const inactive = await call(a, members + "?active=false&sort=status:asc,role:desc", manager.token);
assert.deepEqual(inactive.items, [frozen]);
const directory = await call(a, "admin/users?workspaceId=" + wid + "&q=" + executor.email, root.token);
assert.equal(directory.items[0].membershipRevision, 3);
assert.equal(directory.items[0].isMember, false);
await issue(executor.email, "VIEWER", 409);
await put(executor, 3, "VIEWER", "ACTIVE", manager);
assert.deepEqual(keys(await batch(ids)), ids);
assert.equal((await call(a, path, executor.token)).role, "VIEWER");
await call(a, path + "/runs", executor.token, {}, 403);
await remove(executor, 4, manager);
assert.deepEqual(keys(await batch(ids)), [manager.accountId, root.accountId]);
await batch(ids, "", executor, 403);
assert.equal(await row(executor), undefined);
await call(b, path, executor.token, undefined, 403);
await put(executor, 5, "VIEWER", "ACTIVE", root, 404);
await put(manager, 1, "OWNER");
assert.equal((await call(a, path, manager.token)).role, "OWNER");
const swap = await Promise.all(
    [
        [a, root, manager, 2],
        [b, manager, root, 1],
    ].map(async ([base, source, target, expectedRevision]) => {
        const reply = await fetch(base + "/api/v1/" + members + "/" + target.accountId, {
            method: "DELETE",
            headers: { authorization: "Bearer " + source.token, "content-type": "application/json" },
            body: JSON.stringify({ expectedRevision }),
        });
        return reply.status;
    }),
);
assert.deepEqual(swap.sort(), [200, 403]);
const visible = await Promise.all(
    [root, manager].map(async (user) =>
        (await call(a, "workspaces", user.token)).items.some((w) => w.workspaceId === wid && w.role === "OWNER"),
    ),
);
assert.equal(visible.filter(Boolean).length, 1);
console.log(
    "PASS five workspace roles, owner protection, simultaneous changes, suspension, reactivation and retirement",
);
