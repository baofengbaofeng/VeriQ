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

export async function business(secret, fixtureSecret) {
    const hits = [];
    const cleanup = new Map();
    let refuseCleanup = false;
    const server = createServer(async (req, res) => {
        if (req.headers.authorization === "Bearer " + fixtureSecret) {
            res.setHeader("content-type", "application/json");
            if (req.url === "/whoami") {
                hits.push("fixture identity");
                return res.end('{"identity":"setup"}');
            }
            if (req.method !== "POST") return res.writeHead(405).end();
            let data = "";
            for await (const chunk of req) data += chunk;
            const { namespace, cleanupToken } = JSON.parse(data);
            if (req.url === "/prepare" && !cleanup.has(namespace)) {
                hits.push("prepare");
                cleanup.set(namespace, randomUUID());
                return res.end(
                    JSON.stringify({
                        namespace,
                        fixtureId: randomUUID(),
                        variables: {},
                        cleanupToken: cleanup.get(namespace),
                    }),
                );
            }
            if (req.url === "/cleanup" && cleanup.has(namespace) && cleanup.get(namespace) === cleanupToken) {
                hits.push("cleanup");
                if (refuseCleanup) return res.writeHead(503).end();
                cleanup.delete(namespace);
                return res.end('{"status":"CLEANED"}');
            }
            return res.writeHead(403).end();
        }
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
        refuseCleanup: () => {
            refuseCleanup = true;
        },
        close: () => server.close(),
        configuration: { fixtureBaseURL: origin, baseURL: origin, apiBaseURL: origin, allowedOrigins: [origin] },
    };
}

export async function exercise({
    a,
    b,
    base,
    ws,
    token,
    call,
    update,
    viewer,
    request,
    fixture,
    secret,
    withSetup,
    suite,
    fixtureSecret,
}) {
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
    await enqueue({ ...entry, fixtureIdentity: "setup" }, 422);
    const planConfig = {
        name: "Editor " + randomUUID(),
        at: new Date(Date.now() + 3600000).toISOString().slice(11, 16),
        timeZone: "UTC",
        fold: "FIRST",
        missed: "CATCH_UP",
        publicationId: withSetup.id,
        sequential: true,
        matrix: [entry, { ...entry, fixtureIdentity: "setup" }],
    };
    const create = base + "/plans/create";
    await call(b, create, token, { ...planConfig, matrix: [entry, { ...entry, identity: "stranger" }] }, 403);
    await call(b, create, token, { ...planConfig, matrix: [entry, { ...entry, fixtureIdentity: "employee" }] }, 403);
    const plan = await call(a, create, token, planConfig);
    const trigger = { planId: plan.planId, revision: 1, requestId: randomUUID() };
    const run = await call(a, path, token, request);
    assert.deepEqual(await call(b, path, token, request), run);
    const state = async () => (await call(b, path + "/" + run.runId, token)).items[0];
    // A managed, permitted legacy engine cannot interpret a protected START.
    const legacy = await call(a, base + "/devices", token, { name: "legacy-" + randomUUID(), quota: 1 });
    const legacyPath = base + "/devices/" + legacy.runtimeId;
    await update(a, legacyPath + "/grants", "PUT", { workspaceId: ws, userIds: [], sharedWithWorkspace: true }, 200);
    await update(a, legacyPath + "/trust", "PUT", { trustStatus: "MANAGED" }, 200);
    await update(a, legacyPath + "/credential-delivery", "PUT", { allowCredentialDelivery: true }, 200);
    const old = await call(a, "runtime/enroll", null, { enrollmentToken: legacy.enrollmentToken });
    const { runtimeId, sessionEpoch, engineId } = await call(b, "runtime/presence", old.token, {});
    const capabilities = { os: "linux", arch: "x86_64", headless: true, isolation: "L1", engineId };
    const claim = { requestId: randomUUID(), runtimeId, sessionEpoch, availableSlots: 1, capabilities };
    await call(a, "runtime/claims", old.token, claim, 204);
    for (const editorProtocol of [null, 1, 3, "2"])
        await call(
            b,
            "runtime/claims",
            old.token,
            { ...claim, requestId: randomUUID(), capabilities: { ...capabilities, editorProtocol } },
            422,
        );
    await call(b, legacyPath + "/revoke", token, {});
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
    const inspect = (bytes) =>
        assert.ok(
            !bytes.includes(secret) && !bytes.includes(fixtureSecret),
            "credential escaped from protected execution",
        );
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
        const summary = (report) => report.events.find((e) => e.type === "CASE_RESULT").result;
        assert.equal(summary(report).cleanupStatus, "NOT_REQUIRED");
        assert.equal(summary(report).businessOutcome, "PASSED");
        assert.deepEqual(
            summary(report).steps.map((s) => s.status),
            ["PASSED", "PASSED"],
        );
        const scheduled = await call(b, base + "/plans/trigger", token, trigger);
        assert.deepEqual(await call(a, base + "/plans/trigger", token, trigger), scheduled);
        const rows = await poll(async () => {
            const { items } = await call(a, path + "/" + scheduled.runId, token);
            assert.ok(
                !items.some((r) => r.state === "SKIPPED" || (r.phase === "CLOSED" && r.outcome !== "PASSED")),
                JSON.stringify({ outcomes: items.map((r) => r.outcome), hits: fixture.hits }),
            );
            return items.length === 2 && items.every((r) => r.phase === "CLOSED") && items;
        });
        assert.notEqual(rows[0].jobId, rows[1].jobId);
        for (const row of rows) {
            const receipt = await call(a, "reports/" + row.attemptId, token);
            inspect(JSON.stringify(receipt));
            assert.equal(summary(receipt).cleanupStatus, "SUCCEEDED");
            assert.equal(summary(receipt).truncated, false);
        }
        assert.ok(rows.every((r) => r.outcome === "PASSED" && r.capacity === "RELEASED"));
        const lifecycle = ["identity", "fixture identity", "prepare", "page", "clicked", "fixture identity", "cleanup"];
        assert.deepEqual(fixture.hits, ["identity", "page", "clicked", ...lifecycle, ...lifecycle]);
        console.log("PASS independent fixture authorization, prepare, namespace and verified cleanup");
        const selection = {
            environmentVersionId: entry.environmentVersionId,
            roleKeys: ["reader"],
            browsers: ["chromium"],
        };
        const suiteRun = { requestId: randomUUID(), publicationId: suite.id, matrix: [selection] };
        for (const [patch, status] of [
            [{ roleKeys: [] }, 422],
            [{ roleKeys: ["reader", "reader"] }, 422],
            [{ browsers: ["firefox"] }, 422],
            [{ identities: { reader: "unapproved" } }, 403],
            [{ roleKeys: ["unknown"] }, 422],
            [{ suiteEntryIndex: 1 }, 422],
        ])
            await call(a, path, token, { ...suiteRun, matrix: [{ ...selection, ...patch }] }, status);
        const batch = await call(a, path, token, suiteRun);
        assert.deepEqual(await call(b, path, token, suiteRun), batch);
        const jobs = await poll(async () => {
            const { items } = await call(b, path + "/" + batch.runId, token);
            assert.equal(items.length, 3);
            return items.every((item) => item.phase === "CLOSED") && items;
        });
        assert.deepEqual(
            jobs.map((j) => j.suiteEntryIndex),
            [0, 0, 1],
        );
        assert.deepEqual(
            jobs.map((j) => j.rowKey),
            ["z", "a", null],
        );
        for (const [index, job] of jobs.entries()) {
            assert.equal(job.outcome, "PASSED");
            const observed = await call(b, "reports/" + job.attemptId, token);
            assert.equal(observed.publicationId, index === 2 ? withSetup.id : request.publicationId);
            assert.equal(observed.runId, batch.runId);
            assert.equal(summary(observed).cleanupStatus, index === 2 ? "SUCCEEDED" : "NOT_REQUIRED");
            inspect(JSON.stringify(observed));
        }
        console.log(
            "PASS suite role and engine filters, frozen row order, pinned member reports and idempotent expansion",
        );
        fixture.refuseCleanup();
        const failure = await call(b, path, token, {
            ...request,
            publicationId: withSetup.id,
            requestId: randomUUID(),
        });
        const failed = await poll(async () => {
            const {
                items: [item],
            } = await call(a, path + "/" + failure.runId, token);
            return item.phase === "CLOSED" && item;
        });
        const reportAfterFailure = await call(b, "reports/" + failed.attemptId, token);
        inspect(JSON.stringify(reportAfterFailure));
        assert.equal(failed.capacity, "RELEASED");
        assert.equal(failed.outcome, "ERROR");
        assert.equal(summary(reportAfterFailure).businessOutcome, "PASSED");
        assert.equal(summary(reportAfterFailure).cleanupStatus, "FAILED");
        console.log("PASS cleanup outage remains visible independently of successful browser steps");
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
