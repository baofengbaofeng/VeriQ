import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const file = (name, mediaType, bytes) => ({ name, mediaType, dataBase64: Buffer.from(bytes).toString("base64") });
const png = readFileSync(new URL("../../../apps/desktop/src-tauri/icons/icon.png", import.meta.url));
const privateImage = Buffer.concat([png, Buffer.from("test-metadata-not-for-model")]);

export function inspectMaterials(blocks, anthropic) {
    assert.equal(blocks.length, 2);
    const message = blocks[0].text;
    const { question, materials } = JSON.parse(message.slice(message.indexOf("\n") + 1));
    assert.equal(question, "Review selected sources");
    assert.ok(!message.includes("neighbor-private"));
    assert.ok(!message.includes("test-password"));
    assert.equal(materials[0].content, "[WITHHELD]");
    assert.equal(materials[1].contentTruncated, true);
    assert.equal(materials[2].imageIndex, 0);
    assert.equal(
        materials[3].content,
        Array.from({ length: 12 }, (_, i) => `selected-checkout.md#line:${i + 1}: Checkout rules`).join("\n"),
    );
    assert.equal(blocks[1].type, anthropic ? "image" : "image_url");
    const data = anthropic ? blocks[1].source.data : blocks[1].image_url.url.split(",")[1];
    const bytes = Buffer.from(data, "base64");
    assert.ok(bytes.subarray(0, 8).equals(png.subarray(0, 8)));
    assert.ok(!bytes.includes("test-metadata-not-for-model"));
    return "I used the selected checkout rule.";
}

export async function assistantFiles({ imageSupport, a, b, request, send, headers, root, calls }) {
    const session = await request(a, "sessions", { title: "Private uploads" }, 201);
    const other = await request(b, "sessions", { title: "Other session" }, 201);
    const route = "sessions/" + session.id + "/turns";
    const source = file("selected-checkout.md", "text/markdown", "Checkout rules\n".repeat(12));
    const imported = await fetch(a + root.replace(/agent\/$/, "requirement-documents"), {
        method: "POST",
        headers,
        body: JSON.stringify({
            requestId: randomUUID(),
            key: "SPEC_" + randomUUID().toUpperCase(),
            title: "Checkout rules",
            files: [file("neighbor.md", "text/markdown", "neighbor-private"), source],
        }),
    });
    assert.equal(imported.status, 200);
    const doc = await imported.json();
    const data = {
        text: "Review selected sources",
        requestId: randomUUID(),
        attachments: [
            file("notes.txt", "text/plain", "password=test-password"),
            file("many.csv", "text/csv", "范围,数量\n".repeat(9000)),
            file("capture.png", "image/png", privateImage),
        ],
        requirementDocumentId: doc.documentId,
        requirementAttachmentIds: [doc.originals.find((o) => o.name === source.name).attachmentId],
    };
    const stage = async (purpose) => {
        const uploadId = randomUUID();
        const result = await fetch(b + root.replace(/agent\/$/, "attachment-uploads/") + uploadId, {
            method: "PUT",
            headers,
            body: JSON.stringify({
                purpose,
                offset: 0,
                sizeBytes: privateImage.length,
                dataBase64: data.attachments[2].dataBase64,
            }),
        });
        assert.equal(result.status, 200);
        const { name, mediaType } = data.attachments[2];
        return { name, mediaType, uploadId, sha256: createHash("sha256").update(privateImage).digest("hex") };
    };
    const reference = await stage("ASSISTANT");
    const staged = { ...data, attachments: [...data.attachments.slice(0, 2), reference] };
    const count = calls();
    await request(b, route, { ...staged, attachments: [await stage("DEFECT")] }, 404);
    await request(a, route, { ...staged, attachments: [{ ...reference, sha256: "0".repeat(64) }] }, 409);
    await request(a, route, { ...staged, attachments: Array(10).fill(reference) }, 413);
    for (const bad of [
        file("x".repeat(252) + ".txt", "text/plain", "x"),
        file("../notes.txt", "text/plain", "x"),
        file("notes.md", "text/plain", "x"),
        file("broken.png", "image/png", "x"),
    ]) {
        await request(b, route, { ...data, attachments: [bad] }, 422);
    }
    await request(a, route, { ...data, requirementAttachmentIds: [randomUUID()] }, 404);
    await request(
        a,
        route,
        { ...data, requirementAttachmentIds: [...data.requirementAttachmentIds, ...data.requirementAttachmentIds] },
        422,
    );
    assert.equal(calls(), count);
    await imageSupport(false);
    assert.equal((await request(a, route, data, 422)).code, "AGENT_IMAGE_UNSUPPORTED");
    assert.equal(calls(), count);
    await imageSupport(true);
    const turn = await request(a, route, staged);
    assert.equal(turn.status, "COMPLETED", turn.errorCode);
    assert.equal(turn.reply, "I used the selected checkout rule.");
    assert.deepEqual(await request(b, route, data), turn);
    const replay = await send(b, route + "/stream", staged);
    assert.equal(replay.status, 200);
    assert.match(await replay.text(), /event: done/);
    await request(b, route, { ...data, attachments: data.attachments.toReversed() }, 409);
    assert.equal(calls(), count + 1);
    assert.equal(turn.attachmentDetails.length, 4);
    assert.ok(!JSON.stringify(turn).includes("test-password"));
    for (const [index, item] of turn.attachmentDetails.entries()) {
        const expected = Buffer.from([...data.attachments, source][index].dataBase64, "base64");
        const path = route + "/" + turn.id + "/attachments/" + item.attachmentId;
        const res = await send(b, path);
        assert.equal(res.status, 200);
        assert.equal(
            res.headers.get("content-digest"),
            "sha-256=:" + createHash("sha256").update(expected).digest("base64") + ":",
        );
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), expected);
        assert.equal((await send(a, path.replace(session.id, other.id))).status, 404);
        assert.equal((await send(a, path.replace(turn.id, randomUUID()))).status, 404);
    }
    const empty = { text: "", requestId: randomUUID() };
    await request(a, route, empty, 422);
    await request(a, route, { ...empty, text: "   ", attachments: [source] }, 422);
    assert.equal((await request(b, route, { ...empty, attachments: [source] })).status, "COMPLETED");
    assert.equal(calls(), count + 2);
    console.log("PASS private assistant files, image sanitization, scoped downloads and cross-node chunk replay");
}
