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
const admin = await call(a, "login", null, { email: "admin@example.test", password });
const space = await call(a, "workspaces", admin.token, {
    name: "Policies " + randomUUID(),
    requestId: randomUUID(),
});
const path = "workspaces/" + space.workspaceId;
const route = path + "/role-policy";
const manager = admin.token;
const original = await call(a, route, manager);
assert.deepEqual(original.roles, original.defaults);
assert.deepEqual(original.ownerFixed, ["manage_role_policy", "ownership", "view"]);
assert.equal(original.version, 1);
const issue = async (role) => {
    const email = randomUUID() + "@example.test";
    const invite = await call(a, path + "/identity/invite", manager, { email, role });
    const password = randomUUID();
    await call(b, "identity/accept-invite", null, { token: invite.token, password });
    return call(b, "login", null, { email, password });
};
const viewer = await issue("VIEWER");
const staff = await issue("ADMIN");
const editor = await issue("EDITOR");
const executor = await issue("EXECUTOR");
for (const [role, actor] of Object.entries({
    OWNER: admin,
    ADMIN: staff,
    EDITOR: editor,
    EXECUTOR: executor,
    VIEWER: viewer,
})) {
    const scope = await call(a, path, actor.token);
    assert.deepEqual(scope.permissions, original.defaults[role]);
}
// Method dispatch must not interpret a write as a directory request.
await call(a, path + "/devices", viewer.token, { name: "denied" }, 403);
await call(a, path + "/devices/" + randomUUID() + "/quota", viewer.token, undefined, 403);
await call(a, path + "/devices/" + randomUUID() + "/unknown", manager, {}, 404);
const metrics = (token) => fetch(a + "/metrics", { headers: { authorization: "Bearer " + token } });
assert.equal((await metrics(staff.token)).status, 403);
const sample = await metrics(manager);
assert.equal(sample.status, 200);
const values = Object.fromEntries(
    (await sample.text())
        .trim()
        .split("\n")
        .map((line) => line.split(" ")),
);
assert.equal(values.veriq_mysql_pool_max, "24");
for (const [name, limit] of Object.entries({ api: 12, runtime: 6, transfer: 3, ai: 3 })) {
    assert.equal(+values["veriq_mysql_" + name + "_pool_max"], limit);
    assert.ok(+values["veriq_mysql_" + name + "_pool_size"] <= limit);
}
assert.ok(+values.veriq_mysql_api_pool_size >= 1);
assert.ok(+values.veriq_mysql_pool_size >= 1 && +values.veriq_mysql_pool_size <= 24);
assert.ok(+values.veriq_mysql_pool_idle >= 0);
for (const metric of [
    "outbox_pending",
    "outbox_age_seconds",
    "delivery_retry",
    "recovery_uncertain",
    "source_pools",
    "source_reads",
    "mysql_row_lock_waits_total",
    "mysql_row_lock_milliseconds_total",
    "mysql_deadlocks_available",
])
    assert.ok(+values["veriq_" + metric] >= 0, metric);
if (values.veriq_mysql_deadlocks_available === "1") assert.ok(+values.veriq_mysql_deadlocks_total >= 0);
else assert.equal(values.veriq_mysql_deadlocks_total, undefined);
const resource = { id: randomUUID(), parentId: randomUUID() };
await call(a, path + "/assets/get-source", editor.token, resource, 404);
await call(b, path + "/assets/get-source", viewer.token, resource, 403);
const save = (roles, version = 1, status = 422, auth = manager) =>
    call(b, route, auth, { version, roles }, status, "PUT");
for (const role of ["ADMIN", "VIEWER", "EXECUTOR", "EDITOR"])
    await save({ ...original.roles, [role]: ["view", "ownership"] });
for (const remove of original.ownerFixed)
    await save({ ...original.roles, OWNER: original.roles.OWNER.filter((p) => p !== remove) });
