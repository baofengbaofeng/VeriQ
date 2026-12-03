/**
 * This group uses the local control service and the real Runtime claim loop to verify retry after receipt quota
 * exhaustion, request persistence, and exit boundaries.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { TimerOptions } from "node:timers";
import timers from "node:timers/promises";
import { claimLoop } from "../src/agent/claim-loop.ts";
import { readPending } from "../src/agent/pending-claim.ts";
import { AgentClient } from "../src/agent/transport.ts";
import { RuntimeClient } from "../src/agent/enrollment.ts";
import { ExecutionSupervisor } from "../src/execution/supervisor.ts";

const runnerId = "11111111-1111-4111-8111-111111111111";
const capabilities = {
    engineVersion: "0.1.0",
    os: "linux",
    arch: "x64",
    browsers: ["chromium"],
} satisfies Parameters<typeof claimLoop>[0]["capabilities"];
const limited = { status: 429, code: "CLAIM_RECEIPT_LIMIT" };
const empty = { status: 204 };

/**
 * The server records claim requests already persisted to disk at arrival; the credential boundary provides only
 * a fixed fixture token, and HTTP parsing and the supervisor go through production entry points.
 */
async function fixture(t: TestContext, replies: { status: number; code?: string }[]) {
    const root = await mkdtemp(join(tmpdir(), "vq-claim-retry-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const requests: {
        path: string | undefined;
        method: string | undefined;
        body: string;
        pending: Awaited<ReturnType<typeof readPending>>;
    }[] = [];
    const server = createServer((request, response) => {
        const receive = async () => {
            let body = "";
            request.setEncoding("utf8");
            for await (const part of request) body += part;
            const reply = replies[requests.length] ?? { status: 500, code: "UNEXPECTED_CLAIM" };
            const pending = await readPending(root);
            requests.push({ path: request.url, method: request.method, body, pending });
            response.writeHead(reply.status, { "Content-Type": "application/json" });
            response.end(reply.code ? JSON.stringify({ code: reply.code }) : undefined);
        };
        void receive().catch((error: Error) => response.destroy(error));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    assert(address && typeof address !== "string");
    const client = new AgentClient({
        client: new RuntimeClient(`http://127.0.0.1:${address.port}`),
        withCredential: async (operation: (config: { deviceToken: string }) => Promise<unknown>) =>
            operation({ deviceToken: "fixture-token" }),
    } as unknown as ConstructorParameters<typeof AgentClient>[0]);
    const supervisor = new ExecutionSupervisor({
        root,
        client,
        releaseDirectory: root,
        browserExecutable: process.execPath,
        minimumFreeBytes: 1,
    });
    return {
        root,
        requests,
        run: (signal: AbortSignal, once = false) =>
            claimLoop({ client, supervisor, root, runnerId, capabilities, signal, once }),
    };
}

/**
 * Delivers the synchronization point only after each Node timer is actually registered, so the test can advance
 * on both sides of the boundary and cancel an unexpired wait through the native AbortSignal.
 */
function observeWaits(t: TestContext, count: number) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const waits = Array.from({ length: count }, () => {
        let report!: (delay: number | undefined) => void;
        const promise = new Promise<number | undefined>((resolve) => {
            report = resolve;
        });
        return { promise, report };
    });
    const wait = timers.setTimeout;
    let next = 0;
    t.mock.method(timers, "setTimeout", <T>(delay?: number, value?: T, options?: TimerOptions) => {
        const result = wait(delay, value, options);
        waits[next++]?.report(delay);
        return result;
    });
    return waits.map(({ promise }) => promise);
}

test("receipt-limit retries preserve the request and reset backoff after recovery", async (t) => {
    const f = await fixture(t, [limited, limited, limited, limited, limited, empty, limited]);
    const delays = [10000, 20000, 40000, 60000, 60000, 10000, 10000];
    const waits = observeWaits(t, delays.length);
    const controller = new AbortController();
    const worker = f.run(controller.signal);
    try {
        for (const [index, delay] of delays.entries()) {
            const observed = await Promise.race([
                waits[index],
                worker.then(() => assert.fail("Continuous claiming ended before cancellation")),
            ]);
            assert.equal(observed, delay);
            assert.equal(f.requests.length, index + 1);
            if (index + 1 < delays.length) {
                t.mock.timers.tick(delay - 1);
                await timers.setImmediate();
                assert.equal(f.requests.length, index + 1);
                t.mock.timers.tick(1);
            }
        }
        for (const request of f.requests) {
            assert.equal(request.path, "/api/v1/runtime/jobs/claim");
            assert.equal(request.method, "POST");
            assert.deepEqual(JSON.parse(request.body), request.pending);
        }
        const first = f.requests[0];
        const last = f.requests.at(-1);
        assert(first?.pending && last?.pending);
        assert(f.requests.slice(0, 6).every(({ body }) => body === first.body));
        assert.notEqual(last.pending.clientRequestId, first.pending.clientRequestId);
        controller.abort();
        const cancelled = await Promise.race([worker.then(() => true), timers.setImmediate(false)]);
        assert.equal(cancelled, true);
        assert.deepEqual(await readPending(f.root), last.pending);
        assert.equal(f.requests.length, 7);
    } finally {
        controller.abort();
        await worker;
    }
});

test("one-shot claiming and unrelated failures preserve the original pending request without retry", async (t) => {
    const f = await fixture(t, [limited, { status: 429, code: "REQUEST_LIMIT" }, { ...limited, status: 503 }, empty]);
    const signal = new AbortController().signal;
    await assert.rejects(f.run(signal, true), { code: "CLAIM_RECEIPT_LIMIT", status: 429 });
    const pending = await readPending(f.root);
    assert(pending);
    await assert.rejects(f.run(signal), { code: "REQUEST_LIMIT", status: 429 });
    await assert.rejects(f.run(signal), { code: "CLAIM_RECEIPT_LIMIT", status: 503 });
    assert.deepEqual(await readPending(f.root), pending);
    await f.run(signal, true);
    assert.equal(f.requests.length, 4);
    assert(f.requests.every(({ body }) => body === JSON.stringify(pending)));
    assert.equal(await readPending(f.root), undefined);
});
