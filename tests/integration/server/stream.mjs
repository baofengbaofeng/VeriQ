// Run after the real browser journey. Verify resumption with a fresh connection to
// another API, then invalidate its active session while the response is open.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const { VERIQ_A: a, VERIQ_B: b, VERIQ_ADMIN_PASSWORD: password } = process.env;
for (const base of [a, b]) assert.equal(new URL(base).hostname, "127.0.0.1");
assert.notEqual(a, b);
const post = async (path, body, token) => {
    const res = await fetch(a + "/api/v1/" + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
    });
    assert.equal(res.status, 200);
    return res.json();
};
const session = await post("login", { email: "admin@example.test", password });
const wid = session.workspaces[0].workspaceId;
const open = async (base, after = "0", workspace = wid) =>
    fetch(base + "/api/v1/events?workspaceId=" + workspace, {
        headers: { authorization: "Bearer " + session.token, accept: "text/event-stream", "last-event-id": after },
        signal: AbortSignal.timeout(30000),
        redirect: "error",
    });

async function* events(res) {
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^text\/event-stream/);
    let buffer = "";
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n\n")) !== -1) {
            const frame = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            if (frame.startsWith(":")) continue;
            const id = /^id: *(v2\.[a-f0-9]{64}\.\d+)$/m.exec(frame)?.[1];
            const payload = /^data: *(.*)$/m.exec(frame)?.[1];
            assert.ok(id && payload);
            const data = JSON.parse(payload);
            assert.deepEqual(Object.keys(data).sort(), ["operation", "target"]);
            yield { id, data };
        }
    }
}
assert.equal((await open(a, "0", randomUUID())).status, 403);
assert.equal((await open(b, "-1")).status, 422);
async function disconnects() {
    const response = await fetch(a + "/metrics", { headers: { authorization: "Bearer " + session.token } });
    assert.equal(response.status, 200);
    return Number((await response.text()).match(/^veriq_sse_disconnects_total (\d+)$/m)[1]);
}
const seq = (id) => BigInt(id.split(".")[2]);
const before = await disconnects();
const first = events(await open(a));
const { value: checkpoint } = await first.next();
const { value: inFlight } = await first.next();
assert.ok(seq(inFlight.id) > seq(checkpoint.id));
await first.return();
const until = Date.now() + 10000;
while ((await disconnects()) === before) {
    assert.ok(Date.now() < until, "SSE disconnect was not observed on the serving node");
    await new Promise((resolve) => setTimeout(resolve, 100));
}
for (const bad of ["v3.0", "v2." + "0".repeat(64) + ".1", checkpoint.id + "99999999"])
    assert.equal((await open(b, bad)).status, 422);
const legacy = events(await open(a, "10001"));
assert.deepEqual((await legacy.next()).value, checkpoint);
await legacy.return();
const resumed = events(await open(b, checkpoint.id));
assert.deepEqual((await resumed.next()).value, inFlight);
await post("logout", {}, session.token);
let cursor = seq(inFlight.id);
for await (const event of resumed) {
    // The last authorized batch may already be buffered at logout.
    assert.ok(seq(event.id) > cursor);
    cursor = seq(event.id);
}
assert.equal((await open(a, cursor.toString())).status, 401);
console.log("PASS SSE cross-process cursor replay, ordered delivery, scope and live revocation");
