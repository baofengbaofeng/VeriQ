import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
const { VERIQ_A: a, VERIQ_B: b, VERIQ_ADMIN_PASSWORD: password } = process.env;
for (const base of [a, b]) assert.equal(new URL(base).hostname, "127.0.0.1");
async function call(path, token, status = 200, body) {
    const response = await fetch((body ? a : b) + "/api/v1/" + path, {
        method: body ? "POST" : "GET",
        headers: { ...(token && { authorization: "Bearer " + token }), "content-type": "application/json" },
        body: JSON.stringify(body),
    });
    assert.equal(response.status, status, path + " status " + response.status);
    return response.json();
}
const admin = await call("login", null, 200, { email: "admin@example.test", password });
const { token, accountId } = admin;
const workspaceId = admin.workspaces[0].workspaceId;
const ws = "workspaces/" + workspaceId + "/";
const system = "admin/audit";
const local = ws + "audit";
const email = randomUUID() + "@example.test";
const pw = randomUUID();
const invite = await call(ws + "identity/invite", token, 200, { email, role: "VIEWER" });
await call("identity/accept-invite", null, 200, { token: invite.token, password: pw });
const viewer = await call("login", null, 200, { email, password: pw });
const event = {
    id: randomUUID(),
    action: "viewReports",
    outcome: "success",
    occurredAt: new Date().toISOString(),
    workspaceId,
};
const events = [
    event,
    { ...event, id: randomUUID(), outcome: "denied" },
    { ...event, id: randomUUID(), workspaceId: randomUUID() },
];
await call("audit/ui-events", viewer.token, 200, { accountId: viewer.accountId, events });
const q = "?source=ui&actorId=" + viewer.accountId;
const all = await call(system + q + "&period=7D&size=2", token);
assert.equal(all.total, 3);
assert.equal(all.totalPages, 2);
assert.equal(all.trend.unit, "day");
assert.equal(
    all.trend.points.reduce((s, p) => s + p.count, 0),
    3,
);
assert.equal(
    all.daily.reduce((s, p) => s + p.count, 0),
    3,
);
const denied = await call(system + q + "&outcome=denied&workspaceId=" + workspaceId, token);
assert.equal(denied.total, 1);
assert.equal((await call(local + q + "&outcome=denied", token)).total, 1);
assert.equal(denied.items[0].action, "ui.403.viewReports");
assert.equal(denied.items[0].actorId, viewer.accountId);
assert.equal(denied.items[0].workspaceId, workspaceId);
assert.equal(
    (await call(system + q + "&q=VIEWREPORTS&sort=createdAt:asc", token)).items.filter((x) => x.workspaceId === null)
        .length,
    1,
);
for (const path of [system, system + "/options?field=actor", "workspaces/" + randomUUID() + "/audit"])
    await call(path, viewer.token, 403);
