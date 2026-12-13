import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedHistoricalReports } from "../../tests/e2e/desktop/historical-profile.ts";
import { DesktopAgent } from "../../runtime/src/agent/desktop-service.ts";
import { updatePrivate } from "@veriq/runtime/private-files";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { LocalReports } from "../../runtime/src/offline/reports.ts";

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
    await updatePrivate(root, "desktop-bundles.json", () => [
        { id: randomUUID(), workspaceId, debug: true, createdAt: "2026", engineVersion: "1" },
    ]);
    await updatePrivate(root, "desktop-selection.json", () => ({ workspaceId }));
    const agent = new DesktopAgent(root, {
        origin: "http://127.0.0.1:8888",
        engineDirectory: "/missing",
        browserExecutable: "/missing",
    });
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
});
