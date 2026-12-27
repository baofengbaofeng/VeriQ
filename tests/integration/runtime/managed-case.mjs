// A real loopback business application. Never echo authentication material.
import { liveSource } from "./dynamic-http.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export async function business(secret, fixtureSecret) {
    const hits = [];
    const cleanup = new Map(),
        prepared = [];
    let refuseCleanup = false,
        duplicateLink = false,
        hold = false,
        pause;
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
            const { namespace, cleanupToken, attemptNo, idempotencyKey, caseExecutionId } = JSON.parse(data);
            if (req.url === "/prepare" && !cleanup.has(namespace)) {
                hits.push("prepare");
                prepared.push({ namespace, attemptNo, idempotencyKey, caseExecutionId });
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
            if (pause) {
                const gate = pause;
                pause = undefined;
                gate.arrived.resolve();
                await gate.release.promise;
            }
            if (hold) {
                hold = false;
                hits.push("awaiting cancellation");
                res.once("close", () => hits.push("browser disconnected"));
                return;
            }
            if (duplicateLink) {
                duplicateLink = false;
                return res
                    .writeHead(200, { "content-type": "text/html" })
                    .end('<a href="/clicked" veriq-id="name">Open</a>'.repeat(2));
            }
            return res.writeHead(200, { "content-type": "text/html" })
                .end(`<a href="/clicked" veriq-id="name">Open</a><input type="file" veriq-id="file">
                    <script>
                    document.querySelector("input").onchange = async (event) => {
                        const [file] = event.target.files;
                        if (file.name === "probe.txt" && await file.text() === "verified upload\\n")
                            document.querySelector("a").textContent = "Received";
                    };
                    </script>`);
        }
        if (req.url === "/clicked") hits.push("clicked");
        res.end("ok");
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    server.unref();
    const origin = "http://127.0.0.1:" + server.address().port;
    return {
        hits,
        prepared,
        pauseNextPage() {
            pause = { arrived: Promise.withResolvers(), release: Promise.withResolvers() };
            return pause;
        },
        blockNextPage: () => {
            hold = true;
        },
        failReadOnce: () => {
            duplicateLink = true;
        },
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
    liveOptions,
    trial,
    suite,
    fixtureSecret,
}) {
    // This regression checks the explicit protected mode, including zero raw attachments.
    const policy = base + "/quality/evidence-policy";
    const { revision, sensitive } = await call(a, policy, token);
    assert.equal(sensitive, false, "expected a fresh test workspace");
    await update(a, policy, "PUT", { revision, sensitive: true }, 200);
    const path = base + "/runs";
    const ciReport = async (runPath, bearer, outcome, passed) => {
        const { data, requestId } = await call(b, runPath + "/ci-report", bearer);
        assert.ok(requestId);
        assert.equal(data.run.outcome, outcome);
        assert.equal(data.gatePassed, passed);
        const privateDir = await mkdtemp(join(tmpdir(), "veriq-ci-"));
        try {
            const file = join(privateDir, "credential");
            await writeFile(file, bearer, { mode: 0o600, flag: "wx" });
            const executable = resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug/veriq");
            const cli = spawnSync(executable, ["ci-report", data.run.id, "--require-pass"], {
                env: { ...process.env, VERIQ_SERVER: a, VERIQ_EMPLOYEE_TOKEN_FILE: file, VERIQ_WORKSPACE: ws },
                timeout: 15000,
                encoding: "utf8",
            });
            assert.equal(cli.status, passed ? 0 : 1);
            assert.deepEqual(JSON.parse(cli.stdout).data, data);
            if (!passed) assert.match(cli.stderr, /CI gate did not pass/);
            assert.ok(!cli.stderr.includes(bearer) && !cli.stdout.includes(bearer));
        } finally {
            await rm(privateDir, { recursive: true, force: true });
        }
        assert.equal(data.statistics.caseCount, data.cases.length);
        assert.ok(data.cases.length);
        for (const entry of data.cases) assert.deepEqual(Object.keys(entry).sort(), ["id", "outcome", "state"]);
        const result = await fetch(a + "/api/v1/" + runPath + "/junit", {
            headers: { authorization: "Bearer " + bearer },
        });
        if (outcome === undefined) {
            assert.equal(result.status, 409);
            assert.equal((await result.json()).code, "RUN_UNFINISHED");
            return;
        }
        assert.equal(result.status, 200);
        assert.match(result.headers.get("content-type"), /^application\/xml/);
        const xml = await result.text();
        assert.equal(xml.includes("veriq-run-gate"), !passed);
        assert.equal(xml.includes('failures="0"'), passed);
        assert.equal(xml.match(/<testcase /g).length, data.cases.length + Number(!passed));
        for (const item of data.cases) assert.ok(xml.includes(`name="${item.id}"`));
        assert.doesNotMatch(xml, /https?:|Bearer |password|requestId|<system-out/);
    };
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
    await call(
        b,
        create,
        token,
        { ...planConfig, matrix: [entry, { ...entry, fixtureIdentity: "employee" }] },
        403,
    );
    const plan = await call(a, create, token, planConfig);
    const trigger = { planId: plan.planId, revision: 1, requestId: randomUUID() };
    const run = await call(a, path, token, request);
    assert.deepEqual(await call(b, path, token, request), run);
    const state = async () => (await call(b, path + "/" + run.runId, token)).items[0];
    // A managed, permitted legacy engine cannot interpret a protected START.
    const nativeEngine = `node24-playwright1.65.0-chromium1254-${process.platform}-${process.arch}`;
    const legacy = await call(a, base + "/devices", token, {
        name: "legacy-" + randomUUID(),
        quota: 1,
        engineId: nativeEngine,
    });
    const legacyPath = base + "/devices/" + legacy.runtimeId;
    await update(
        a,
        legacyPath + "/grants",
        "PUT",
        { workspaceId: ws, userIds: [], sharedWithWorkspace: true },
        200,
    );
    await update(a, legacyPath + "/trust", "PUT", { trustStatus: "MANAGED" }, 200);
    await update(a, legacyPath + "/credential-delivery", "PUT", { allowCredentialDelivery: true }, 200);
    const old = await call(a, "runtime/enroll", null, { enrollmentToken: legacy.enrollmentToken });
    const { runtimeId, sessionEpoch, engineId } = await call(b, "runtime/presence", old.token, {});
    const capabilities = {
        os: { linux: "linux", darwin: "macos", win32: "windows" }[process.platform],
        arch: { x64: "x86_64", arm64: "aarch64" }[process.arch],
        headless: true,
        isolation: "L1",
        engineId,
    };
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
    const grant = await call(a, base + "/devices", token, {
        name: "managed-" + randomUUID(),
        quota: 1,
        engineId: nativeEngine,
    });
    const device = await call(a, "runtime/enroll", null, { enrollmentToken: grant.enrollmentToken });
    const directory = await mkdtemp(join(tmpdir(), "veriq-editor-"));
    const tokenFile = join(directory, "token");
    const profile = join(directory, "profile");
    await writeFile(tokenFile, device.token, { mode: 0o600 });
    const live = await liveSource({ call, update, base, ws, token, entry, ...liveOptions });
    const env = process.env;
    const childEnv = {
        VERIQ_SERVER: live.api,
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
    let ordinaryAttempt;
    const diagnostics = [];
    for (const stream of [agent.stdout, agent.stderr]) stream.on("data", (bytes) => diagnostics.push(bytes));
    const inspect = (bytes) =>
        assert.ok(
            !bytes.includes(secret) && !bytes.includes(fixtureSecret) && !bytes.includes(live.privateValue),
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
        await ciReport(path + "/" + run.runId, token, "PASSED", true);
        assert.equal(report.publicationId, request.publicationId);
        assert.equal(report.outcome, "PASSED");
        const summary = (report) => report.events.find((e) => e.type === "CASE_RESULT").result;
        assert.equal(summary(report).cleanupStatus, "NOT_REQUIRED");
        assert.equal(summary(report).locations.v, 1);
        assert.deepEqual(
            summary(report).locations.steps.map((step) => step.node),
            [1, 2],
        );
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
        const retryAttempt = (item, status) =>
            call(
                a,
                base + "/attempts/" + item.attemptId + "/retry",
                token,
                { fencingToken: item.fencingToken },
                status,
            );
        await retryAttempt(rows[0], 409);
        assert.deepEqual((await call(b, path + "/" + scheduled.runId, token)).items, rows);
        for (const host of [a, b]) {
            const accepted = await call(host, path + "/" + scheduled.runId + "/archive", token, { confirm: true });
            assert.equal(accepted.accepted, true);
        }
        await retryAttempt(rows[1], 409);
        assert.deepEqual((await call(b, path + "/" + scheduled.runId, token)).items, rows);
        const lifecycle = [
            "identity",
            "fixture identity",
            "prepare",
            "page",
            "clicked",
            "fixture identity",
            "cleanup",
        ];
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
        const fixtureJob = jobs[2];
        await call(a, base + "/attempts/" + fixtureJob.attemptId + "/retry", token, {
            fencingToken: fixtureJob.fencingToken,
        });
        await poll(async () => {
            const { items } = await call(b, path + "/" + batch.runId, token);
            return items.length === 4 && items[3].phase === "CLOSED" && items[3].outcome === "PASSED";
        });
        const prepared = fixture.prepared.filter((item) => item.caseExecutionId === fixtureJob.jobId);
        assert.deepEqual(
            prepared.map((item) => item.attemptNo),
            [1, 2],
        );
        assert.notEqual(prepared[0].namespace, prepared[1].namespace);
        assert.notEqual(prepared[0].idempotencyKey, prepared[1].idempotencyKey);
        console.log("PASS retried fixture uses a new namespace and attempt-scoped idempotency key");
        const plans = base + "/execution-plans";
        const idle = await call(a, base + "/devices", token, {
            name: "reserved-" + randomUUID(),
            quota: 1,
            engineId: nativeEngine,
        });
        const reserved = base + "/devices/" + idle.runtimeId;
        await call(a, "runtime/enroll", null, { enrollmentToken: idle.enrollmentToken });
        const draft = {
            ...selection,
            draftValidationJobId: trial.job,
            runtimeIds: [idle.runtimeId],
            dataRowKeys: ["a", "z"],
            variables: {},
        };
        const trials = base + "/draft-trials";
        const submitTrial = (host, body, key, status = 200, user = token) =>
            call(host, trials, user, body, status, { "idempotency-key": key });
        await submitTrial(a, draft, randomUUID(), 403);
        const input = {
            ...selection,
            name: "Nightly " + randomUUID(),
            suiteVersionId: suite.id,
            variables: {},
            runtimeIds: [idle.runtimeId],
            overlapPolicy: "REJECT",
            maxCaseRetries: 0,
        };
        await call(a, plans, viewer, input, 403);
        await call(a, plans, token, input, 403);
        await update(
            a,
            reserved + "/grants",
            "PUT",
            { workspaceId: ws, userIds: [], sharedWithWorkspace: true },
            200,
        );
        await update(a, reserved + "/trust", "PUT", { trustStatus: "MANAGED" }, 200);
        await update(a, reserved + "/credential-delivery", "PUT", { allowCredentialDelivery: true }, 200);
        await call(a, plans, token, { ...input, runtimeIds: [randomUUID()] }, 403);
        await call(a, trials, token, draft, 422);
        const trialKey = randomUUID();
        const countRuns = async () => (await call(a, path, token)).total;
        const beforeTrials = await countRuns();
        await submitTrial(b, draft, trialKey, 403, viewer);
        for (const [patch, status] of [
            [{ draftValidationJobId: randomUUID() }, 409],
            [{ runtimeIds: [randomUUID()] }, 403],
            [{ roleKeys: ["wrong"] }, 422],
            [{ browsers: ["firefox"] }, 422],
            [{ dataRowKeys: ["a", "a"] }, 422],
            [{ dataRowKeys: ["a", "missing"] }, 422],
            [{ debug: false }, 422],
        ])
            await submitTrial(a, { ...draft, ...patch }, trialKey, status);
        assert.equal(await countRuns(), beforeTrials);
        const [queuedTrial, ...duplicates] = await Promise.all(
            Array.from({ length: 8 }, (_, i) => submitTrial(i % 2 ? a : b, draft, trialKey)),
        );
        for (const replay of duplicates) assert.deepEqual(queuedTrial, replay);
        assert.equal(await countRuns(), beforeTrials + 1);
        const waiting = path + "/" + queuedTrial.id;
        await submitTrial(b, { ...draft, variables: { x: 1 } }, trialKey, 409);
        await sleep(1500);
        assert.equal((await call(b, waiting, token)).state, "QUEUED");
        await call(b, waiting + "/cancel", viewer, {}, 403);
        await call(a, waiting + "/cancel", token, {});
        await call(b, waiting + "/cancel", token, {});
        assert.equal((await call(b, waiting, token)).outcome, "CANCELLED");
        const running = await submitTrial(a, { ...draft, runtimeIds: [grant.runtimeId] }, randomUUID());
        const debugPath = path + "/" + running.id;
        await trial.advance();
        await submitTrial(a, draft, randomUUID(), 409);
        const result = await poll(async () => {
            const status = await call(b, debugPath, token);
            return status.state === "FINISHED" && status;
        });
        await ciReport(debugPath, token, "PASSED", false);
        assert.equal(result.triggerKind, "DEBUG");
        assert.equal(result.outcome, "PASSED");
        assert.deepEqual(
            result.items.map((r) => r.rowKey),
            draft.dataRowKeys,
        );
        assert.ok(result.items.every((r) => r.debug && r.capacity === "RELEASED"));
        const debugReport = await call(a, debugPath + "/report", token);
        assert.equal(debugReport.cases.length, 2);
        const attempt = result.items[0].attemptId;
        const labels = await call(b, debugPath + "/attempts/" + attempt + "/display", token);
        assert.deepEqual(
            labels.display.steps.map((step) => step.action),
            ["goto", "click"],
        );
        assert.equal((await call(a, "reports/" + attempt, token)).publicationId, trial.candidate);
        await call(b, path, token, { ...request, requestId: randomUUID(), publicationId: trial.candidate }, 404);
        console.log(
            "PASS immutable unpublished trial, selected device, row order, cancellation and isolated debug report",
        );
        for (const patch of [
            { suiteVersionId: withSetup.id },
            { roleKeys: ["unknown"] },
            { maxCaseRetries: 2 },
            { overlapPolicy: "ALLOW" },
        ])
            await call(a, plans, token, { ...input, ...patch }, 422);
        const created = await call(b, plans, token, input, 201);
        const detail = plans + "/" + created.id;
        assert.deepEqual(await call(a, detail, token), created);
        assert.deepEqual(
            (await call(b, plans + "?archived=false&sort=revision:desc&overlapPolicy=REJECT", token)).items,
            [created],
        );
        const preview = detail + "/matrix-preview?page=1&size=2&revision=";
        const linked = plans + "?suiteResourceId=";
        const matching = await call(a, linked + suite.resourceId + "&size=1&archived=false", token);
        assert.equal(matching.total, 1);
        assert.deepEqual(matching.items, [created]);
        assert.equal((await call(b, linked + suite.id, token)).total, 0);
        for (const value of ["", "invalid", suite.resourceId + "&suiteResourceId=" + randomUUID()]) {
            await call(a, linked + value, token, undefined, 422);
        }
        await call(a, preview + "1&suiteResourceId=" + suite.resourceId, token, undefined, 422);
        await call(a, preview + 2, token, undefined, 409);
        const page = await call(a, preview + 1, token);
        assert.equal(page.total, 3);
        assert.deepEqual(
            page.items.map((i) => i.rowKey),
            ["z", "a"],
        );
        assert.deepEqual(page.items[0].compatibleRuntimeIds, [idle.runtimeId]);
        const submit = (host, id = randomUUID(), status = 200, route = detail) =>
            call(host, route + "/trigger", token, {}, status, { "Idempotency-Key": id });
        if (process.env.VERIQ_TEST_WORKSPACE_UI === "1") {
            const { checkPlans } = await import("../../e2e/browser/journeys/rust-plans.mjs");
            const runId = await checkPlans(ws, created);
            await call(b, path + "/" + runId + "/cancel", token, {});
        }
        // The service identity has no interactive login. Its 24-hour grant
        // permits only the named plans and never exposes an employee's runs.
        const directory = base + "/service-accounts";
        const ci = await call(a, directory, token, { name: "External CI " + randomUUID() }, 201);
        const keys = directory + "/" + ci.id + "/tokens";
        const authority = {
            purpose: "EXECUTION",
            operations: ["trigger", "read", "cancel"],
            planIds: [created.id],
        };
        for (const changes of [
            { operations: ["trigger", "trigger"] },
            { operations: [] },
            { operations: ["edit"] },
            { planIds: [randomUUID()] },
            { planIds: [created.id, created.id] },
            { planIds: [] },
        ]) {
            await call(a, keys, token, { ...authority, ...changes }, 422);
        }
        const grantToken = await call(a, keys, token, authority, 201);
        const reader = await call(b, keys, token, { ...authority, operations: ["read"] }, 201);
        const deploy = await call(b, keys, token, { purpose: "RUNTIME_ENROLLMENT" }, 201);
        const issued = await call(a, keys + "?status=ISSUED&sort=expiresAt:desc", token);
        assert.equal(issued.total, 3);
        assert.deepEqual(
            (await call(b, keys + "?purpose=EXECUTION&size=1", token)).items.map((x) => x.planIds),
            [[created.id]],
        );
        assert.equal((await call(b, directory + "?id=" + ci.id, token)).items[0].activeTokenCount, 3);
        for (const key of [grantToken, reader, deploy]) {
            assert.ok(!JSON.stringify(issued).includes(key.token));
            assert.ok(issued.items.some((item) => item.id === key.id && !Object.hasOwn(item, "token")));
        }
        const dispatch = (key, id, status = 200, plan = created.id) =>
            call(a, plans + "/" + plan + "/trigger", key.token, {}, status, { "Idempotency-Key": id });
        await call(b, keys, viewer, undefined, 403);
        await call(a, keys, grantToken.token, undefined, 403);
        await call(a, plans, grantToken.token, undefined, 403);
        await dispatch(reader, randomUUID(), 403);
        await dispatch(grantToken, randomUUID(), 403, randomUUID());
        const externalId = randomUUID();
        const external = await dispatch(grantToken, externalId);
        const externalPath = path + "/" + external.runId;
        assert.equal((await dispatch(grantToken, externalId)).decision, "REUSED");
        assert.equal((await call(b, externalPath, reader.token)).triggerKind, "HTTP_TRIGGER");
        await call(a, path + "/" + batch.runId, reader.token, undefined, 403);
        await ciReport(externalPath, reader.token, undefined, false);
        for (const suffix of ["/ci-report", "/junit"]) {
            await call(a, path + "/" + batch.runId + suffix, reader.token, undefined, 403);
            await call(b, externalPath + suffix, deploy.token, undefined, 401);
        }
        await call(b, externalPath + "/cancel", reader.token, {}, 403);
        await call(b, externalPath + "/cancel", grantToken.token, {});
        assert.equal((await call(a, externalPath, reader.token)).outcome, "CANCELLED");
        await ciReport(externalPath, reader.token, "CANCELLED", false);
        const revocable = await dispatch(grantToken, randomUUID());
        await call(a, keys + "/" + grantToken.id + "/revoke", token, {});
        await call(b, keys + "/" + grantToken.id + "/revoke", token, {});
        await call(b, externalPath, grantToken.token, undefined, 403);
        await dispatch(grantToken, externalId, 403);
        await poll(async () => (await call(a, path + "/" + revocable.runId, reader.token)).outcome === "CANCELLED");
        assert.equal((await call(b, keys + "?purpose=EXECUTION&status=REVOKED", token)).total, 1);
        const submission = randomUUID();
        await call(a, detail + "/trigger", token, {}, 422);
        const receipts = await Promise.all([a, b].map((host) => submit(host, submission)));
        assert.deepEqual(receipts.map((i) => i.decision).sort(), ["ENQUEUED", "REUSED"]);
        assert.equal(receipts[0].runId, receipts[1].runId);
        const read = (r) => call(b, path + "/" + r.runId, token);
        const first = receipts[0];
        assert.equal((await read(first)).state, "QUEUED");
        await submit(a, randomUUID(), 409);
        const revise = async (patch, status = 200) =>
            (await update(b, detail, "PUT", { ...input, ...patch }, status)).json();
        await revise({ revision: 2 }, 409);
        assert.equal((await revise({ revision: 1, overlapPolicy: "SKIP" })).revision, 2);
        const skipped = await submit(a);
        assert.equal(skipped.decision, "SKIPPED");
        assert.equal((await read(skipped)).outcome, "SKIPPED");
        const next = {
            ...input,
            revision: 2,
            overlapPolicy: "QUEUE",
            runtimeIds: [grant.runtimeId],
            maxCaseRetries: 1,
        };
        assert.equal((await revise(next)).revision, 3);
        const active = await call(a, keys, token, authority, 201);
        const queued = await dispatch(active, randomUUID());
        await sleep(1300);
        assert.equal((await read(queued)).state, "QUEUED");
        assert.equal((await read(first)).state, "QUEUED");
        fixture.failReadOnce();
        const cancel = path + "/" + first.runId + "/cancel";
        await call(a, cancel, viewer, {}, 403);
        await call(a, cancel, token, { reason: "Release pending slot" });
        await call(b, cancel, token, {});
        assert.equal((await read(first)).outcome, "CANCELLED");
        const completed = await poll(async () => {
            const state = await read(queued);
            return state.state === "FINISHED" && state;
        });
        assert.equal(completed.outcome, "UNSTABLE", JSON.stringify(completed.items.map((row) => row.outcome)));
        assert.equal(completed.items.length, 4);
        const [original, retry] = completed.items;
        assert.equal(original.jobId, retry.jobId);
        assert.notEqual(original.attemptId, retry.attemptId);
        assert.equal(original.capacity, "RELEASED");
        assert.ok(["FAILED", "ERROR"].includes(original.outcome));
        assert.equal(retry.outcome, "PASSED");
        const priorReport = await call(b, "reports/" + original.attemptId, token);
        assert.equal(priorReport.outcome, original.outcome);
        assert.equal(summary(priorReport).retrySafety, "READ_ONLY_OBSERVED");
        console.log("PASS verified read-only retry preserves failed attempt and marks subsequent success unstable");
        const inbox = await call(a, "notifications?kinds=RUN_FINISHED&q=" + encodeURIComponent(input.name), token);
        for (const [target, expected] of [
            [first, "CANCELLED"],
            [skipped, "SKIPPED"],
            [queued, "UNSTABLE"],
        ]) {
            assert.equal(inbox.items.find((i) => i.runId === target.runId)?.outcome, expected);
        }
        assert.equal((await call(a, path + "/" + queued.runId, reader.token)).outcome, "UNSTABLE");
        const quality = await call(a, base + "/quality/dashboard?period=7D", viewer);
        assert.ok(quality.runs.unstable >= 1);
        assert.equal(
            quality.periodTrend.reduce((total, item) => total + item.unstable, 0),
            quality.runs.unstable,
        );
        assert.equal(
            quality.periodTrend.reduce((total, item) => total + item.runs, 0),
            quality.runs.total,
        );
        console.log("PASS quality dashboard counts unstable runs once, independently of jobs and attempts");
        const reportRoot = path + "/" + queued.runId;
        await ciReport(reportRoot, reader.token, "UNSTABLE", false);
        const directoryPage = await call(
            a,
            path + "?page=1&size=1&outcomes=UNSTABLE&sort=createdAt:desc&q=" + queued.runId,
            viewer,
        );
        assert.equal(directoryPage.total, 1);
        assert.equal(directoryPage.items[0].id, queued.runId);
        assert.equal(directoryPage.items[0].outcome, "UNSTABLE");
        assert.equal((await call(b, path + "?page=2&size=1&q=" + queued.runId, viewer)).total, 1);
        assert.equal((await call(b, path + "?sources=OFFLINE_IMPORT&q=" + queued.runId, token)).items.length, 0);
        for (const query of [
            "states=invalid",
            "size=200",
            "sort=source:asc,source:desc",
            "outcomes=PASSED,invalid",
            "from=2030-01-01T00:00:00Z&to=2020-01-01T00:00:00Z",
        ]) {
            await call(b, path + "?" + query, token, undefined, 422);
        }
        const reportHeader = await call(b, reportRoot + "/report/header", viewer);
        assert.equal(reportHeader.run.id, queued.runId);
        assert.equal(reportHeader.gateAtExecution.passed, false);
        assert.deepEqual(reportHeader.statistics, {
            caseCount: 3,
            firstPassCount: 2,
            retryPassCount: 1,
            infrastructureErrorCount: 0,
        });
        const overview = await call(a, reportRoot + "/report", viewer);
        inspect(JSON.stringify(overview));
        assert.equal(overview.cases.length, 3);
        const sessionCases = await call(
            b,
            reportRoot + "/report/cases?status=UNSTABLE&includeDiagnostics=true",
            viewer,
        );
        assert.equal(sessionCases.total, 1);
        const [observed] = sessionCases.items;
        assert.deepEqual(observed, overview.cases[0]);
        assert.deepEqual(
            observed.attempts.map((i) => i.id),
            [original.attemptId, retry.attemptId],
        );
        assert.deepEqual(
            observed.attempts.map((i) => i.attemptNo),
            [1, 2],
        );
        assert.equal(observed.attempts[0].facts.business, original.outcome);
        assert.equal(observed.attempts[1].facts.cleanup, "NOT_REQUIRED");
        assert.equal(observed.attempts[1].facts.evidence, "COMPLETE");
        assert.equal(observed.diagnostics.retryRecovered, true);
        assert.equal(observed.provenance.rowKey, "z");
        assert.equal(overview.cases[2].attempts[0].facts.cleanup, "SUCCEEDED");
        const diagnostic = await call(a, reportRoot + "/diagnostics?kind=RETRY_RECOVERY", viewer);
        assert.deepEqual(diagnostic.items, [
            {
                kind: "RETRY_RECOVERY",
                caseExecutionId: original.jobId,
                firstOutcome: original.outcome,
                attemptCount: 2,
            },
        ]);
        const failedGroups = await call(b, reportRoot + "/diagnostics?kind=FAILURE", viewer);
        assert.deepEqual(failedGroups.items, [{ kind: "FAILURE", code: original.outcome, occurrences: 1 }]);
        assert.equal(
            (
                await call(
                    b,
                    reportRoot + "/report/cases?diagnosticKinds=FAILURE&failureCodes=" + original.outcome,
                    viewer,
                )
            ).total,
            1,
        );
        const watch = await call(a, "login", null, {
            email: "admin@example.test",
            password: process.env.VERIQ_ADMIN_PASSWORD,
        });
        const subscription = await fetch(b + "/api/v1/" + reportRoot + "/events/stream", {
            method: "POST",
            headers: { authorization: "Bearer " + watch.token, "content-type": "application/json" },
            body: JSON.stringify({ projection: "header" }),
            signal: AbortSignal.timeout(20000),
        });
        assert.equal(subscription.status, 200);
        const stream = subscription.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        const until = async (text) => {
            while (!buffer.includes(text)) {
                const next = await stream.read();
                assert.equal(next.done, false);
                buffer += next.value;
            }
        };
        await until("\n\n");
        assert.match(buffer, /event: *header/);
        assert.ok(buffer.includes(queued.runId));
        await call(a, "logout", watch.token, {});
        await until("AUTHENTICATION_REQUIRED");
        await stream.cancel();
        console.log(
            "PASS workspace report filters, ordered attempt facts, recovery diagnostics and " +
                "cross-node SSE authorization",
        );
        const timeline = base + "/attempts/" + original.attemptId;
        const display = await call(a, reportRoot + "/attempts/" + original.attemptId + "/display", viewer);
        assert.equal(display.metadataStatus, "REDACTED");
        assert.deepEqual(
            display.display.steps.map((step) => step.action),
            ["goto", "click"],
        );
        const trace = await call(b, timeline + "/history?after=0", viewer);
        assert.equal(trace.hasMore, false);
        assert.equal(trace.nextSequence, observed.attempts[0].lastSequence);
        assert.deepEqual(
            trace.items.map((e) => e.sequence),
            trace.items.map((_, i) => i + 1),
        );
        assert.ok(trace.items.every((e) => !e.valuesAvailable && !e.payload.actual && !e.payload.expected));
        assert.ok(trace.items.some((e) => e.stepId && e.payload.status === "FAILED"));
        assert.deepEqual((await call(a, timeline + "/history?after=2", viewer)).items, trace.items.slice(2));
        await call(a, timeline + "/history?after=999999", viewer, undefined, 422);
        await call(a, reportRoot + "/attempts/" + row.attemptId + "/display", viewer, undefined, 404);
        assert.equal((await call(a, reportRoot + "/report/artifacts?includeLabels=true", viewer)).total, 0);
        assert.equal((await call(a, timeline + "/artifacts", viewer)).total, 0);
        inspect(JSON.stringify({ display, trace }));
        console.log("PASS protected attempt labels, contiguous step timeline, scope and evidence metadata");
        if (process.env.VERIQ_TEST_WORKSPACE_UI === "1") {
            const { checkReports } = await import("../../e2e/browser/journeys/rust-reports.mjs");
            await checkReports(ws, queued.runId);
        }
        fixture.blockNextPage();
        const inFlight = await dispatch(active, randomUUID());
        await poll(() => fixture.hits.includes("awaiting cancellation"));
        const beforeRevoke = await read(inFlight);
        assert.equal(beforeRevoke.state, "RUNNING");
        assert.equal(beforeRevoke.items[0].capacity, "HELD");
        await call(b, keys + "/" + active.id + "/revoke", token, {});
        await call(a, path + "/" + inFlight.runId, active.token, undefined, 403);
        const stopped = await poll(async () => {
            const state = await read(inFlight);
            return state.state === "FINISHED" && state;
        });
        assert.equal(stopped.items.length, 3);
        assert.ok(stopped.items.slice(1).every((j) => j.state === "SKIPPED" && !j.attemptId));
        assert.ok(fixture.hits.includes("browser disconnected"));
        const proof = await call(b, "reports/" + stopped.items[0].attemptId, token);
        assert.equal(proof.capacity, "RELEASED");
        assert.ok(proof.proof);
        assert.notEqual(proof.outcome, "PASSED");
        inspect(JSON.stringify(proof));
        console.log(
            "PASS active CI grant revocation closes Chromium, skips remaining jobs and releases capacity with proof",
        );
        await call(a, directory + "/" + ci.id + "/disable", token, {});
        await call(b, externalPath, reader.token, undefined, 403);
        for (const suffix of ["/ci-report", "/junit"])
            await call(a, externalPath + suffix, reader.token, undefined, 403);
        console.log(
            "PASS scoped CI summaries and JUnit, pending, passed, debug, cancelled, unstable, " +
                "unrelated runs and revoked grants",
        );
        console.log(
            "PASS plan-specific CI grant, token metadata, operation limits, owned runs, revocation " +
                "and queued cancellation",
        );
        await update(b, detail, "DELETE", { revision: 1 }, 409);
        await update(b, detail, "DELETE", { revision: 3 }, 200);
        assert.equal((await call(a, plans + "?archived=true", token)).items[0].id, created.id);
        await submit(b, submission, 409);
        await call(b, reserved + "/revoke", token, {});
        console.log(
            "PASS console plan revision, device pinning, matrix preview, concurrent replay, reject, " +
                "skip, queue and cancellation",
        );
        await live.verify(poll);
        const manualConfig = { ...planConfig, name: "Manual retry " + randomUUID(), matrix: [entry] };
        const manual = await call(a, create, token, manualConfig);
        fixture.failReadOnce();
        const target = await call(a, base + "/plans/trigger", token, {
            planId: manual.planId,
            revision: 1,
            requestId: randomUUID(),
        });
        const terminal = () =>
            poll(async () => {
                const state = await read(target);
                return state.state === "FINISHED" && state;
            });
        const initial = await terminal();
        assert.ok(["FAILED", "ERROR"].includes(initial.outcome));
        assert.equal(initial.items.length, 1);
        const notices = () =>
            call(
                b,
                "notifications?kinds=RUN_FINISHED&deliveryOrder=true&q=" + encodeURIComponent(manualConfig.name),
                token,
            );
        const prior = await notices();
        const [delivered] = prior.items;
        assert.equal(delivered.runId, target.runId);
        assert.equal(delivered.outcome, initial.outcome);
        const gate = fixture.pauseNextPage();
        try {
            await retryAttempt(initial.items[0], 200);
            await Promise.race([
                gate.arrived.promise,
                sleep(30000, undefined, { ref: false }).then(() => assert.fail("Retry did not reach the page")),
            ]);
            assert.equal((await read(target)).state, "RUNNING");
            assert.equal((await notices()).total, 0);
            await call(a, "notifications/" + delivered.id + "/read", token, {}, 404);
        } finally {
            gate.release.resolve();
        }
        assert.equal((await terminal()).outcome, "UNSTABLE");
        const restored = await notices();
        assert.equal(restored.items.length, 1);
        assert.deepEqual(restored.items[0], { ...delivered, outcome: "UNSTABLE" });
        assert.notEqual(restored.deliveryRevision, prior.deliveryRevision);
        console.log("PASS manual retry hides the old completion and restores its original delivery");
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
        // Keep the protected attempts immutable. Subsequent database evidence tests
        // need a separate attempt collected under the original workspace policy.
        const restoredPolicy = await call(b, policy, token);
        assert.equal(restoredPolicy.sensitive, true);
        await update(a, policy, "PUT", { revision: restoredPolicy.revision, sensitive }, 200);
        const ordinary = await call(b, path, token, { ...request, requestId: randomUUID() });
        const ordinaryResult = await poll(async () => {
            const { items } = await read(ordinary);
            return items[0].phase === "CLOSED" && items[0];
        });
        assert.equal(ordinaryResult.outcome, "PASSED");
        ordinaryAttempt = ordinaryResult.attemptId;
        assert.ok(ordinaryAttempt);
    } finally {
        agent.kill("SIGTERM");
        const [code] = await exit;
        try {
            inspect(Buffer.concat(diagnostics));
            for (const file of await readdir(profile, { recursive: true, withFileTypes: true })) {
                if (!file.isFile()) continue;
                const ordinaryRoot = ordinaryAttempt && join(profile, "execution", "attempts", ordinaryAttempt);
                if (!ordinaryRoot || !file.parentPath.startsWith(ordinaryRoot + sep)) {
                    assert.ok(
                        !["trace.zip", "video.webm", "screenshot.png", "downloads.tar", "test.mjs"].includes(
                            file.name,
                        ),
                        "unexpected protected file " + file.name,
                    );
                }
                inspect(await readFile(join(file.parentPath, file.name)));
            }
            assert.equal(code, 0, "Agent shutdown failed");
        } finally {
            await rm(directory, { recursive: true, force: true });
            fixture.close();
            await live.close();
        }
    }
    console.log(
        "PASS managed editor case, role authorization, trusted delivery, Chromium action and protected receipt",
    );
    return trigger;
}
