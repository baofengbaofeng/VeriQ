/**
 * These tests use only explicitly controlled Promises to verify file-mode observation deadlines, unknown
 * modification results, and isolation of incomplete operations; they do not construct a fake persistent mount or
 * substitute for OS positive acceptance. Hangs and failures are contractual faults injected by this case, and
 * real private-file behavior is still verified by an independent Linux target.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { observeRestrictedOperation } from "../src/credentials/restricted-operation.ts";

function deferred() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { promise, release };
}

test(
    "post-mutation operation and cleanup errors remain " + "unconfirmed while preflight failures remain failed",
    async () => {
        const signal = new AbortController().signal;
        assert.deepEqual(
            await observeRestrictedOperation("owned-close", signal, async (_signal, mark) => {
                mark();
                let closeError: unknown;
                let result: { status: "ok" };
                try {
                    result = { status: "ok" };
                } finally {
                    closeError = new Error("INJECTED_CLOSE_AFTER_COMMIT");
                }
                if (closeError !== undefined) throw closeError;
                return result;
            }),
            { status: "mutation-unconfirmed" },
        );
        assert.deepEqual(
            await observeRestrictedOperation("owned-release", signal, async (_signal, mark) => {
                mark();
                throw new Error("INJECTED_RELEASE_AFTER_COMMIT");
            }),
            { status: "mutation-unconfirmed" },
        );
        assert.deepEqual(
            await observeRestrictedOperation("owned-preflight", signal, async () => {
                throw new Error("INJECTED_PREFLIGHT_ERROR");
            }),
            { status: "failed" },
        );
    },
);

test("aborted mutation retains its shared fence until the real cleanup promise settles", async () => {
    const held = deferred(),
        entered = deferred(),
        controller = new AbortController();
    const operation = observeRestrictedOperation("owned-pending-write", controller.signal, async (_signal, mark) => {
        mark();
        entered.release();
        await held.promise;
        return { status: "ok" };
    });
    await entered.promise;
    controller.abort();
    assert.deepEqual(await operation, { status: "mutation-unconfirmed" });
    let reopened = false;
    assert.deepEqual(
        await observeRestrictedOperation("owned-pending-write", new AbortController().signal, async () => {
            reopened = true;
            return { status: "ready" };
        }),
        { status: "failed" },
    );
    assert.equal(reopened, false);
    held.release();
    await nextTurn();
    assert.deepEqual(
        await observeRestrictedOperation("owned-pending-write", new AbortController().signal, async () => ({
            status: "ready",
        })),
        { status: "ready" },
    );
});

test("late read material is erased and a cancelled preflight cannot start a new mutation", async () => {
    const held = deferred(),
        controller = new AbortController(),
        material = Buffer.alloc(32, 71);
    const operation = observeRestrictedOperation("owned-late-read", controller.signal, async () => {
        await held.promise;
        return { status: "ok", key: material };
    });
    controller.abort();
    assert.deepEqual(await operation, { status: "failed" });
    held.release();
    await nextTurn();
    assert.equal(
        material.every((byte) => byte === 0),
        true,
    );
    const later = deferred(),
        cancellation = new AbortController();
    let rejected = false,
        modified = false;
    const pending = observeRestrictedOperation(
        "owned-cancelled-preflight",
        cancellation.signal,
        async (_signal, mark) => {
            await later.promise;
            try {
                mark();
                modified = true;
            } catch {
                rejected = true;
            }
            return { status: "failed" };
        },
    );
    cancellation.abort();
    assert.deepEqual(await pending, { status: "failed" });
    later.release();
    await nextTurn();
    assert.equal(rejected, true);
    assert.equal(modified, false);
});

/**
 * The independent five-second deadline must still end observation when the caller never cancels, and the
 * reference simulating incomplete I/O keeps the event loop alive; the test releases the actual work Promise only
 * after observation returns, so a pass does not mean the kernel request was cancelled, nor does it allow the
 * isolation to disappear before real completion.
 */
test("restricted operation has its own five-second observation deadline", { timeout: 7000 }, async () => {
    const held = deferred(),
        keepAlive = setInterval(() => {}, 1000);
    try {
        const result = await observeRestrictedOperation("owned-deadline", new AbortController().signal, async () => {
            await held.promise;
            return { status: "ready" };
        });
        assert.deepEqual(result, { status: "failed" });
        assert.deepEqual(
            await observeRestrictedOperation("owned-deadline", new AbortController().signal, async () => ({
                status: "ready",
            })),
            { status: "failed" },
        );
    } finally {
        held.release();
        clearInterval(keepAlive);
        await nextTurn();
    }
});
