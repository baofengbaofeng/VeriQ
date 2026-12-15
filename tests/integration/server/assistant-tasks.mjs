import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// On an isolated deployment with the same target list on the worker and API.
export async function followTasks(request, a, b, path, runId) {
    const route = path + "/tasks";
    const stopped = await request(a, route, { runId, requestId: randomUUID(), analyze: false });
    assert.equal((await request(b, route + "/" + stopped.id + "/stop", undefined, 200, "POST")).state, "STOPPED");
    const input = { requestId: randomUUID(), runId, analyze: true };
    const job = await request(b, route, input);
    assert.deepEqual(await request(a, route, input), job);
    await request(b, route, { ...input, analyze: false }, 409);
    const env = { ...process.env };
    delete env.VERIQ_ADMIN_PASSWORD;
    const worker = spawn(resolve(env.CARGO_TARGET_DIR ?? "target", "debug", "veriq-worker"), [], {
        env,
        stdio: "ignore",
    });
    const exit = once(worker, "close");
    try {
        for (let i = 0; i < 180; i++) {
            assert.equal(worker.exitCode, null);
            const { items } = await request(a, route + "?runId=" + runId);
            const current = items.find((t) => t.id === job.id);
            if (current?.state === "COMPLETED") {
                assert.equal(current.analysis.basis, "trace summary");
                assert.equal(items.find((t) => t.id === stopped.id).state, "STOPPED");
                console.log(
                    "PASS task follows terminal run, explicit stop, deduplicated worker analysis and scoped usage",
                );
                return;
            }
            assert.notEqual(current?.state, "FAILED", current?.errorCode);
            await sleep(150);
        }
        assert.fail("assistant analysis timeout");
    } finally {
        worker.kill("SIGTERM");
        await exit;
    }
}
