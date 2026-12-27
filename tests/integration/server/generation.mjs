import { cli } from "./cli.mjs";
// Use the isolated provider and authenticated servers from model-stream.mjs.
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export async function generation({ api, alternate, session, post, conversationId, interrupted, answer, source }) {
    const prefix = "/api/v1/workspaces/" + session.workspaces[0].workspaceId + "/";
    async function call(path, body, status = 200, host = alternate, token = session.token, base = prefix) {
        const res = await fetch(host + base + path, {
            method: body ? "POST" : "GET",
            headers: { "content-type": "application/json", authorization: "Bearer " + token },
            body: JSON.stringify(body),
        });
        assert.equal(res.status, status, path + " returned " + res.status);
        return res.json();
    }
    const ask = {
        conversationId,
        prompt: "Generate a checkout test",
        purpose: "generate",
        requestKey: randomUUID(),
    };
    ask.contextDigest = (await post("preview", ask)).contextDigest;
    const { turnId } = await post("send", ask);
    for (let i = 0; i < 150; i++) {
        const { status } = await post("events", { turnId, after: 0 }, alternate);
        if (status === "COMPLETED") break;
        assert.equal(status, "RUNNING");
        await sleep(50);
    }
    const key = "GEN_" + randomUUID().toUpperCase();
    const submit = {
        turnId,
        key,
        title: "Generated checkout",
        expectedRevision: 0,
        requestId: randomUUID(),
        expectedSha256: createHash("sha256").update(answer).digest("hex"),
        dependencies: [],
    };
    const save = (data, status, host, token) => call("ai/save-generated-case", data, status, host, token);
    const list = () => call("assets/list-versions", { q: key });
    const before = await post("providers", {});
    const email = randomUUID() + "@example.test",
        password = randomUUID();
    const invite = await call("identity/invite", { email, role: "EDITOR" });
    await call("identity/accept-invite", { token: invite.token, password }, 200, api, session.token, "/api/v1/");
    const other = await call("login", { email, password }, 200, api, session.token, "/api/v1/");
    await save(submit, 404, alternate, other.token);
    const notify = (path, body, status, token = session.token) =>
        call("notifications" + path, body, status, alternate, token, "/api/v1/");
    const replies = await notify("?kinds=AGENT_REPLY&unread=true");
    const message = replies.items.find((r) => r.turnId === turnId);
    assert.equal(message.sessionId, conversationId);
    assert.ok(!replies.items.some((r) => r.turnId === interrupted));
    const seen = { sessionId: conversationId, turnId, workspaceId: session.workspaces[0].workspaceId };
    await notify("/" + message.id, undefined, 404, other.token);
    await notify("/agent-seen", seen, 404, other.token);
    for (let i = 0; i < 2; i++) assert.equal((await notify("/agent-seen", seen)).acknowledged, true);
    assert.ok((await notify("/" + message.id)).readAt);
    await save({ ...submit, key: key.toLowerCase() }, 400);
    await save({ ...submit, turnId: interrupted }, 409);
    await save({ ...submit, expectedSha256: "0".repeat(64) }, 409);
    await save({ ...submit, source: "changed" }, 400);
    await save({ ...submit, expectedRevision: 1 }, 409);
    await save({ ...submit, dependencies: [randomUUID()] }, 404);
    assert.equal((await list()).total, 0);
    const [one, two] = await Promise.all([api, alternate].map((host) => save(submit, 200, host)));
    assert.deepEqual(one, two);
    assert.equal(one.revision, 1);
    assert.equal((await list()).total, 1);
    const version = await call("assets/get-version", { id: one.id });
    assert.equal(version.kind, "CASE");
    assert.deepEqual(version.body, { source });
    assert.equal(JSON.stringify(version).includes(turnId), false);
    await save({ ...submit, title: "substitution" }, 409);
    await save({ ...submit, requestId: randomUUID() }, 409);
    assert.deepEqual((await post("providers", {})).policy, before.policy);
    const request = { caseVersionId: one.id, requestId: randomUUID() };
    await call("publications", { ...request, source: "replacement" }, 422);
    const { compilationId } = await call("publications", request, 202);
    const replay = await cli(
        api,
        session.workspaces[0].workspaceId,
        session.token,
        "publish-case",
        one.id,
        "--request-id",
        request.requestId,
    );
    assert.deepEqual(replay, { compilationId });
    for (let i = 0; i < 300; i++) {
        const result = await call("compilations/" + compilationId);
        assert.notEqual(result.state, "FAILED");
        if (result.state === "PUBLISHED") {
            assert.equal(result.source, source);
            assert.deepEqual(result.dependencies, [one.id]);
            assert.equal(result.title, submit.title);
            console.log(
                "PASS completed private model turn to a reviewed immutable case draft, exact-version " +
                    "compilation and one receipt across APIs",
            );
            return;
        }
        await sleep(150);
    }
    assert.fail("Generated case publication did not finish");
}
