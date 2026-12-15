import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
const { VERIQ_A: a, VERIQ_B: b, VERIQ_ADMIN_PASSWORD: password } = process.env;
for (const base of [a, b]) assert.equal(new URL(base).hostname, "127.0.0.1");
const session = await (
    await fetch(a + "/api/v1/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "admin@example.test", password }),
    })
).json();
const { accountId, token } = session;
const workspaceId = session.workspaces[0].workspaceId;
const event = { id: randomUUID(), action: "viewAccount", outcome: "success", occurredAt: new Date().toISOString() };
const scoped = { ...event, id: randomUUID(), action: "viewReports", workspaceId };
const hidden = { ...scoped, id: randomUUID(), workspaceId: randomUUID() };
const send = async (base, events, status = 200, account = accountId, source = "ui") => {
    const response = await fetch(base + "/api/v1/audit/" + source + "-events", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
        body: JSON.stringify(source === "ui" ? { accountId: account, events } : { events }),
    });
    assert.equal(response.status, status);
    if (status === 200) assert.deepEqual(await response.json(), { accepted: events.map((e) => e.id) });
};
await send(a, [event], 409, randomUUID());
await send(a, [event], 403, accountId, "desktop");
for (const invalid of [
    [],
    Array.from({ length: 51 }, () => ({ ...event, id: randomUUID() })),
    [event, event],
    ...[
        { url: "not permitted" },
        { action: "unknown" },
        { outcome: "unknown" },
        { id: "bad" },
        { occurredAt: "2100-01-01T01:01:00Z" },
        { occurredAt: "invalid" },
    ].map((x) => [{ ...event, ...x }]),
])
    await send(b, invalid, 422);
const batch = [event, scoped, hidden];
await Promise.all([send(a, batch), send(b, [...batch].reverse())]);
await send(b, batch);
const fresh = { ...event, id: randomUUID() };
await send(b, [fresh, { ...event, outcome: "aborted" }], 409);
await send(a, [{ ...fresh, outcome: "denied" }]);
await send(a, [{ ...scoped, workspaceId: randomUUID() }], 409);
console.log("PASS UI audit account, field and batch limits, concurrent replay, conflict rollback and scope");
