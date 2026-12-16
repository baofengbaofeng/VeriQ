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
    const chunk = 512 * 1024;
    const bytes = Buffer.concat([Buffer.alloc(chunk, 19), Buffer.from([0, 17, 42, 255])]);
    const file = { name: "审".repeat(251) + ".bin", dataBase64: bytes.toString("base64") };
    const data = {
        title: "Shipping",
        description: "No approval",
        issueKey: "OPS-47",
        requestId: randomUUID(),
        manualExecutionId: failed.id,
        attachments: [file],
    };
    const uploadId = randomUUID();
    const upload = root + "attachment-uploads/" + uploadId;
    const first = {
        purpose: "DEFECT",
        sizeBytes: bytes.length,
        offset: 0,
        dataBase64: bytes.subarray(0, chunk).toString("base64"),
    };
    const last = { ...first, offset: chunk, dataBase64: bytes.subarray(chunk).toString("base64") };
    const reference = { name: file.name, uploadId, sha256: createHash("sha256").update(bytes).digest("hex") };
    const staged = { ...data, attachments: [reference] };
    const put = (host, part, status = 200, who = token) => call(host, upload, who, part, status, "PUT");
    await put(a, first, 403, actor.token);
    await put(b, last, 404);
    for (const patch of [{ purpose: "UNKNOWN" }, { offset: 1 }, { offset: "0" }, { dataBase64: "YQ==" }, { extra: 1 }])
        await put(a, { ...first, ...patch }, 422);
    await put(b, { ...first, sizeBytes: 10 * 1024 * 1024 + 1 }, 413);
    const progress = { uploadId, receivedBytes: chunk, complete: false };
    for (const receipt of await Promise.all([a, b].map((host) => put(host, first)))) {
        assert.deepEqual(receipt, progress);
    }
    await put(b, { ...first, purpose: "REQUIREMENT" }, 409);
    await put(b, { ...first, sizeBytes: bytes.length + 1 }, 409);
    await put(a, { ...first, dataBase64: Buffer.alloc(chunk).toString("base64") }, 409);
    await call(a, path, token, staged, 404);
    const complete = { uploadId, receivedBytes: bytes.length, complete: true };
    assert.deepEqual(await put(b, last), complete);
    assert.deepEqual(await put(a, last), complete);
    const email = randomUUID() + "@example.test";
    const password = randomUUID();
    const invite = await call(a, root + "identity/invite", token, { email, role: "EDITOR" });
    await call(b, "identity/accept-invite", null, { token: invite.token, password });
    const editor = await call(a, "login", null, { email, password });
    await put(a, last, 404, editor.token);
    await call(b, path, editor.token, staged, 404);
    await call(a, path, token, { ...data, attachments: [{ ...reference, sha256: "0".repeat(64) }] }, 409);
    for (const bad of [
        { ...reference, dataBase64: "YQ==" },
        { ...reference, sha256: "bad" },
        { ...reference, mediaType: null },
    ]) {
        await call(a, path, token, { ...data, attachments: [bad] }, 422);
    }
    await call(a, path, token, { ...data, attachments: [reference, reference] }, 422);
    const list = (q = "") => call(a, path + "?q=OPS-47" + q, token);
    await call(b, path, actor.token, data, 403);
    for (const [patch, status] of [
        [{ title: " " }, 422],
        [{ description: "\n" }, 422],
        [{ issueKey: null }, 422],
        [{ state: "OPEN" }, 422],
        [{ caseExecutionId: randomUUID() }, 422],
        [{ attachments: [file, file] }, 400],
        [{ attachments: [{ ...file, name: file.name + "a" }] }, 400],
        [{ attachments: [{ ...file, name: "../invalid" }] }, 400],
        [{ manualExecutionId: child.id }, 409],
    ]) {
        await call(a, path, token, { ...data, ...patch }, status);
    }
    assert.equal((await list()).total, 0);
    const [defect, replay] = await Promise.all([a, b].map((host) => call(host, path, token, staged)));
    assert.deepEqual(await call(b, path, token, data), defect);
    assert.deepEqual(defect, replay);
    assert.equal(defect.state, "OPEN");
    assert.equal(defect.description, data.description);
    assert.equal(defect.manualExecutionId, failed.id);
    await call(b, path, token, { ...data, attachments: [{ ...file, dataBase64: "YQ==" }] }, 409);
    const entry = path + "/" + defect.id;
    const read = () => call(b, entry, token);
    assert.deepEqual(await read(), defect);
    assert.equal(defect.attachments[0].sizeBytes, bytes.length);
    assert.equal(defect.attachments[0].name, file.name);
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

export async function checkLargeAttachments({ call, root, a, b, token, failed }) {
    const chunk = 512 * 1024;
    const path = root + "test-defects";
    const data = { title: "Large files", description: "Byte integrity", manualExecutionId: failed.id };
    // Three maximum-size files exceed the cluster's 32 MiB JSON limit after base64 encoding.
    const attachments = [];
    for (let i = 1; i <= 3; i++) {
        const uploadId = randomUUID();
        const part = Buffer.alloc(chunk, i);
        const hash = createHash("sha256");
        const sizeBytes = 10 * 1024 * 1024;
        for (let offset = 0; offset < sizeBytes; offset += chunk) {
            hash.update(part);
            const response = await call(
                b,
                root + "attachment-uploads/" + uploadId,
                token,
                { purpose: "DEFECT", sizeBytes, offset, dataBase64: part.toString("base64") },
                200,
                "PUT",
            );
            assert.equal(response.receivedBytes, offset + chunk);
            assert.equal(response.complete, offset + chunk === sizeBytes);
        }
        attachments.push({ name: i + ".bin", uploadId, sha256: hash.digest("hex") });
    }
    const large = { ...data, requestId: randomUUID(), issueKey: "LARGE-1", attachments };
    const created = await call(b, path, token, large);
    assert.equal(created.attachments.length, 3);
    for (const item of created.attachments) {
        const result = await fetch(a + "/api/v1/" + path + "/" + created.id + "/attachments/" + item.id, {
            headers: { authorization: "Bearer " + token },
        });
        assert.equal(result.status, 200);
        const digest = createHash("sha256")
            .update(Buffer.from(await result.arrayBuffer()))
            .digest("hex");
        assert.equal(digest, attachments.find((file) => file.name === item.name).sha256);
    }
    console.log("PASS maximum-size chunks, reference submission beyond 32 MiB encoded, verified downloads");
}
