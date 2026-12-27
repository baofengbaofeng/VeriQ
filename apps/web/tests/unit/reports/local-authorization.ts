import assert from "node:assert/strict";
import test from "node:test";
import {
    LocalReportAdapter,
    type LocalReportSnapshot,
    type ReportAdapter,
    type ReportHeader,
} from "../../../src/features/reports/adapters";

const workspaceId = crypto.randomUUID();
const runId = crypto.randomUUID();
const attemptId = crypto.randomUUID();
const evidenceId = crypto.randomUUID();
const createdAt = "2026-08-09T12:00:00Z";
const gate = { passed: true, reasons: [] };
const attempt = {
    id: attemptId,
    attemptNo: 1,
    runtimeId: null,
    phase: "CLOSED",
    outcome: "PASSED",
    facts: {},
    createdAt,
    activatedAt: null,
    lastSequence: 0,
    provenance: {},
    gateAtExecution: gate,
    gateNow: gate,
    compensations: [],
    finishedAt: createdAt,
};
const header: ReportHeader = {
    run: {
        workspaceId,
        id: runId,
        source: "OFFLINE_IMPORT",
        state: "FINISHED",
        snapshotHash: "0".repeat(64),
        createdAt,
    },
    gateAtExecution: gate,
    gateNow: gate,
    finishedCaseCount: 1,
    statistics: { caseCount: 1, firstPassCount: 1, retryPassCount: 0, infrastructureErrorCount: 0 },
};
const reportCase = {
    id: crypto.randomUUID(),
    caseVersionId: crypto.randomUUID(),
    state: "FINISHED",
    outcome: "PASSED",
    attempts: [attempt],
    provenance: {},
};
function snapshot(): LocalReportSnapshot {
    return {
        workspaceId,
        reports: [{ ...structuredClone(header), cases: [structuredClone(reportCase)] }],
        history: {},
        artifacts: {
            [attemptId]: [
                {
                    attemptId,
                    id: evidenceId,
                    sha256: "1".repeat(64),
                    sizeBytes: 4,
                    kind: "LOG",
                    sensitivity: "CREDENTIAL_RESTRICTED",
                    state: "AVAILABLE",
                },
            ],
        },
    };
}

test("a valid attempt key does not authorize foreign event or artifact bodies or unbound display metadata", () => {
    const foreign = crypto.randomUUID();
    const source = snapshot();
    assert.throws(() => new LocalReportAdapter({ ...source, workspaceId: foreign }), /Foreign Workspace/);
    assert.throws(
        () =>
            new LocalReportAdapter({
                ...source,
                displays: { [foreign]: { metadataStatus: "ABSENT", display: null, environment: {} } },
            }),
        /Foreign Attempt display/,
    );
    source.history[attemptId] = [
        {
            attemptId: foreign,
            schemaVersion: "1.0",
            sequence: 1,
            timestamp: createdAt,
            type: "LOG",
            payload: {},
            valuesAvailable: false,
        },
    ];
    assert.throws(() => new LocalReportAdapter(source), /Foreign Attempt history/);
    source.history = {};
    source.artifacts[attemptId][0].attemptId = foreign;
    assert.throws(() => new LocalReportAdapter(source), /Foreign Attempt artifacts/);
});

test("the host snapshot and every report or display returned to the view remain independent", async () => {
    const source = snapshot();
    source.displays = { [attemptId]: { metadataStatus: "REDACTED", display: null, environment: { label: "initial" } } };
    const adapter = new LocalReportAdapter(source);
    source.displays[attemptId].environment.label = "changed";
    source.reports[0].cases.length = 0;
    const first = await adapter.report(runId);
    assert.equal(first.cases[0].id, reportCase.id);
    first.cases.length = 0;
    assert.deepEqual((await adapter.report(runId)).cases, [reportCase]);
    const display = await adapter.display(runId, attemptId);
    assert.equal(display.environment.label, "initial");
    display.environment.label = "tampered";
    assert.equal((await adapter.display(runId, attemptId)).environment.label, "initial");
    await assert.rejects(adapter.display(runId, crypto.randomUUID()), /Attempt not found/);
    await assert.rejects(adapter.report(crypto.randomUUID()), /Report not found/);
    assert.deepEqual(await new LocalReportAdapter(snapshot()).display(runId, attemptId), {
        display: null,
        metadataStatus: "ABSENT",
        environment: {},
    });
});

