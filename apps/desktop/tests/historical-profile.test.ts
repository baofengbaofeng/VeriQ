import { validateSchema, type PlatformComponents, type OfflineResultV1 } from "@veriq/contracts";
import { LocalStore } from "../../../runtime/src/offline/store.ts";
import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { open, type FileHandle, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedHistoricalReports } from "../../../tests/e2e/desktop/historical-profile.ts";
import { DesktopAgent } from "../../../runtime/src/agent/desktop-service.ts";
import { updatePrivate } from "@veriq/runtime/private-files";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { LocalReports } from "../../../runtime/src/offline/reports.ts";

/**
 * Old-format compatibility data passes through the real local reader while preserving space isolation and the
 * offline gate, verifying the current product's read behavior rather than only the test constructor's own returns.
 */
test("retained compatibility reports preserve workspace authorization and blocked provenance", async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "veriq-historical-profile-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const fixture = await seedHistoricalReports(root, workspaceId);
    const reports = new LocalReports(join(root, "offline"), () => false);
    const snapshot = await reports.snapshot(workspaceId, fixture.runId);
    assert.equal(requirePresent(snapshot.reports[0]).run.source, "OFFLINE_IMPORT");
    assert.equal(requirePresent(snapshot.reports[0]).run.outcome, "PASSED");
    assert.deepEqual(requirePresent(snapshot.reports[0]).gateNow, {
        passed: false,
        reasons: ["OFFLINE_IMPORT", "REVOCATION_UNKNOWN", "RESULT_AUTHENTICITY_UNVERIFIED"],
    });
    await assert.rejects(reports.snapshot(workspaceId, fixture.foreignRunId), /LOCAL_RUN_NOT_FOUND/);
    await assert.rejects(reports.snapshot(fixture.foreignWorkspaceId, fixture.runId), /LOCAL_RUN_NOT_FOUND/);
});

/**
 * Historical ownership, case counts and event breakpoints are verified against the same real archive, and the
 * latest recorded sequence is still directly readable beyond the old ten-thousand-row snapshot limit.
 */
