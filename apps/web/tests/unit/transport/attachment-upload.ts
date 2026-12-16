import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { uploadAttachment } from "../../../src/transport/attachment-upload";

const workspace = crypto.randomUUID();
const path = `/api/v1/workspaces/${workspace}/attachment-uploads/`;
const chunkBytes = 512 * 1024;

// Cover both the exact boundary and the short tail. A proxy sees the encoded JSON size, while the server
// acknowledges offsets in original file bytes. The returned reference must contain no part of the file body.
for (const [purpose, size] of [
    ["DEFECT", 2 * chunkBytes + 1],
    ["REQUIREMENT", 2 * chunkBytes],
    ["ASSISTANT", 17],
] as const) {
    test(`${purpose} sends bounded ordered chunks and references only the verified original`, async (t) => {
        const original = Buffer.alloc(size, "abcde");
        const file = new File([original], "notes.md");
        const controller = new AbortController();
        let uploadId: string | undefined;
        let receivedBytes = 0;
        t.mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
            uploadId ??= url.slice(path.length);
            assert.match(uploadId, /^[a-f0-9-]{36}$/);
            assert.equal(url, path + uploadId);
            assert.equal(options.method, "PUT");
            assert.equal(options.signal, controller.signal);
            assert.equal(options.credentials, "same-origin");
            assert.ok(new Headers(options.headers).has("X-CSRF-Token"));
            assert.ok(typeof options.body === "string" && Buffer.byteLength(options.body) < 1024 * 1024);
            const bytes = original.subarray(receivedBytes, receivedBytes + chunkBytes);
            assert.ok(bytes.length);
            assert.deepEqual(JSON.parse(options.body), {
                purpose,
                sizeBytes: size,
                offset: receivedBytes,
                dataBase64: bytes.toString("base64"),
            });
            receivedBytes += bytes.length;
            return Response.json({ uploadId, receivedBytes, complete: receivedBytes === size });
        });
        const ref = await uploadAttachment(workspace, purpose, file, controller.signal);
        assert.equal(receivedBytes, size);
        assert.deepEqual(ref, {
            name: file.name,
            uploadId,
            sha256: createHash("sha256").update(original).digest("hex"),
        });
    });
}

// A mismatched receipt must halt the upload before any remaining bytes or final reference reach the server.
for (const bad of [{ uploadId: crypto.randomUUID() }, { receivedBytes: 1 }, { complete: true }]) {
    test(`rejects wrong ${Object.keys(bad)[0]} in a successful response`, async (t) => {
        const send = t.mock.method(globalThis, "fetch", (url: string) =>
            Response.json({ uploadId: url.slice(path.length), receivedBytes: chunkBytes, complete: false, ...bad }),
        );
        await assert.rejects(uploadAttachment(workspace, "DEFECT", new File([Buffer.alloc(chunkBytes + 1)], "a")));
        assert.equal(send.mock.callCount(), 1);
    });
}

test("switching workspaces during upload prevents the next chunk", async (t) => {
    const controller = new AbortController();
    const send = t.mock.method(globalThis, "fetch", (url: string) => {
        controller.abort();
        return Response.json({ uploadId: url.slice(path.length), receivedBytes: chunkBytes, complete: false });
    });
    const file = new File([Buffer.alloc(chunkBytes + 1)], "a");
    await assert.rejects(uploadAttachment(workspace, "ASSISTANT", file, controller.signal), { name: "AbortError" });
    assert.equal(send.mock.callCount(), 1);
});

// Replaying a lost receipt uses the same upload ID, offset and body. Restarting the file would leave
// an orphaned transfer and cause earlier acknowledged chunks to cross the gateway again.
test("a lost second chunk receipt retries only that chunk", async (t) => {
    const file = new File([Buffer.alloc(chunkBytes + 7)], "retry.txt");
    const calls: { url: string; body: string }[] = [];
    t.mock.method(globalThis, "fetch", (url: string, options: RequestInit) => {
        const body = String(options.body);
        calls.push({ url, body });
        if (calls.length === 2) return new Response("Gateway timeout", { status: 504 });
        const complete = JSON.parse(body).offset === chunkBytes;
        return Response.json({
            uploadId: url.slice(path.length),
            receivedBytes: complete ? file.size : chunkBytes,
            complete,
        });
    });
    const upload = await uploadAttachment(workspace, "DEFECT", file);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[1], calls[2]);
    assert.equal(calls[2]?.url, path + upload.uploadId);
});

test("authorization failures do not trigger upload retries", async (t) => {
    const send = t.mock.method(globalThis, "fetch", () =>
        Response.json({ code: "WORKSPACE_FORBIDDEN", message: "Forbidden" }, { status: 403 }),
    );
    await assert.rejects(uploadAttachment(workspace, "REQUIREMENT", new File(["x"], "a.md")), { status: 403 });
    assert.equal(send.mock.callCount(), 1);
});