test("missing, mismatched and expired evidence never reaches native raw-byte authorization", async () => {
    const source = snapshot();
    const signal = new AbortController().signal;
    const denied = /Raw evidence requires host authorization/;
    await assert.rejects(new LocalReportAdapter(source).download(attemptId, evidenceId, signal), denied);
    let calls = 0;
    const read = async (attempt: string, id: string, active?: AbortSignal) => {
        calls++;
        assert.deepEqual([attempt, id], [attemptId, evidenceId]);
        assert.equal(active, signal);
        if (calls === 1) throw new Error("host denied");
        return new Blob(["file"]);
    };
    const adapter = new LocalReportAdapter(source, read);
    source.artifacts[attemptId][0].state = "EXPIRED";
    const expired = new LocalReportAdapter(source, read);
    source.artifacts[attemptId][0].state = "AVAILABLE";
    await assert.rejects(expired.download(attemptId, evidenceId, signal), denied);
    await assert.rejects(adapter.download(crypto.randomUUID(), evidenceId, signal), denied);
    await assert.rejects(adapter.download(attemptId, crypto.randomUUID(), signal), denied);
    assert.equal(calls, 0);
    await assert.rejects(adapter.download(attemptId, evidenceId, signal), /host denied/);
    assert.equal(await (await adapter.download(attemptId, evidenceId, signal)).text(), "file");
    assert.equal(calls, 2);
});

test("local lists delegate exact page and search conditions to the host and fail closed without it", async () => {
    const query = { page: 7, size: 25, q: "target" };
    const signal = new AbortController().signal;
    const noHost = new LocalReportAdapter(snapshot());
    const context = { runId, attemptId };
    assert.throws(() => noHost.history(context, 8, signal), /LOCAL_QUERY_UNAVAILABLE/);
    const page = { items: [], page: 7, size: 25, total: 0, totalPages: 0 };
    const calls: unknown[][] = [];
    const host: Pick<ReportAdapter, "list" | "cases" | "artifacts" | "history" | "audit"> = {
        list: async (...args) => {
            calls.push(args);
            return page;
        },
        cases: async (...args) => {
            calls.push(args);
            return page;
        },
        artifacts: async (...args) => {
            calls.push(args);
            return page;
        },
        history: async (...args) => {
            calls.push(args);
            return { items: [], nextSequence: 8, hasMore: false };
        },
        audit: async (...args) => {
            calls.push(args);
            return page;
        },
    };
    const local = new LocalReportAdapter(snapshot(), undefined, host);
    assert.equal(local.readOnly, true);
    assert.throws(() => local.header(runId, signal), /LOCAL_QUERY_UNAVAILABLE/);
    assert.equal(await local.list(query, signal), page);
    assert.equal(await local.cases(runId, query, signal), page);
    assert.equal(await local.artifacts(context, query, signal), page);
    assert.equal((await local.history(context, 8, signal)).nextSequence, 8);
    assert.equal(await local.audit(query, signal), page);
    assert.deepEqual(calls, [
        [query, signal],
        [runId, query, signal],
        [context, query, signal],
        [context, 8, signal],
        [query, signal],
    ]);
    const current = new LocalReportAdapter(snapshot(), undefined, {
        ...host,
        header: async (id, active) => {
            assert.equal(id, runId);
            assert.equal(active, signal);
            return header;
        },
    });
    assert.equal(await current.header(runId, signal), header);
    await current.subscribe(runId, () => assert.fail("unexpected cloud history"), signal);
    await current.subscribeHeader(runId, () => assert.fail("unexpected cloud header"), signal);
});