test("local report IPC scopes every collection, count and event continuation to its durable run", async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "veriq-page-report-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceId = randomUUID();
    const { result, runId, foreignRunId, foreignWorkspaceId } = await seedHistoricalReports(root, workspaceId);
    const attemptId = result.attempts[0].attemptId;
    const db = new DatabaseSync(join(root, "offline/veriq.sqlite"));
    for (const sequence of [10001, 10002]) {
        db.prepare("INSERT INTO veriq_local_events(run_id,attempt_id,sequence,document) VALUES(?,?,?,?)").run(
            runId,
            attemptId,
            sequence,
            JSON.stringify({ sequence, attemptId, type: "STEP_STARTED", payload: {} }),
        );
    }
    db.close();
    const agent = await selectedAgent(root, workspaceId);
    type HistoryResponses = {
        reportHeader: { statistics: { caseCount: number }; finishedCaseCount: number };
        casesPage: { total: number; items: [{ id: string; attempts: [{ lastSequence: number }] }] };
        reportEvents: { items: { sequence: number }[]; nextSequence: number };
        artifactPage: { totalPages: number };
    };
    const call = <K extends string>(operation: K, rest: Record<string, unknown> = {}) =>
        agent.dispatch({ operation, workspaceId, ...rest }) as Promise<
            K extends keyof HistoryResponses ? HistoryResponses[K] : { total: number }
        >;
    const state = (await agent.dispatch({ operation: "status" })) as { historyCount: number };
    assert.equal(state.historyCount, 1);
    assert.ok(!("history" in state));
    assert.equal((await call("runPage", { query: { q: "PASSED" } })).total, 1);
    const header = await call("reportHeader", { runId });
    assert.equal(header.statistics.caseCount, 1);
    assert.equal("cases" in header, false);
    assert.equal(header.finishedCaseCount, 1);
    const cases = await call("casesPage", { runId, query: { q: result.attempts[0].caseVersionId } });
    assert.equal(cases.items[0].attempts[0].lastSequence, 10002);
    const selected = await call("casesPage", {
        runId,
        query: { status: "PASSED", caseExecutionId: cases.items[0].id },
    });
    assert.deepEqual(selected.items, cases.items);
    assert.equal((await call("casesPage", { runId, query: { status: "FAILED" } })).total, 0);
    await assert.rejects(call("casesPage", { runId, query: { status: "INVALID" } }), /INVALID_FILTER/);
    const events = await call("reportEvents", { runId, attemptId, afterSequence: 10001 });
    assert.deepEqual(
        events.items.map((row: { sequence: number }) => row.sequence),
        [10002],
    );
    assert.equal(events.nextSequence, 10002);
    assert.equal((await call("artifactPage", { runId, attemptId, query: { page: 10 } })).totalPages, 0);
    assert.equal((await call("auditPage", { query: { q: "empty" } })).total, 0);
    assert.equal((await call("bundlePage", { query: { debug: true } })).total, 1);
    await assert.rejects(
        call("reportEvents", { runId, attemptId: randomUUID(), afterSequence: 0 }),
        /ATTEMPT_NOT_FOUND/,
    );
    await assert.rejects(call("runPage", { workspaceId: foreignWorkspaceId }), /WORKSPACE_SCOPE_MISMATCH/);
    await assert.rejects(call("casesPage", { runId: foreignRunId }), /LOCAL_RUN_NOT_FOUND/);

    // Keep the page fixed while increasing the number of retained attempts.
    const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
    const batch = t.mock.method(LocalStore.prototype, "lastSequences");
    for (const count of [10, 100, 1000, 2000]) {
        const archive = new DatabaseSync(join(root, "offline/veriq.sqlite"));
        try {
            const attempts = Array.from({ length: count }, (_, index) => ({
                ...result.attempts[0],
                attemptId: index ? randomUUID() : attemptId,
            }));
            archive
                .prepare("UPDATE veriq_local_runs SET result=? WHERE run_id=?")
                .run(JSON.stringify({ ...result, attempts }), runId);
        } finally {
            archive.close();
        }
        prepare.mock.resetCalls();
        batch.mock.resetCalls();
        const page = await call("casesPage", { runId, query: { size: 10 } });
        assert.equal(page.total, count);
        assert.equal(page.items.length, 10);
        const lookups = prepare.mock.calls.filter(({ arguments: [sql] }) => /max\(e.sequence\)/i.test(sql));
        assert.equal(lookups.length, 1);
        assert.deepEqual(
            batch.mock.calls.map((call) => call.arguments[2]),
            [page.items.map((item) => item.id)],
        );
        const exact = await call("casesPage", { runId, query: { caseExecutionId: attemptId } });
        assert.equal(exact.items[0].attempts[0].lastSequence, 10002);
    }

    const caseExecutionId = randomUUID();
    const attempts = [1, 2].map((attemptNo) => ({
        ...result.attempts[0],
        attemptNo,
        attemptId: attemptNo === 1 ? attemptId : randomUUID(),
        outcome: attemptNo === 1 ? "FAILED" : "PASSED",
        execution: {
            schemaVersion: "1.0",
            workspaceId,
            runId,
            caseExecutionId,
            caseVersionId: result.attempts[0].caseVersionId,
            assetSourceHash: result.manifestSha256,
            environmentVersionId: randomUUID(),
            environment: result.actualEnvironment,
            roleKey: "reader",
            browser: "chromium",
            variables: {},
            secretVersions: [],
            namespace: "retry",
            attemptNo,
        },
    }));
    const retried = { ...result, attempts };
    assert.deepEqual(validateSchema("OfflineResultV1", retried), []);
    const archive = new DatabaseSync(join(root, "offline/veriq.sqlite"));
    try {
        archive.prepare("UPDATE veriq_local_runs SET result=? WHERE run_id=?").run(JSON.stringify(retried), runId);
    } finally {
        archive.close();
    }
    const page = await call("casesPage", { runId, query: { size: 1, status: "UNSTABLE" } });
    assert.equal(page.total, 1);
    assert.equal(page.items[0].id, caseExecutionId);
    assert.deepEqual(
        page.items[0].attempts.map((attempt) => attempt.lastSequence),
        [10002, 0],
    );
});

async function selectedAgent(root: string, workspaceId: string) {
    await updatePrivate(root, "desktop-bundles.json", () => [
        { id: randomUUID(), workspaceId, debug: true, createdAt: "2026", engineVersion: "1" },
    ]);
    await updatePrivate(root, "desktop-selection.json", () => ({ workspaceId }));
    return new DesktopAgent(root, {
        origin: "http://127.0.0.1:8888",
        engineDirectory: "/missing",
        browserExecutable: "/missing",
    });
}

type Schema = PlatformComponents["schemas"];

