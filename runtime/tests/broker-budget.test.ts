import assert from "node:assert/strict";
import test from "node:test";
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { AttemptBroker } from "../src/execution/broker.ts";

/**
 * A real private Unix socket observes background control-command receipts; the test shortens only the
 * configurable connection budget without adjusting the business execution deadline. The server deliberately waits
 * on a controllable gate to distinguish a disconnected client from a command still executing.
 */
async function observe(timeout: number | undefined, delayed: boolean) {
    const root = await mkdtemp("/tmp/veriq-broker-budget-");
    let finish!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
        finish = resolve;
    });
    let executed = false;
    const broker = new AttemptBroker(
        join(root, "broker.sock"),
        async () => {
            entered();
            if (delayed) await gate;
            executed = true;
            return { executed };
        },
        timeout,
    );
    await broker.open();
    try {
        const result = new Promise<string>((resolve) => {
            const socket = connect(broker.path);
            let data = "";
            socket.on("connect", () => socket.write(JSON.stringify({ nonce: broker.nonce }) + "\n"));
            socket.on("data", (chunk) => {
                data += chunk;
            });
            socket.on("close", () => resolve(data));
        });
        await started;
        if (delayed && timeout !== 20) setTimeout(finish, 100);
        const received = await result;
        const beforeRelease = executed;
        finish();
        await gate;
        return { received, beforeRelease, afterRelease: executed };
    } finally {
        finish();
        await broker.close();
        await rm(root, { recursive: true, force: true });
    }
}

/**
 * An old caller that omits the third argument still receives the original envelope, and an explicitly longer
 * budget likewise does not change command authentication or response structure; only a short-budget connection
 * closes before the command gate is released, and connection closure itself does not mean the command was
 * cancelled.
 */
test("broker budget preserves existing calls and distinguishes timeout from cancellation", async () => {
    assert.equal(JSON.parse((await observe(undefined, false)).received).value.executed, true);
    assert.equal(JSON.parse((await observe(1000, true)).received).value.executed, true);
    const start = performance.now();
    const timed = await observe(20, true);
    assert.ok(
        performance.now() - start < 1000,
        "Explicit short socket budget must override the legacy 15-second default",
    );
    assert.equal(timed.received, "");
    assert.equal(timed.beforeRelease, false);
    assert.equal(timed.afterRelease, true);
    assert.throws(() => new AttemptBroker("unused", async () => null, 0), /IPC_TIMEOUT_INVALID/);
});
