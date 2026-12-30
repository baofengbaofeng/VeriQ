import { assistantFiles } from "./assistant-files.mjs";
import { approvals } from "./assistant-approval.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
export async function privateAssistant({
    imageSupport,
    a,
    b,
    session,
    workspaceId,
    providerId,
    pause,
    resume,
    seen,
    calls,
}) {
    const root = "/api/v1/workspaces/" + workspaceId + "/agent/";
    const headers = { "content-type": "application/json", authorization: "Bearer " + session.token };
    const send = (origin, path, body, method = body === undefined ? "GET" : "POST") =>
        fetch(origin + root + path, {
            method,
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(20000),
        });
    async function request(origin, path, body, status = 200, method) {
        const res = await send(origin, path, body, method);
        const value = await res.json();
        assert.equal(res.status, status, path + " " + res.status + " " + (value.code ?? ""));
        return value;
    }
    const selection = { agentProviderId: null, defaultProviderId: providerId };
    assert.equal((await request(a, "settings")).providerStatus, "UNCONFIGURED");
    await request(a, "settings", { defaultProviderId: providerId }, 422, "PUT");
    assert.equal((await request(a, "settings", selection, 200, "PUT")).resolvedProviderId, providerId);
    assert.equal((await request(b, "settings")).providerStatus, "READY");
    const chat = await request(a, "sessions", { title: "Cart model" }, 201);
    // Bypass UI defaults and check the actual HTTP boundary on both replicas.
    assert.equal((await request(a, "sessions")).size, 25);
    assert.equal((await request(b, "sessions?size=10")).size, 10);
    assert.equal((await request(b, "sessions?size=100")).size, 100);
    await request(a, "sessions?size=0", undefined, 422);
    await request(b, "sessions?size=101", undefined, 422);
    const path = "sessions/" + chat.id;
    assert.equal((await request(b, path, { title: "Checkout review" }, 200, "PATCH")).title, "Checkout review");
    assert.equal((await request(a, "sessions?archived=false&q=checkout")).items[0].id, chat.id);
    const turns = path + "/turns";
    const data = {
        requestId: randomUUID(),
        text: "Which cart scenarios are missing?",
        domain: "AUTO",
        delegationMode: "AUTO",
    };
    const before = calls();
    pause();
    const stream = await send(a, turns + "/stream", data);
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    let partial = "";
    while (!partial.includes("\n\n")) {
        const frame = await reader.read();
        assert.equal(frame.done, false);
        partial += new TextDecoder().decode(frame.value);
    }
    assert.match(partial, /event: start/);
    const start = JSON.parse(partial.split("data: ")[1].split("\n")[0]);
    assert.equal(start.status, "RUNNING");
    await reader.cancel();
    await seen();
    assert.deepEqual(await request(b, turns, data), start);
    await request(b, turns, { ...data, requestId: randomUUID() }, 409);
    await request(b, turns, { ...data, text: "collision" }, 409);
    resume();
    const detail = turns + "/" + start.id;
    let settled;
    for (let i = 0; i < 100; i++) {
        settled = await request(b, detail);
        if (settled.status !== "RUNNING") break;
        await sleep(80);
    }
    assert.equal(settled.status, "COMPLETED", settled.errorCode);
    assert.equal(settled.reply, "Include an empty cart.");
    const replay = await (await send(b, turns + "/stream", data)).text();
    assert.match(replay, /event: delta/);
    assert.match(replay, /event: done/);
    assert.equal(calls(), before + 1);
    assert.deepEqual((await request(a, turns + "?q=empty")).items, [settled]);
    const archived = await request(b, "sessions", {}, 201);
    await request(a, "sessions/" + archived.id + "/turns/" + start.id, undefined, 404);
    await request(a, "sessions/" + archived.id, undefined, 200, "DELETE");
    assert.ok((await request(b, "sessions?archived=true")).items.some((row) => row.id === archived.id));
    await request(b, "sessions/" + archived.id + "/turns", data, 409);
    const second = await request(a, turns, { ...data, requestId: randomUUID(), text: "Any other cases?" });
    assert.equal(second.status, "COMPLETED");
    assert.equal((await request(a, path + "/tasks")).total, 0);
    await request(b, path + "/tasks", { requestId: randomUUID(), runId: randomUUID() }, 404);
    if (process.env.VERIQ_TEST_WORKSPACE_UI === "1") {
        const { checkAssistant } = await import("../../e2e/browser/journeys/rust-assistant.mjs");
        await checkAssistant(a, workspaceId, session.workspaces.find((w) => w.workspaceId === workspaceId).name);
    }
    if (process.env.VERIQ_TEST_ASSISTANT_RUN) {
        const { followTasks } = await import("./assistant-tasks.mjs");
        await followTasks(request, a, b, path, process.env.VERIQ_TEST_ASSISTANT_RUN);
    }
    await assistantFiles({ imageSupport, a, b, request, send, headers, root, calls });
    const revoked = await approvals({ a, b, request, calls, headers, root });
    const change = { defaultProviderId: null, agentProviderId: null };
    pause();
    const withheld = request(b, turns, { requestId: randomUUID(), text: "This answer will be withheld." }, 409);
    await Promise.race([seen(), withheld.then(() => assert.fail("missing provider request"))]);
    await request(a, "settings", change, 200, "PUT");
    resume();
    await withheld;
    assert.equal((await revoked()).code, "AI_PROVIDER_CHANGED");
    const last = (await request(b, turns)).items.at(-1);
    assert.equal(last.status, "FAILED");
    assert.equal(last.errorCode, "AI_OUTPUT_WITHHELD");
    assert.equal(last.reply, undefined);
    console.log(
        "PASS private assistant sessions, settings, committed SSE start, disconnect and recovery, " +
            "idempotency and withheld reply after settings withdrawal",
    );
}