async function localProfile(t: TestContext) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "veriq-active-profile-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceId = randomUUID();
    const fixture = await seedHistoricalReports(root, workspaceId);
    const agent = await selectedAgent(root, workspaceId);
    await agent.dispatch({ operation: "status" });
    return { root, agent, workspaceId, ...fixture };
}

test("an active retry keeps 999 completed cases and the failed first attempt in a 1000-case checkpoint", async (t) => {
    const { root, agent, workspaceId, result } = await localProfile(t);
    const runId = randomUUID(),
        caseExecutionId = randomUUID(),
        attemptId = randomUUID();
    const template = result.attempts[0];
    const execution = {
        schemaVersion: "1.0" as const,
        workspaceId,
        runId,
        caseExecutionId,
        caseVersionId: template.caseVersionId,
        assetSourceHash: result.manifestSha256,
        environmentVersionId: randomUUID(),
        environment: result.actualEnvironment,
        roleKey: "reader",
        browser: "chromium" as const,
        variables: {},
        secretVersions: [],
        namespace: "retry",
    };
    const checkpoint: OfflineResultV1 = {
        ...result,
        localRunId: runId,
        outcome: "INCOMPLETE",
        finishedAt: result.startedAt,
        attempts: [
            { ...template, attemptId: randomUUID() },
            ...Array.from({ length: 998 }, () => ({ ...template, attemptId: randomUUID() })),
            { ...template, attemptId: randomUUID(), outcome: "FAILED", execution: { ...execution, attemptNo: 1 } },
            {
                ...template,
                attemptId,
                attemptNo: 2,
                outcome: "INCOMPLETE",
                cleanupStatus: "PENDING",
                processStopped: false,
                execution: { ...execution, attemptNo: 2 },
            },
        ],
    };
    assert.deepEqual(validateSchema("OfflineResultV1", checkpoint), []);
    const store = await LocalStore.open(join(root, "offline"));
    t.after(() => store.close());
    const owner = store.reserve(workspaceId, runId, attemptId, checkpoint);
    const header = () =>
        agent.dispatch({ operation: "reportHeader", workspaceId, runId }) as Promise<Schema["RunReportHeader"]>;
    const page = (status: string) =>
        agent.dispatch({ operation: "casesPage", workspaceId, runId, query: { status, size: 1 } }) as Promise<{
            items: Schema["ReportCaseDTO"][];
            total: number;
        }>;
    const current = await header();
    assert.equal(current.finishedCaseCount, 999);
    assert.equal(current.statistics.caseCount, 1000);
    assert.equal(current.statistics.firstPassCount, 999);
    assert.equal(Object.hasOwn(current.run, "outcome"), false);
    const running = await page("RUNNING");
    assert.equal(running.total, 1);
    const retry = requirePresent(running.items[0]);
    assert.equal(retry.id, caseExecutionId);
    assert.equal(retry.outcome, null);
    assert.deepEqual(
        retry.attempts.map((a) => [a.phase, a.outcome, a.facts.outcome, a.finishedAt]),
        [
            ["FINISHED", "FAILED", "FAILED", null],
            ["RUNNING", null, undefined, null],
        ],
    );
    assert.equal((await page("INCOMPLETE")).total, 0);
    assert.equal((await page("FAILED")).total, 0);
    const passed = await page("PASSED");
    assert.equal(passed.total, 999);
    assert.equal(passed.items[0]?.state, "FINISHED");
    const runs = async (q: string) =>
        agent.dispatch({ operation: "runPage", workspaceId, query: { q } }) as Promise<{
            items: Schema["RunDTO"][];
            total: number;
        }>;
    assert.equal((await runs("INCOMPLETE")).total, 0);
    const pending = await runs("Pending");
    assert.equal(pending.total, 1);
    assert.equal(Object.hasOwn(requirePresent(pending.items[0]), "outcome"), false);

    const stopped = store.stopped(
        runId,
        { attemptId, processStopped: false, stoppedAt: result.finishedAt, reason: "UNCONFIRMED" },
        owner,
    );
    store.finish(checkpoint, stopped);
    assert.equal((await header()).finishedCaseCount, 1000);
    assert.equal((await header()).run.outcome, "INCOMPLETE");
    assert.equal((await page("RUNNING")).total, 0);
    assert.equal((await page("INCOMPLETE")).total, 1);
    assert.equal((await runs("INCOMPLETE")).total, 1);
});

