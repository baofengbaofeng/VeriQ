import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export function answer(body, key) {
    const prompt = body.messages[0].content;
    if (prompt.startsWith("Connection test")) return JSON.stringify({ basis: key, suggestions: [] });
    const context = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
    assert.ok(!prompt.includes("must-stay-private"));
    if (context.purpose !== "CASE_DRAFT")
        return JSON.stringify({ basis: "trace summary", suggestions: ["check empty cart"] });
    return JSON.stringify({
        kind: "CASE",
        document: {
            schemaVersion: "1.0",
            title: "Generated checkout",
            caseKey: context.candidate?.document.caseKey ?? "checkout",
            kind: "READ",
            roleKey: "reader",
            catalogVersionId: "00000000-0000-4000-8000-000000000000",
            steps: [{ id: "open", action: "goto", path: "/" }],
        },
    });
}

export async function workspaceGeneration({ a, b, session, providerId, workspaceId, pause, resume, seen, calls }) {
    const base = "/api/v1/workspaces/" + workspaceId + "/";
    async function request(origin, path, body, status = 200, method = body === undefined ? "GET" : "POST") {
        const res = await fetch(origin + base + path, {
            method,
            headers: { authorization: "Bearer " + session.token, "content-type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(20000),
        });
        const reply = await res.json();
        assert.equal(res.status, status, path + " got " + res.status + " " + (reply.code ?? ""));
        assert.ok(!JSON.stringify(reply).includes("must-stay-private"));
        return reply;
    }
    const generations = "ai/generations";
    const req = {
        requestId: randomUUID(),
        providerId,
        purpose: "BOUNDARY_SUGGESTION",
        prompt: "Test a cart",
        data: { password: "must-stay-private" },
        versionIds: [],
    };
    const before = calls();
    const preview = await request(a, "ai/context", req);
    assert.equal(preview.context.data.password, "[WITHHELD]");
    assert.equal(calls(), before);
    const reviewed = { ...req, contextHash: preview.contextHash };
    await request(b, generations, { ...reviewed, prompt: "changed after preview" }, 409);
    assert.equal(calls(), before);
    const result = await request(b, generations, reviewed, 201);
    assert.equal(result.status, "SUCCEEDED");
    assert.equal(result.output.basis, "trace summary");
    assert.deepEqual(await request(a, generations, reviewed, 201), result);
    assert.equal(calls(), before + 1);
    await request(a, generations, { ...reviewed, prompt: "reused id" }, 409);
    const path = generations + "/" + result.id;
    const detail = await request(a, path);
    assert.equal(detail.actorId, session.accountId);
    const filter =
        "?period=7D&purpose=BOUNDARY_SUGGESTION&costMin=0.000026&costMax=0.000026&statuses=SUCCEEDED&actorId=" +
        session.accountId;
    const page = await request(a, generations + filter + "&sort=cost:asc,createdAt:desc");
    assert.equal(page.total, 1);
    assert.equal(page.items[0].id, result.id);
    for (const [period, length] of [
        ["7D", 7],
        ["24H", 24],
        ["12M", 12],
        ["30D", 30],
        ["ALL", 1],
    ]) {
        const summary = await request(b, generations + "/usage" + filter.replace("7D", period));
        assert.equal(summary.points.length, length);
        assert.equal(summary.points.at(-1).costUsd, 0.000026);
        assert.equal(summary.points.at(-1).inputTokens, 10);
    }
    await request(a, path + "/review", { decision: "ACCEPT_DRAFT" }, 422);
    assert.equal((await request(b, path + "/review", { decision: "REJECT" })).status, "REJECTED");
    await request(b, path + "/review", { decision: "REJECT" }, 409);
    const generate = async (extra) => {
        const body = { ...req, requestId: randomUUID(), purpose: "CASE_DRAFT", ...extra };
        const ctx = await request(a, "ai/context", body);
        return request(b, generations, { ...body, contextHash: ctx.contextHash }, 201);
    };
    const candidate = await generate({});
    assert.equal(candidate.status, "SUCCEEDED", candidate.errorCode);
    const review = generations + "/" + candidate.id + "/review";
    const selected = { decision: "ACCEPT_DRAFT", key: "GEN_" + randomUUID().toUpperCase(), name: "Reviewed draft" };
    const apply = async (origin) =>
        fetch(origin + base + review, {
            method: "POST",
            headers: { authorization: "Bearer " + session.token, "content-type": "application/json" },
            body: JSON.stringify(selected),
        });
    const responses = await Promise.all([apply(a), apply(b)]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
    const accepted = await responses.find((r) => r.ok).json();
    assert.equal(accepted.resourceState, "DRAFT");
    assert.equal(accepted.revision, 1);
    const target = { resourceId: accepted.resourceId };
    const draft = "resources/" + target.resourceId + "/draft";
    const initial = await request(b, draft);
    assert.equal(initial.content.document.caseKey, selected.key);
    const edit = await generate(target);
    assert.deepEqual(edit.original, initial.content);
    await request(
        b,
        draft,
        {
            revision: 1,
            content: { ...initial.content, document: { ...initial.content.document, title: "Manual correction" } },
        },
        200,
        "PUT",
    );
    await request(a, generations + "/" + edit.id + "/review", { decision: "ACCEPT_DRAFT", revision: 1 }, 409);
    assert.equal((await request(a, draft)).content.document.title, "Manual correction");
    const current = await generate(target);
    assert.equal(
        (await request(a, generations + "/" + current.id + "/review", { decision: "ACCEPT_DRAFT", revision: 2 }))
            .revision,
        3,
    );
    pause();
    const running = generate({});
    await Promise.race([seen(), running.then(() => assert.fail("model not invoked"))]);
    const list = await request(a, generations + "?status=RUNNING");
    assert.equal(list.total, 1);
    const cancel = generations + "/" + list.items[0].id + "/cancel";
    assert.equal((await request(a, cancel, undefined, 200, "POST")).status, "CANCELLED");
    resume();
    const cancelled = await running;
    assert.equal(cancelled.status, "CANCELLED");
    assert.equal(cancelled.costUsd, 0.000026);
    assert.equal(cancelled.output, undefined);
    console.log(
        "PASS approved redacted context, history, UTC usage, concurrent review, stale draft " +
            "rejection and charged cancellation",
    );
}
