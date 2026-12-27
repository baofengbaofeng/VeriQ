import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { uploadStepFile } from "../../../src/transport/step-files";

const workspace = randomUUID();
const base = `/api/v1/workspaces/${workspace}`;
const previous = randomUUID();
const data = Buffer.from([0, 13, 10, 255, 50]);
const sha256 = createHash("sha256").update(data).digest("hex");
const file = new File([data], "fixture.bin");
const staged = {
    versionId: randomUUID(),
    name: file.name,
    sha256,
    sizeBytes: file.size,
    mediaType: "application/octet-stream",
};

function receipt(path: string) {
    assert.ok(path.startsWith(`${base}/attachment-uploads/`));
    const uploadId = path.split("/").at(-1);
    assert.match(uploadId ?? "", /^[a-f0-9-]{36}$/);
    return { uploadId, receivedBytes: file.size, complete: true };
}

test("a new step, new library item and replacement each bind their own staged receipt in this workspace", async (t) => {
    const signal = new AbortController().signal;
    const targets = ["/step-files", "/attachment-library", `/attachment-library/${previous}/versions`];
    const uploads = new Set<string>();
    let index = 0;
    let pending: string | undefined;
    t.mock.method(globalThis, "fetch", (path: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        assert.equal(init.signal, signal);
        if (init.method === "PUT") {
            assert.equal(pending, undefined);
            assert.deepEqual(body, {
                purpose: "STEP_FILE",
                offset: 0,
                dataBase64: data.toString("base64"),
                sizeBytes: data.length,
            });
            const response = receipt(path);
            pending = response.uploadId;
            assert.ok(pending);
            uploads.add(pending);
            return Response.json(response);
        }
        assert.equal(init.method, "POST");
        assert.equal(path, base + targets[index++]);
        assert.deepEqual(body, { name: file.name, uploadId: pending, mediaType: staged.mediaType, sha256 });
        pending = undefined;
        return Response.json(staged);
    });
    for (const library of [undefined, {}, { previous }])
        assert.deepEqual(await uploadStepFile(workspace, file, signal, library), staged);
    assert.equal(index, 3);
    assert.equal(uploads.size, 3);
});

test("mismatched final version receipts never become selectable step files or trigger write retries", async (t) => {
    const invalid = [{ versionId: "" }, { sha256: "f".repeat(64) }, { sizeBytes: file.size + 1 }];
    let writes = 0;
    const send = t.mock.method(globalThis, "fetch", (path: string, init: RequestInit) => {
        if (init.method === "PUT") return Response.json(receipt(path));
        assert.equal(path, `${base}/step-files`);
        return Response.json({ ...staged, ...invalid[writes++] });
    });
    for (const _invalid of invalid)
        await assert.rejects(
            uploadStepFile(workspace, file, new AbortController().signal),
            /INVALID_STEP_FILE_RECEIPT/,
        );
    assert.equal(send.mock.callCount(), invalid.length * 2);
    assert.equal(writes, invalid.length);
});

test("losing library access after staging rejects the replacement and keeps raw data out of the commit", async (t) => {
    const typed = new File([data], "fixture.csv", { type: "text/csv" });
    const send = t.mock.method(globalThis, "fetch", (path: string, init: RequestInit) => {
        if (init.method === "PUT") return Response.json(receipt(path));
        assert.equal(path, `${base}/attachment-library/${previous}/versions`);
        const body = JSON.parse(String(init.body));
        assert.equal(body.mediaType, typed.type);
        assert.equal(body.name, typed.name);
        assert.ok(!Object.hasOwn(body, "dataBase64"));
        return Response.json({ code: "FORBIDDEN", message: "Access denied" }, { status: 403 });
    });
    await assert.rejects(uploadStepFile(workspace, typed, new AbortController().signal, { previous }), {
        status: 403,
        code: "FORBIDDEN",
    });
    assert.equal(send.mock.callCount(), 2);
});
