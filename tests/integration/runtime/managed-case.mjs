// A real loopback business application. Never echo authentication material.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export async function business(secret) {
    const hits = [];
    const server = createServer((req, res) => {
        if (req.url === "/whoami") {
            if (req.headers.authorization !== "Bearer " + secret) return res.writeHead(401).end();
            hits.push("identity");
            return res.writeHead(200, { "content-type": "application/json" }).end('{"identity":"employee"}');
        }
        if (req.url === "/") {
            hits.push("page");
            return res
                .writeHead(200, { "content-type": "text/html" })
                .end('<a href="/clicked" veriq-id="name">Open</a>');
        }
        if (req.url === "/clicked") hits.push("clicked");
        res.end("ok");
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    server.unref();
    const origin = "http://127.0.0.1:" + server.address().port;
    return {
        hits,
        close: () => server.close(),
        configuration: { baseURL: origin, apiBaseURL: origin, allowedOrigins: [origin] },
    };
}

export async function exercise({ a, b, base, ws, token, call, update, viewer, request, fixture, secret }) {
    const path = base + "/runs";
    const enqueue = (entry, status) =>
        call(a, path, token, { ...request, requestId: randomUUID(), matrix: [entry] }, status);
    await call(a, path, viewer, request, 403);
    const [entry] = request.matrix;
    await enqueue({}, 422);
    await enqueue({ ...entry, execution: {} }, 422);
    await enqueue({ ...entry, identity: "stranger" }, 403);
    await enqueue({ ...entry, environmentVersionId: randomUUID() }, 422);
    await enqueue({ ...entry, rowKey: "not-a-dataset" }, 422);
    const planConfig = {
        name: "Editor " + randomUUID(),
        at: new Date(Date.now() + 3600000).toISOString().slice(11, 16),
        timeZone: "UTC",
        fold: "FIRST",
        missed: "CATCH_UP",
        publicationId: request.publicationId,
        sequential: true,
        matrix: [entry, entry],
    };
    const create = base + "/plans/create";
    await call(b, create, token, { ...planConfig, matrix: [entry, { ...entry, identity: "stranger" }] }, 403);
    const plan = await call(a, create, token, planConfig);
    const trigger = { planId: plan.planId, revision: 1, requestId: randomUUID() };
    const run = await call(a, path, token, request);
    assert.deepEqual(await call(b, path, token, request), run);
    const state = async () => (await call(b, path + "/" + run.runId, token)).items[0];
    const grant = await call(a, base + "/devices", token, { name: "managed-" + randomUUID(), quota: 1 });
    const device = await call(a, "runtime/enroll", null, { enrollmentToken: grant.enrollmentToken });
    const directory = await mkdtemp(join(tmpdir(), "veriq-editor-"));
    const tokenFile = join(directory, "token");
    const profile = join(directory, "profile");
    await writeFile(tokenFile, device.token, { mode: 0o600 });
    const env = process.env;
    const childEnv = {
        VERIQ_SERVER: a,
        VERIQ_PROFILE: profile,
        VERIQ_TOKEN_FILE: tokenFile,
        VERIQ_LIMIT: "1",
        VERIQ_RECORD_VIDEO: "1",
        VERIQ_RECORD_DOWNLOADS: "1",
    };
    for (const key of [
        "PATH",
        "HOME",
        "VERIQ_SUPERVISOR",
        "VERIQ_TRUSTED_TESTS",
        "VERIQ_WORKER",
        "PLAYWRIGHT_BROWSERS_PATH",
    ])
        if (env[key]) childEnv[key] = env[key];
    const agent = spawn(env.VERIQ_AGENT ?? resolve(env.CARGO_TARGET_DIR ?? "target", "debug/veriq-agent"), [], {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
    });
    const exit = once(agent, "exit");
    const diagnostics = [];
    for (const stream of [agent.stdout, agent.stderr]) stream.on("data", (bytes) => diagnostics.push(bytes));
    const inspect = (bytes) => assert.ok(!bytes.includes(secret), "credential escaped from protected execution");
    const poll = async (read) => {
        const end = Date.now() + 90000;
        while (Date.now() < end) {
            assert.equal(agent.exitCode, null, "Agent failed");
            const value = await read();
            if (value) return value;
            await sleep(400);
        }
        assert.fail("editor timeout " + JSON.stringify(await state()));
    };
    try {
        const devicePath = base + "/devices/" + grant.runtimeId;
        await poll(async () => (await call(a, devicePath, token)).lastSeenAt);
        const configure = (op, input) => update(b, devicePath + "/" + op, "PUT", input, 200);
        await configure("grants", { workspaceId: ws, userIds: [], sharedWithWorkspace: true });
        await configure("trust", { trustStatus: "MANAGED" });
        await sleep(1300);
        assert.equal((await state()).state, "QUEUED");
        assert.deepEqual(fixture.hits, []);
        await configure("credential-delivery", { allowCredentialDelivery: true });
        const row = await poll(async () => {
            const row = await state();
            return row.phase === "CLOSED" && row;
        });
        assert.equal(row.capacity, "RELEASED");
        assert.equal(row.outcome, "PASSED", JSON.stringify({ outcome: row.outcome, hits: fixture.hits }));
        assert.deepEqual(fixture.hits, ["identity", "page", "clicked"]);
        const report = await call(b, "reports/" + row.attemptId, token);
        inspect(JSON.stringify(report));
        assert.equal(report.publicationId, request.publicationId);
        assert.equal(report.outcome, "PASSED");
        const scheduled = await call(b, base + "/plans/trigger", token, trigger);
        assert.deepEqual(await call(a, base + "/plans/trigger", token, trigger), scheduled);
        const rows = await poll(async () => {
            const { items } = await call(a, path + "/" + scheduled.runId, token);
            return items.length === 2 && items.every((r) => r.phase === "CLOSED") && items;
        });
        assert.notEqual(rows[0].jobId, rows[1].jobId);
        assert.ok(rows.every((r) => r.outcome === "PASSED" && r.capacity === "RELEASED"));
        assert.deepEqual(fixture.hits, Array(3).fill(["identity", "page", "clicked"]).flat());
        console.log(
            "PASS sequential editor plan revalidates pins, rejects unauthorized rows and deduplicates triggers",
        );
    } finally {
        agent.kill("SIGTERM");
        const [code] = await exit;
        try {
            inspect(Buffer.concat(diagnostics));
            for (const file of await readdir(profile, { recursive: true, withFileTypes: true })) {
                if (!file.isFile()) continue;
                assert.ok(
                    !["trace.zip", "video.webm", "screenshot.png", "downloads.tar", "test.mjs"].includes(file.name),
                );
                inspect(await readFile(join(file.parentPath, file.name)));
            }
            assert.equal(code, 0, "Agent shutdown failed");
        } finally {
            await rm(directory, { recursive: true, force: true });
            fixture.close();
        }
    }
    console.log(
        "PASS managed editor case, role authorization, trusted delivery, Chromium action and protected receipt",
    );
    return trigger;
}