async function localEvidence(t: TestContext, bytes = Buffer.from("local trace")) {
    const profile = await localProfile(t);
    const { root, result, runId, agent } = profile;
    const attempt = result.attempts[0],
        attemptId = attempt.attemptId,
        artifactId = randomUUID();
    const file = {
        path: "trace.zip",
        artifactId,
        kind: "TRACE" as const,
        sensitivity: "CREDENTIAL_RESTRICTED" as const,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        sizeBytes: bytes.length,
    };
    attempt.artifacts.push(file);
    const unrelated = randomUUID();
    result.attempts.push({ ...attempt, attemptId: unrelated, artifacts: [] });
    using archive = new DatabaseSync(join(root, "offline/veriq.sqlite"));
    archive.prepare("UPDATE veriq_local_runs SET result=? WHERE run_id=?").run(JSON.stringify(result), runId);
    const work = join(root, "offline", "work");
    const original = join(work, attemptId, "evidence", file.path);
    await mkdir(join(work, attemptId, "evidence"), { recursive: true });
    await writeFile(original, bytes, { mode: 0o600 });
    const request = { operation: "nativeArtifact", action: "trace", authorized: true, runId, attemptId, artifactId };
    const exportDir = join(root, "exports");
    return {
        ...profile,
        work,
        unrelated,
        bytes,
        file,
        request,
        exportDir,
        original,
        openViewer: () => agent.dispatch(request) as Promise<{ viewerId: string; url: string }>,
    };
}

test("native evidence reads only the selected descriptor and bytes despite unrelated invalid metadata", async (t) => {
    const { root, work, agent, request, unrelated, bytes, workspaceId, foreignRunId, file, original } =
        await localEvidence(t);
    await mkdir(join(work, unrelated, "metadata"), { recursive: true });
    await writeFile(join(work, unrelated, "metadata/report-display.json"), "invalid JSON");
    const events = t.mock.method(LocalStore.prototype, "events");
    const sequences = t.mock.method(LocalStore.prototype, "lastSequences");
    const save = (overrides: Record<string, unknown> = {}) =>
        agent.dispatch({ ...request, action: "save", ...overrides }) as Promise<{ path: string; kind: string }>;
    const exported = await save();
    assert.equal(exported.kind, "TRACE");
    assert.deepEqual(await readFile(exported.path), bytes);
    assert.equal(events.mock.callCount(), 0);
    assert.equal(sequences.mock.callCount(), 0);
    await assert.rejects(save({ authorized: false }), /RAW_EVIDENCE_FORBIDDEN/);
    await assert.rejects(save({ runId: foreignRunId }), /LOCAL_RUN_NOT_FOUND/);
    await assert.rejects(save({ attemptId: unrelated }), /LOCAL_ARTIFACT_NOT_FOUND/);
    await assert.rejects(save({ artifactId: randomUUID() }), /LOCAL_ARTIFACT_NOT_FOUND/);
    await assert.rejects(save({ action: "preview" }), /SCREENSHOT_REQUIRED/);
    await assert.rejects(save({ action: "other" }), /IPC_PAYLOAD_INVALID/);
    const { runId, attemptId, artifactId } = request;
    const offline = join(root, "offline");
    const raw = new LocalReports(offline, () => true);
    assert.deepEqual(await raw.readRaw(workspaceId, runId, attemptId, artifactId), bytes);
    let allowed = true;
    const revoked = new LocalReports(offline, () => {
        const grant = allowed;
        allowed = false;
        return grant;
    });
    await assert.rejects(revoked.readRaw(workspaceId, runId, attemptId, artifactId), /RAW_EVIDENCE_FORBIDDEN/);
    await writeFile(original, Buffer.alloc(bytes.length));
    await assert.rejects(save(), /LOCAL_ARTIFACT_CHANGED/);
    await writeFile(original, bytes);
    const store = await LocalStore.open(offline);
    try {
        store.uploaded(workspaceId, runId, {});
        const finish = store.beginRetention();
        store.retireArtifact(workspaceId, runId, attemptId, file);
        finish(true);
        await assert.rejects(save(), /LOCAL_ARTIFACT_EXPIRED/);
        const complete = store.beginRetention();
        store.retireRun(workspaceId, runId, false);
        complete(true);
        await assert.rejects(save(), /LOCAL_ARTIFACT_EXPIRED/);
    } finally {
        store.close();
    }
});

