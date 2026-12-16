import assert from "node:assert/strict";
import test from "node:test";
import { createServer, connect, type Socket } from "node:net";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { mkdtemp, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DesktopAgentClient } from "../../../src/agent/client.ts";
import { AttemptBroker } from "../../../../../runtime/src/execution/broker.ts";
import { updatePrivate } from "@veriq/runtime/private-files";

/**
 * The response is sent over a real private socket, deliberately yielding the I/O round after each byte of Chinese
 * and non-BMP characters, and the receiver must restore the original text; this boundary does not allow replacing
 * the original business string or relaxing the source hash to mask transport corruption.
 */
test("client preserves fragmented Chinese and non-BMP response bytes", async () => {
    const root = await realpath(await mkdtemp("/tmp/veriq-unicode-client-"));
    const path = join(root, "desktop-agent.sock");
    const sockets = new Set<Socket>();
    const value = "资源中文𠮷🙂\nsource";
    const response = Buffer.from(JSON.stringify({ ok: true, value: { ok: true, value } }) + "\n");
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.once("data", () => {
            void (async () => {
                for (const byte of response) {
                    socket.write(Buffer.from([byte]));
                    await setImmediate();
                    await setImmediate();
                }
                socket.end();
            })();
        });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
        await updatePrivate(root, "desktop-agent.json", () => ({
            socket: path,
            nonce: "1".repeat(64),
        }));
        assert.equal(await new DesktopAgentClient(root).call({ operation: "status" }), value);
    } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * The request passes through the actual AttemptBroker authentication and frame-boundary parsing, with byte
 * fragments including four-byte Unicode and cross-line JSON escapes; raw bytes over sixty-four KiB must be
 * rejected before the business callback, and billing cannot switch to JavaScript character length.
 */
test("broker preserves fragmented input and enforces its raw byte cap", async () => {
    const root = await realpath(await mkdtemp("/tmp/veriq-unicode-broker-"));
    let received: unknown;
    let calls = 0;
    const broker = new AttemptBroker(join(root, "broker.sock"), async (message) => {
        calls++;
        received = message.value;
        return "received";
    });
    await broker.open();
    try {
        const value = "凭证𠮷🙂\n资源";
        const socket = connect(broker.path);
        socket.resume();
        const ended = once(socket, "close");
        await once(socket, "connect");
        const frame = Buffer.from(JSON.stringify({ nonce: broker.nonce, value }) + "\n");
        for (const byte of frame) {
            socket.write(Buffer.from([byte]));
            await setImmediate();
            await setImmediate();
        }
        await ended;
        assert.equal(received, value);
        assert.equal(calls, 1);
        const oversized = connect(broker.path);
        oversized.on("error", () => {});
        oversized.resume();
        const closed = new Promise<void>((resolve) => oversized.once("close", () => resolve()));
        await once(oversized, "connect");
        oversized.end(JSON.stringify({ nonce: broker.nonce, value: "汉".repeat(22000) }) + "\n");
        await closed;
        assert.equal(calls, 1);
    } finally {
        await broker.close();
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * A malicious background response is bounded by the thirty-two MiB raw byte limit even before it forms complete
 * JSON, and after the limit is reached the client must actively disconnect and return a stable error; the test
 * does not wait for the protocol timeout, nor let the length after local string decoding change the budget.
 */
test("client caps raw response bytes before a complete frame", async () => {
    const root = await realpath(await mkdtemp("/tmp/veriq-unicode-limit-"));
    const path = join(root, "desktop-agent.sock");
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.once("data", () => socket.end(Buffer.alloc(32 * 1024 * 1024 + 1, 0x61)));
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
        await updatePrivate(root, "desktop-agent.json", () => ({
            socket: path,
            nonce: "1".repeat(64),
        }));
        await assert.rejects(new DesktopAgentClient(root).call({ operation: "status" }), /AGENT_RESPONSE_LIMIT/);
    } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(root, { recursive: true, force: true });
    }
});