const own = await call(local + q + "&period=24H", viewer.token);
assert.equal(own.total, 1);
assert.equal(own.trend.unit, "hour");
assert.equal(own.items[0].outcome, "success");
assert.equal((await call(local + q + "&outcome=denied", viewer.token)).total, 0);
// Use the delivery worker's persisted operation names. The read model must
// classify every stage without allowing clients to forge a domain outcome.
if (process.env.VERIQ_TEST_RETENTION_DEFAULTS) {
    const url = new URL(process.env.VERIQ_DATABASE_URL);
    assert.equal(url.hostname, "127.0.0.1");
    assert.match(url.pathname, /^\/veriq_(retention_[0-9]+|ci|review_[0-9]+)_test$/);
    // CI separates application writes from retention fault injection. Only the schema owner can
    // insert synthetic audit events there. Standalone disposable runs supply a single client file.
    const writer = process.env.VERIQ_CI_MYSQL_DEFAULTS ?? process.env.VERIQ_TEST_RETENTION_DEFAULTS;
    assert.match(workspaceId, /^[a-f0-9-]{36}$/);
    const stages = { SENDING: "pending", RETRY: "pending", DEAD: "failure", UNKNOWN: "unknown", SENT: "success" };
    const values = Object.keys(stages).map(
        (state) => `(@w,UUID(),'delivery-worker','delivery.${state}',UUID(),'1234')`,
    );
    execFileSync(
        "mysql",
        [
            "--defaults-extra-file=" + writer,
            "--protocol=TCP",
            "--host=127.0.0.1",
            "--port=" + url.port,
            "--database=" + url.pathname.slice(1),
        ],
        {
            input: `SET time_zone='+00:00'; SET @w=(SELECT id FROM veriq_workspaces WHERE public_id='${workspaceId}');
            INSERT INTO veriq_audit_events(workspace_id,public_id,actor,operation,request_key,target)
            VALUES ${values.join(",")};`,
        },
    );
    const deliveries = local + "?source=domain&q=delivery.";
    const records = await call(deliveries, token);
    const all = "success,failure,denied,aborted,pending,unknown";
    assert.equal((await call(deliveries + "&outcomes=" + all, token)).total, records.total);
    // Preserve the existing 100-value limit, including repeated choices.
    const maximum = Array(100).fill("pending").join(",");
    assert.equal((await call(deliveries + "&outcomes=" + maximum, token)).total, 2);
    await call(deliveries + "&outcomes=" + maximum + ",pending", token, 422);
    for (const [stage, expected] of Object.entries(stages)) {
        const row = records.items.find((entry) => entry.action === "delivery." + stage);
        assert.equal(row.outcome, expected, stage);
        assert.equal(row.targetId, null);
    }
    const uncertain = await call(deliveries + "&outcomes=unknown,failure&period=7D", token);
    assert.equal(uncertain.total, 2);
    assert.equal(
        uncertain.daily.reduce((sum, p) => sum + p.count, 0),
        2,
    );
    assert.equal((await call(system + "?q=delivery.&outcome=unknown&workspaceId=" + workspaceId, token)).total, 1);
    assert.deepEqual(
        (await call(deliveries, viewer.token)).items.map((row) => row.action),
        ["delivery.SENT"],
    );
    for (const outcome of ["unknown", "pending"]) {
        await call("audit/ui-events", viewer.token, 422, {
            accountId: viewer.accountId,
            events: [{ ...event, id: randomUUID(), outcome }],
        });
    }
    console.log("PASS delivery outcomes, privileged filters, trend and rejected client-only forgery");
}
assert.ok(
    (await call(local + "/options?field=actor&q=" + viewer.accountId, viewer.token)).items.some(
        (x) => x.id === viewer.accountId,
    ),
);
assert.equal((await call(system + "/options?field=workspace&q=" + workspaceId, token)).items[0].id, workspaceId);
assert.ok((await call(local + "?source=domain&actorId=" + accountId, token)).items.length > 0);
const multi = await call(
    system + "?period=12M&sources=ui,desktop&outcomes=success,denied&actorIds=" + viewer.accountId + "," + randomUUID(),
    token,
);
assert.equal(multi.total, 3);
assert.equal(multi.trend.unit, "month");
assert.equal(
    multi.trend.points.reduce((s, p) => s + p.count, 0),
    3,
);
const empty = await call(system + "?period=7D&from=2001-01-01&to=2001-01-08", token);
assert.equal(empty.total, 0);
assert.equal(empty.trend.points.length, 7);
assert.ok(empty.trend.points.every((p) => p.count === 0));
for (const source of ["anonymous", "cookie", "oauth", "device", "service", "mcp", "cli"]) {
    await call(system + "?source=" + source, token, 422);
    await call(local + "?sources=domain," + source, token, 422);
}
await call(system + "?workspaceId=" + workspaceId + "&sources=ui,desktop", token, 422);
await call(system + "?sources=ui,ui", token, 422);
await call(local + "?source=desktop", token, 422);
assert.equal((await call(system + q, token)).total, all.total);
for (const filter of [
    "?page=0",
    "?period=15Y",
    "?source=ui&sources=ui",
    "?actorId=4",
    "?sort=token:desc",
    "?period=24H&fromAt=2000-01-01T00%3A00%3A00Z",
    "?from=2026-01-02&to=2026-01-01",
    "?workspaceId=" + randomUUID(),
    "/options?field=email",
])
    await call(local + filter, token, 422);
console.log(
    "PASS authorized audit records, cross-scope denial, actor options, source filters, daily totals and trends",
);