test("a legacy descriptor without a kind is rejected before opening a missing file", async (t) => {
    const { agent, root, original, request } = await localEvidence(t);
    using archive = new DatabaseSync(join(root, "offline/veriq.sqlite"));
    archive
        .prepare(
            "UPDATE veriq_local_runs SET result=json_remove(result, '$.attempts[0].artifacts[0].kind') WHERE run_id=?",
        )
        .run(request.runId);
    await rm(original);
    await assert.rejects(agent.dispatch({ ...request, action: "save" }), /LOCAL_ARTIFACT_NOT_FOUND/);
});

test("concurrent local Trace windows reclaim only their own exports on refusal and close", async (t) => {
    const { agent, openViewer, original, bytes, exportDir } = await localEvidence(t);
    try {
        const starts = await Promise.allSettled([openViewer(), openViewer(), openViewer()]);
        const viewers = starts.filter((start) => start.status === "fulfilled").map((start) => start.value);
        assert.equal(
            viewers.length,
            2,
            starts.map((start) => (start.status === "rejected" ? String(start.reason) : start.status)).join(", "),
        );
        const refused = starts.find((start) => start.status === "rejected");
        assert.match(String(refused?.reason), /TRACE_WINDOW_LIMIT/);
        assert.equal((await readdir(exportDir)).length, 2);
        for (const [index, { viewerId }] of viewers.entries()) {
            await agent.dispatch({ operation: "viewerClose", viewerId });
            assert.equal((await readdir(exportDir)).length, 1 - index);
        }
        assert.deepEqual(await readFile(original), bytes);
    } finally {
        await agent.dispatch({ operation: "stop" });
    }
});

test("closing a Trace reports a failed cleanup and leaves a replacement directory untouched", async (t) => {
    const { agent, openViewer, original, bytes, exportDir } = await localEvidence(t);
    try {
        const { viewerId } = await openViewer();
        const path = join(exportDir, requirePresent((await readdir(exportDir))[0]));
        await rm(path);
        await mkdir(path);
        await assert.rejects(agent.dispatch({ operation: "viewerClose", viewerId }), { code: "ERR_FS_EISDIR" });
        assert.deepEqual(await readdir(path), []);
        assert.deepEqual(await readFile(original), bytes);
    } finally {
        await agent.dispatch({ operation: "stop" });
    }
});

test("an inner Trace server shutdown failure reaches the host after export cleanup", async (t) => {
    const { agent, openViewer, exportDir } = await localEvidence(t);
    const close = Server.prototype.close;
    const fault = t.mock.method(Server.prototype, "close", function (this: Server) {
        close.call(this);
        throw new Error("VIEWER_STOP_FAILED");
    });
    try {
        const { viewerId } = await openViewer();
        await assert.rejects(agent.dispatch({ operation: "viewerClose", viewerId }), /VIEWER_STOP_FAILED/);
        assert.deepEqual(await readdir(exportDir), []);
    } finally {
        fault.mock.restore();
        await agent.dispatch({ operation: "stop" });
    }
});

test("a failed local Trace startup removes the export before returning the failure", async (t) => {
    const { openViewer, original, bytes, exportDir } = await localEvidence(t, Buffer.alloc(0));
    await assert.rejects(openViewer(), /INVALID_TRACE_FILE/);
    assert.deepEqual(await readdir(exportDir), []);
    assert.deepEqual(await readFile(original), bytes);
});

for (const fault of ["write failure", "timeout"] as const) {
    test(`local Trace startup cleans a partial export on ${fault} without touching other files`, async (t) => {
        const { agent, openViewer, original, bytes, exportDir } = await localEvidence(t);
        await mkdir(exportDir, { mode: 0o700 });
        const retained = join(exportDir, "other.zip");
        await writeFile(retained, bytes);
        const source = await open(original, "r");
        const prototype = Object.getPrototypeOf(source);
        await source.close();
        t.mock.timers.enable({ apis: ["setTimeout"] });
        t.mock.method(prototype, "writeFile", async function (this: FileHandle) {
            await this.write(bytes.subarray(0, 2));
            if (fault === "write failure") throw new Error("WRITE_FAILED");
            t.mock.timers.tick(10000);
        });
        try {
            await assert.rejects(openViewer(), fault === "write failure" ? /WRITE_FAILED/ : /TRACE_START_TIMEOUT/);
            assert.deepEqual(await readdir(exportDir), ["other.zip"]);
            assert.deepEqual(await readFile(retained), bytes);
            assert.deepEqual(await readFile(original), bytes);
        } finally {
            await agent.dispatch({ operation: "stop" });
        }
    });
}
