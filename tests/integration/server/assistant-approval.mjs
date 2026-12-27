import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export function reply(body) {
    const prompt = body.messages[0].content;
    const { question, workspaceAgent } = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
    assert.ok(workspaceAgent && typeof workspaceAgent === "object");
    if (question === "Propose the UI cart") return proposal({ key: "UICART" });
    if (question?.startsWith("Draft review ")) return proposal(JSON.parse(question.slice(13)));
    return "Include an empty cart.";
}

function proposal({ key, extra, resourceId, revision, unsafe }) {
    const draft = (key) => ({
        type: "SAVE_RESOURCE_DRAFT",
        resource: {
            kind: "CASE",
            key,
            name: "Cart review",
            content: {
                kind: "CASE",
                document: {
                    schemaVersion: "1.0",
                    title: "Cart cases",
                    caseKey: key,
                    kind: "READ",
                    roleKey: "reader",
                    catalogVersionId: "00000000-0000-4000-8000-000000000000",
                    steps: [{ id: "open", action: "goto", path: "/" }],
                },
            },
        },
    });
    return JSON.stringify({
        reply: "Please review this cart draft.",
        proposal: extra
            ? { type: "SAVE_RESOURCE_DRAFTS", items: [draft(key), draft(extra)] }
            : { ...draft(key), resourceId, revision },
        ...(unsafe ? { receipt: { type: "SAVE_RESOURCE_DRAFT" } } : {}),
    });
}

export async function approvals({ a, b, request, calls, headers, root }) {
    const conversation = await request(a, "sessions", { title: "Approval" }, 201);
    const turns = "sessions/" + conversation.id + "/turns";
    const ask = (spec) =>
        request(a, turns, { requestId: randomUUID(), text: "Draft review " + JSON.stringify(spec) });
    const confirm = (origin, turn, expected = 200, body) =>
        request(origin, turns + "/" + turn.id + "/confirm", body, expected, "POST");
    const key = "CART_" + randomUUID().toUpperCase();
    const first = await ask({ key });
    assert.equal(first.status, "COMPLETED", first.errorCode);
    assert.equal(first.proposal.resource.key, key);
    assert.equal(first.receipt, undefined);
    const count = calls();
    await confirm(b, first, 422, { override: true });
    await request(b, turns, { requestId: randomUUID(), expectedProposalId: first.id, text: "confirm run" }, 422);
    await request(b, turns, { requestId: randomUUID(), text: "确认保存" }, 422);
    const [x, y] = await Promise.all([confirm(a, first), confirm(b, first)]);
    assert.deepEqual(x, y);
    assert.equal(calls(), count);
    assert.equal(x.receipt.revision, 1);
    const resourceId = x.receipt.resourceId;
    const draft = async () => {
        const res = await fetch(b + root.replace(/agent\/$/, "resources/") + resourceId + "/draft", { headers });
        assert.equal(res.status, 200);
        return res.json();
    };
    assert.equal((await draft()).content.document.caseKey, key);
    const edit = await ask({ key, resourceId, revision: 1 });
    const text = { text: "确认保存草稿。", expectedProposalId: edit.id, requestId: randomUUID() };
    const updated = await request(b, turns, text);
    assert.equal(updated.receipt.revision, 2);
    assert.deepEqual(await request(a, turns, text), updated);
    await request(a, turns, { ...text, text: "confirm" }, 409);
    await request(a, turns, { text: "Not a confirmation", requestId: text.requestId }, 409);
    const stale = await ask({ key, resourceId, revision: 1 });
    assert.equal((await confirm(b, stale, 409)).code, "REVISION_CONFLICT");
    assert.equal((await draft()).revision, 2);
    const extra = "ALPHA_" + randomUUID().toUpperCase();
    const collision = await ask({ key: extra, extra: key });
    await confirm(a, collision, 409);
    const group = await ask({ key: extra, extra: "ANOTHER_" + randomUUID().toUpperCase() });
    assert.equal((await confirm(a, collision, 409)).code, "AGENT_PROPOSAL_SUPERSEDED");
    const saved = await confirm(b, group);
    assert.equal(saved.receipt.items.length, 2);
    assert.deepEqual((await request(a, turns + "/" + group.id)).receipt, saved.receipt);
    assert.deepEqual(await confirm(b, first), x);
    const forged = await ask({ key, unsafe: true });
    assert.equal(forged.status, "FAILED");
    assert.equal(forged.proposal, undefined);
    assert.equal(forged.receipt, undefined);
    await confirm(b, forged, 409);
    const pending = await ask({ key: "WITHDRAWN" });
    console.log(
        "PASS explicit draft confirmation across APIs, one receipt, revision conflict, atomic batch " +
            "rollback and supersession",
    );
    return () => confirm(a, pending, 409);
}
