import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";

export async function checkDefects({ call, root, a, b, token, actor, failed, child, unrelated, paused }) {
    const path = root + "test-defects",
        options = path + "/execution-options?";
    const eligible = await call(b, options + "source=MANUAL&executionId=" + failed.id, token);
    assert.deepEqual(eligible.items, [{ id: failed.id, title: failed.title, outcome: "FAILED" }]);
    assert.equal((await call(a, options + "source=MANUAL&executionId=" + child.id, token)).total, 0);
    assert.equal((await call(a, options + "source=AUTOMATED", token)).total, 0);
    await call(a, options + "source=bad", token, undefined, 422);
    const bytes = Buffer.from([0, 17, 42, 255]);
    const file = { name: "review.bin", dataBase64: bytes.toString("base64") };
    const data = {
        title: "Shipping",
        description: "No approval",
        issueKey: "OPS-47",
        requestId: randomUUID(),
        manualExecutionId: failed.id,
        attachments: [file],
    };
    const list = (q = "") => call(a, path + "?q=OPS-47" + q, token);
    await call(b, path, actor.token, data, 403);
    for (const [patch, status] of [
        [{ title: " " }, 422],
        [{ description: "\n" }, 422],
        [{ issueKey: null }, 422],
        [{ state: "OPEN" }, 422],
        [{ caseExecutionId: randomUUID() }, 422],
        [{ attachments: [file, file] }, 400],
        [{ attachments: [{ ...file, name: "../invalid" }] }, 400],
        [{ manualExecutionId: child.id }, 409],
    ]) {
        await call(a, path, token, { ...data, ...patch }, status);
    }
    assert.equal((await list()).total, 0);
    const [defect, replay] = await Promise.all([a, b].map((host) => call(host, path, token, data)));
    assert.deepEqual(defect, replay);
    assert.equal(defect.state, "OPEN");
    assert.equal(defect.description, data.description);
    assert.equal(defect.manualExecutionId, failed.id);
    await call(b, path, token, { ...data, attachments: [{ ...file, dataBase64: "YQ==" }] }, 409);
    const entry = path + "/" + defect.id;
    const read = () => call(b, entry, token);
    assert.deepEqual(await read(), defect);
    assert.equal(defect.attachments[0].sizeBytes, bytes.length);
    const attachment = entry + "/attachments/" + defect.attachments[0].id;
    const response = await fetch(b + "/api/v1/" + attachment, { headers: { authorization: "Bearer " + token } });
    assert.equal(response.status, 200);
    assert.equal(
        response.headers.get("content-digest"),
        `sha-256=:${createHash("sha256").update(bytes).digest("base64")}:`,
    );
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    await call(b, entry + "/attachments/" + randomUUID(), token, undefined, 404);
    assert.equal((await call(b, entry + "/repair-context", token)).logCount, 0);
    assert.equal((await list("&source=MANUAL&state=OPEN,CLOSED&sort=state:asc,createdAt:desc")).total, 1);
    assert.equal((await list("&source=AUTOMATED")).total, 0);
    await list("&size=1&page=2").then((r) => assert.equal(r.items.length, 0));
    console.log(
        "PASS defect intake, two-node idempotency, attachment digest conflicts, byte retrieval and filtered directory",
    );
    const patch = (host, body, status = 200, who = token) => call(host, entry, who, body, status, "PATCH");
    const close = { state: "CLOSED", retestExecutionId: child.id };
    await patch(a, { revision: 1, ...close }, 409);
    await patch(b, { revision: 1, state: "IN_PROGRESS" }, 403, actor.token);
    await patch(a, { revision: 1, bogus: true }, 422);
    await call(
        a,
        root + "assets/record-retest",
        token,
        { id: defect.id, expectedRevision: 1, manualId: child.id },
        409,
    );
    assert.deepEqual(await read(), defect);
    await patch(b, { revision: 1, state: "IN_PROGRESS" });
    await patch(a, { revision: 1, issueKey: "stale" }, 409);
    const ready = await patch(a, { revision: 2, state: "READY_FOR_RETEST", issueKey: "OPS-48" });
    const valid = await call(b, options + "defectId=" + defect.id, token);
    assert.deepEqual(
        valid.items.map((x) => x.id),
        [child.id],
    );
    await patch(a, { revision: 3, state: "CLOSED" }, 422);
    await patch(b, { revision: 3, ...close, retestExecutionId: unrelated.id }, 409);
    await patch(b, { revision: 3, ...close, retestExecutionId: paused.id }, 409);
    assert.deepEqual(await read(), ready);
    const selected = await patch(a, { revision: 3, retestExecutionId: child.id });
    assert.equal(selected.state, "READY_FOR_RETEST");
    assert.equal(selected.retestExecutionId, child.id);
    const done = await patch(b, { revision: 4, ...close });
    assert.equal(done.state, "CLOSED");
    assert.equal(done.issueKey, "OPS-48");
    assert.equal(done.manualExecutionId, failed.id);
    assert.equal(done.retestExecutionId, child.id);
    const opened = await patch(a, { revision: 5, state: "OPEN" });
    assert.equal(opened.retestExecutionId, undefined);
    const history = await call(a, root + "assets/get-defect", token, { id: defect.id });
    assert.deepEqual(
        history.retests.map((x) => x.manualId),
        [child.id],
    );
    console.log(
        "PASS defect transitions, revision conflict, closure gate, reopened evidence and immutable retest history",
    );
}
