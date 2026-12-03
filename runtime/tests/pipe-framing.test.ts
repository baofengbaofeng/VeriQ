/**
 * Frame boundary tests use real local transport and temporary endpoints owned by the test; Windows runs a named
 * pipe directly while Linux runs a Unix socket. The faulty service sends only credential-free fixed test bytes,
 * verifying that the client cannot treat truncation, invalid encoding, or newline-free content as a successful
 * response.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expectedPipeResponse } from "./support/pipe-response.ts";

const expected = { ok: true, value: { text: "中文😀" } };
async function withServer(write: (socket: Socket) => void, run: (path: string) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), "veriq-frame-"));
    const path = process.platform === "win32" ? "\\\\.\\pipe\\veriq-framing-" + randomUUID() : join(root, "test.sock");
    const sockets = new Set<Socket>();
    const server = createServer({ allowHalfOpen: true }, (socket) => {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.once("close", () => sockets.delete(socket));
        socket.once("data", () => write(socket));
    });
    try {
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(path, resolve);
        });
        await run(path);
    } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
        await rm(root, { recursive: true, force: true });
    }
}

/**
 * When a complete correct response arrives, the server does not end the connection on its own, and the client
 * must finish strict structural assertions before closing itself; this case makes an old implementation that
 * relies on EOF fail, while ensuring Unicode bytes and the one-shot frame boundary are triggered by real stream
 * events.
 */
test("pipe client validates its expected frame without waiting for server EOF", async () => {
    const events: string[] = [];
    await withServer(
        (socket) => socket.write(JSON.stringify(expected) + "\n"),
        async (path) => {
            assert.deepEqual(
                await expectedPipeResponse(path, "{}\n", expected, (event) => events.push(String(event.event))),
                expected,
            );
        },
    );
    assert(events.includes("frame.validated"));
    assert(events.includes("close"));
});

const rejected: Array<{ name: string; bytes: Buffer; error: RegExp }> = [
    { name: "preframe EOF", bytes: Buffer.alloc(0), error: /TEST_PIPE_INCOMPLETE_RESPONSE/ },
    {
        name: "truncated JSON",
        bytes: Buffer.from('{"ok":true'),
        error: /TEST_PIPE_INCOMPLETE_RESPONSE/,
    },
    {
        name: "missing newline",
        bytes: Buffer.from(JSON.stringify(expected)),
        error: /TEST_PIPE_INCOMPLETE_RESPONSE/,
    },
    {
        name: "malformed UTF8",
        bytes: Buffer.from([0xc3, 0x28, 10]),
        error: /encoded data was not valid/,
    },
    { name: "malformed JSON", bytes: Buffer.from("not-json\n"), error: /Unexpected token/ },
    {
        name: "oversized response",
        bytes: Buffer.alloc(65537, 97),
        error: /TEST_PIPE_RESPONSE_LIMIT/,
    },
    {
        name: "unexpected valid JSON",
        bytes: Buffer.from('{"ok":true,"value":{"text":"wrong"}}\n'),
        error: /Expected values to be strictly deep-equal/,
    },
    {
        name: "extra frame data",
        bytes: Buffer.from(JSON.stringify(expected) + "\n{}\n"),
        error: /TEST_PIPE_EXTRA_FRAME_DATA/,
    },
];
for (const fixture of rejected) {
    test(`pipe client rejects ${fixture.name}`, async () => {
        await withServer(
            (socket) => socket.end(fixture.bytes),
            async (path) => {
                await assert.rejects(expectedPipeResponse(path, "{}\n", expected), fixture.error);
            },
        );
    });
}

test("static body crosses 32 KiB chunks and checks bytes before Unicode decode", async (t) => {
    const { createHash } = await import("node:crypto");
    const { canonicalBytes } = await import("@veriq/contracts");
    const { copyFile, writeFile, symlink } = await import("node:fs/promises");
    const { pathToFileURL, fileURLToPath } = await import("node:url");
    const root = await mkdtemp(join(tmpdir(), "vq-provider-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await copyFile(new URL("../src/execution/provider.mjs", import.meta.url), join(root, "provider.mjs"));
    await writeFile(join(root, "invocation.json"), "{}");
    await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"), "dir");
    const { readStaticDataset } = await import(pathToFileURL(join(root, "provider.mjs")).href);
    const document = { text: "正文😀".repeat(9000) };
    const raw = Buffer.from(canonicalBytes(document));
    const digest = createHash("sha256").update(raw).digest("hex");
    const selection = { selection: "VALIDATION_SOURCE" };
    const chunk = (message: { offset?: number }) => {
        const offset = message.offset ?? 0;
        return {
            id: "synthetic",
            size: raw.length,
            offset,
            part: raw.subarray(offset, offset + 32768).toString("base64"),
        };
    };
    assert(raw.length > 65536);
    assert.deepEqual(await readStaticDataset(selection, digest, chunk), document);
    await assert.rejects(readStaticDataset(selection, "0".repeat(64), chunk), /DATASET_HASH_MISMATCH/);
    await assert.rejects(
        readStaticDataset(selection, digest, chunk, { remaining: raw.length - 1 }),
        /DATASET_TRANSFER_LIMIT/,
    );
    await assert.rejects(
        readStaticDataset(selection, digest, () => ({
            ...chunk({}),
            part: raw.subarray(0, 32769).toString("base64"),
        })),
        /INVALID_DATASET_CHUNK/,
    );
});

test("private HTTP transfer cancels pending reads and never exposes remote error text", async () => {
    const broker = await import("../src/execution/broker.ts");
    const { randomUUID } = await import("node:crypto");
    let started = false;
    const transfers = new broker.HttpDatasetTransfers(async (_input, signal) => {
        started = true;
        return new Promise<Uint8Array>((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(new Error("PRIVATE-RESPONSE-SENTINEL")), { once: true }),
        );
    }, new AbortController().signal);
    const id = randomUUID();
    const pending = transfers.receive({ id, selection: { versionId: randomUUID(), parameters: {} } });
    assert.equal(started, true);
    await transfers.receive({ id, cancel: true });
    assert.deepEqual(await pending, { errorCode: "DATASET_READ_ERROR" });
    await assert.rejects(transfers.receive({ id, offset: 0 }), /INVALID_DATASET_TRANSFER/);
});