for (const invalid of [[], ["view", "view"], ["private_dispatch"], ["unknown"]]) {
    if (!invalid.length) await save({ OWNER: original.roles.OWNER });
    else await save({ ...original.roles, ADMIN: invalid });
}
assert.deepEqual(await call(b, route, manager), original);
await call(a, route, staff.token, undefined, 403);
await save(original.roles, 1, 403, staff.token);
const staged = await call(a, path + "/identity/invite", staff.token, {
    email: randomUUID() + "@example.test",
    role: "VIEWER",
});
const device = await call(a, path + "/devices", staff.token, { name: "pending enrollment", quota: 1 });
const redeem = (base) => call(base, "runtime/enroll", null, { enrollmentToken: device.enrollmentToken }, 403);
const pending = async () => {
    assert.equal((await call(b, path + "/devices/" + device.runtimeId, manager)).enrolled, false);
};
// Enrollment alone does not make a device eligible for plans. Neither broad
// visibility nor client-supplied IDs grant access to plan and token choices.
const eligible = path + "/devices?purpose=PLAN&ids=" + device.runtimeId;
assert.equal((await call(a, eligible, manager)).total, 0);
await call(a, eligible, viewer.token, undefined, 403);
await call(a, eligible, executor.token, undefined, 403);
await call(a, eligible + "&includeRevoked=true", manager, undefined, 422);
await call(a, eligible + "," + device.runtimeId, manager, undefined, 422);
await call(
    a,
    path + "/devices?ids=" + Array.from({ length: 21 }, () => randomUUID()).join(","),
    manager,
    undefined,
    422,
);
const tokenPlans = path + "/execution-plans?purpose=TOKEN&ids=";
assert.equal((await call(b, tokenPlans + randomUUID(), manager)).total, 0);
await call(a, tokenPlans + randomUUID(), editor.token, undefined, 403);
await call(a, tokenPlans + Array.from({ length: 51 }, () => randomUUID()).join(","), manager, undefined, 422);
await call(b, path + "/execution-plans", executor.token, {}, 403);
assert.equal((await call(a, path + "/execution-plans", manager)).total, 0);
for (const field of ["trust", "sharing", "lastSeenAt", "createdAt", "name"]) {
    for (const direction of ["asc", "desc"]) {
        const page = await call(a, path + "/devices?sort=" + field + ":" + direction + "&size=1", manager);
        assert.equal(page.items[0].runtimeId, device.runtimeId);
    }
}
for (const sort of [
    "unknown:asc",
    "trust:asc,trust:desc",
    "name:asc,sharing:asc",
    "trust:ASC",
    "createdAt:desc,createdAt:asc",
    "createdAt:asc&sort=createdAt:asc",
]) {
    await call(a, path + "/devices?sort=" + sort, manager, undefined, 422);
}
const replacement = {
    ...original.roles,
    ADMIN: ["view"],
    VIEWER: ["view", "execute"],
    EDITOR: [],
    EXECUTOR: ["view", "manage_members"],
};
const events = a + "/api/v1/events?workspaceId=" + space.workspaceId;
const headers = { authorization: "Bearer " + editor.token, accept: "text/event-stream" };
const stream = await fetch(events, { headers, signal: AbortSignal.timeout(15000) });
assert.equal(stream.status, 200);
const races = await Promise.all(
    [a, b].map(async (base) => {
        const result = await fetch(base + "/api/v1/" + route, {
            method: "PUT",
            headers: { authorization: "Bearer " + manager, "content-type": "application/json" },
            body: JSON.stringify({ version: 1, roles: replacement }),
        });
        return result.status;
    }),
);
assert.deepEqual(races.sort(), [200, 409]);
await stream.arrayBuffer();
assert.equal((await fetch(events, { headers, signal: AbortSignal.timeout(5000) })).status, 403);
const current = await call(b, route, manager);
assert.equal(current.version, 2);
await redeem(a);
await pending();
assert.deepEqual(current.roles.EDITOR, []);
await call(a, path + "/assets/get-source", executor.token, resource, 403);
await call(b, path + "/invitations", executor.token);
await call(b, path + "/identity/invite", executor.token, { email: randomUUID() + "@example.test", role: "VIEWER" });
await call(a, route, executor.token, undefined, 403);
const workspaces = await call(a, "workspaces", editor.token);
assert.ok(!workspaces.items.some((w) => w.workspaceId === space.workspaceId));
await call(a, path, editor.token, undefined, 403);
await call(b, path + "/invitations", staff.token, undefined, 403);
await call(b, path + "/identity/invite", staff.token, { email: randomUUID() + "@example.test", role: "VIEWER" }, 403);
await call(a, "identity/accept-invite", null, { token: staged.token, password: randomUUID() }, 403);
await call(b, path + "/audit", viewer.token, undefined, 403);
const launch = { requestId: randomUUID(), publicationId: randomUUID(), matrix: [{}] };
await call(b, path + "/runs", viewer.token, launch, 404);
await call(b, path + "/assets/create-requirement", viewer.token, {}, 403);
assert.deepEqual((await call(b, path, viewer.token)).permissions, ["execute", "view"]);
await save(original.roles, 1, 409);
const restored = await save(original.roles, 2, 200);
assert.deepEqual(restored.roles, original.roles);
await redeem(b);
await pending();
const fresh = await call(b, path + "/devices", staff.token, { name: "fresh enrollment", quota: 1 });
assert.equal(
    (await call(a, "runtime/enroll", null, { enrollmentToken: fresh.enrollmentToken })).runtimeId,
    fresh.runtimeId,
);
const sorted = path + "/devices?size=1&sort=sharing:asc,trust:asc,lastSeenAt:desc,createdAt:asc&page=";
const directory = await Promise.all([1, 2].map((page) => call(b, sorted + page, manager)));
assert.equal(directory[0].total, 2);
assert.deepEqual(
    new Set(directory.map((page) => page.items[0].runtimeId)),
    new Set([device.runtimeId, fresh.runtimeId]),
);
if (process.env.VERIQ_TEST_RETENTION_DEFAULTS) {
    // Simulate an imported device created a microsecond before the first row.
    // Equal times must still give distinct and repeatable single-row pages.
    const { execFileSync } = await import("node:child_process");
    const db = new URL(process.env.VERIQ_DATABASE_URL);
    assert.equal(db.hostname, "127.0.0.1");
    assert.match(db.pathname, /^\/veriq_(retention_[0-9]+|ci|review_[0-9]+)_test$/);
    const first = device.runtimeId;
    const second = fresh.runtimeId;
    for (const id of [space.workspaceId, first, second]) assert.match(id, /^[0-9a-f-]{36}$/);
    const seedCreationTimes = (tie) => {
        const input = `UPDATE veriq_runtimes
            SET created_at=TIMESTAMPADD(MICROSECOND,IF(public_id='${first}',0,${tie ? 0 : -1}),UTC_TIMESTAMP(6))
            WHERE workspace_id=(SELECT id FROM veriq_workspaces WHERE public_id='${space.workspaceId}')
              AND public_id IN ('${first}','${second}')`;
        execFileSync(
            "mysql",
            [
                "--defaults-extra-file=" + process.env.VERIQ_TEST_RETENTION_DEFAULTS,
                "--protocol=TCP",
                "--host=127.0.0.1",
                "--port=" + (db.port || 3306),
                "--database=" + db.pathname.slice(1),
            ],
            { input },
        );
    };
    const order = async (sort) => {
        const base = path + "/devices?size=1" + (sort ? "&sort=" + sort : "");
        const pages = [await call(a, base + "&page=1", manager), await call(b, base + "&page=2", manager)];
        assert.ok(pages.every((page) => page.total === 2));
        return pages.map((page) => page.items[0].runtimeId);
    };
    seedCreationTimes(false);
    assert.deepEqual(await order(""), [first, second]);
    assert.deepEqual(await order("createdAt:desc"), [first, second]);
    assert.deepEqual(await order("createdAt:asc"), [second, first]);
    seedCreationTimes(true);
    assert.deepEqual(await order(""), [second, first]);
    assert.deepEqual(await order("createdAt:asc"), [second, first]);
}
console.log("PASS role revocation blocks outstanding device enrollment even after permissions are restored");
await call(a, path + "/runs", viewer.token, launch, 403);
await call(a, path, editor.token);
await call(a, "identity/accept-invite", null, { token: staged.token, password: randomUUID() }, 403);
console.log(
    "PASS owner fixed recovery, policy compare-and-swap, cross-node grants and revocation, no stale " +
        "invitation resurrection",
);
