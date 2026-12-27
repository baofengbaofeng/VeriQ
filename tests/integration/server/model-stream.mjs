// F26. Interrupt the upstream provider mid-event, then resume the committed turn on another API.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { isolatedApi } from "../distributed/isolated-api.mjs";

import { generation } from "./generation.mjs";
const source = 'export default async function test({ page }) { await page.setContent("<p>checkout</p>"); }';
const answer = ["```typescript", source, "```"].join("\n");
let calls = 0;
let stream;
const sockets = new Set();
const provider = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer fixture-http-model");
    req.resume();
    calls++;
    sockets.add(req.socket);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (calls === 3) {
        const chunk = { choices: [{ delta: { content: answer }, finish_reason: "stop" }] };
        res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
        return;
    }
    stream = res;
    res.write('data: {"choices":[{"delta":{"content":"已确认","reasoning_content":"private"}}]}\r\n\r\n');
});
provider.listen(0, "127.0.0.1");
await once(provider, "listening");
process.env.VERIQ_AI_PROVIDERS = JSON.stringify({
    fixture: {
        model: "test",
        token: "fixture-http-model",
        endpoint: `http://127.0.0.1:${provider.address().port}/model`,
    },
});
async function until(read, done) {
    for (let i = 0; i < 200; i++) {
        const v = await read();
        if (done(v)) return v;
        await sleep(50);
    }
    assert.fail("Timed out waiting for model events");
}
try {
    await isolatedApi(async ({ api }) => {
        const alternate = process.env.VERIQ_B;
        assert.ok(alternate && alternate !== api);
        const login = await fetch(api + "/api/v1/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email: "admin@example.test", password: process.env.VERIQ_ADMIN_PASSWORD }),
        });
        assert.equal(login.status, 200);
        const session = await login.json();
        const path = "/api/v1/workspaces/" + session.workspaces[0].workspaceId + "/ai/";
        async function post(action, body, base = api, sse = false) {
            const res = await fetch(base + path + action, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: "Bearer " + session.token,
                    accept: sse ? "text/event-stream" : "application/json",
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(10000),
            });
            assert.equal(res.status, 200, action);
            if (sse) {
                assert.match(res.headers.get("content-type"), /^text\/event-stream/);
                return res.text();
            }
            return res.json();
        }
        await post("configure", { expectedRevision: 0, provider: "fixture", tokenLimit: 20000, maxOutput: 200 });
        const { id: conversationId } = await post("create-conversation", { title: "Stream recovery" });
        let spent = 0;
        let interrupted;
        for (const withUsage of [false, true]) {
            const ask = { conversationId, prompt: "Draft a test", purpose: "generate", requestKey: randomUUID() };
            const preview = await post("preview", ask);
            assert.doesNotMatch(JSON.stringify(preview), /private|残缺|已确认/);
            ask.contextDigest = preview.contextDigest;
            const { turnId } = await post("send", ask);
            interrupted = turnId;
            const cursor = { turnId, after: 0 };
            const first = await until(
                () => post("events", cursor, alternate),
                (v) => v.items.length > 0,
            );
            assert.equal(first.status, "RUNNING");
            assert.deepEqual(first.items, [{ cursor: 1, text: "已确认" }]);
            const before = await post("providers", {});
            assert.equal(before.policy.reserved, preview.reservation);
            assert.equal(before.policy.spent, spent);
            stream.write('data: {"choices":[{"delta":{"content":"第二段"}}]}\n\n');
            if (withUsage) stream.write('data: {"choices":[],"usage":{"total_tokens":23}}\n\n');
            // No blank line: this is an unfinished event even though one line is valid JSON.
            stream.end('data: {"choices":[{"delta":{"content":"残缺"}}]}\n');
            const after = { turnId, after: first.nextCursor };
            const recovered = await until(
                () => post("events", after, alternate),
                (v) => v.status !== "RUNNING",
            );
            assert.equal(recovered.status, "INCOMPLETE");
            assert.deepEqual(recovered.items, [{ cursor: 2, text: "第二段" }]);
            const sse = await post("events", after, alternate, true);
            assert.equal(sse, 'id: 2\ndata: {"cursor":2,"text":"第二段"}\n\nevent: status\ndata: "INCOMPLETE"\n\n');
            const replay = await Promise.all([post("send", ask), post("send", ask, alternate)]);
            for (const result of replay) assert.deepEqual(result, { turnId, status: "INCOMPLETE" });
            const history = await post("history", { conversationId, page: 1, size: 10 }, alternate);
            assert.equal(history.items[0].answer, "已确认第二段");
            assert.doesNotMatch(JSON.stringify(history), /private|残缺/);
            spent += withUsage ? 23 : preview.reservation;
            const budget = await post("providers", {}, alternate);
            assert.equal(budget.policy.spent, spent);
            assert.equal(budget.policy.reserved, 0);
        }
        assert.equal(calls, 2);
        assert.equal(sockets.size, 1, "streaming POSTs reuse the connection after EOF");
        await generation({ api, alternate, session, post, conversationId, interrupted, answer, source });
        assert.equal(calls, 3);
        console.log(
            "PASS model stream interruption, committed-only SSE replay across APIs, single budget " +
                "settlement with and without usage",
        );
    });
} finally {
    provider.close();
    provider.closeAllConnections();
}
