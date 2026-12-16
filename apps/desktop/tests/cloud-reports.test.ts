import assert from "node:assert/strict";
import test from "node:test";
import type { PlatformComponents } from "@veriq/contracts";
import { CloudReportAdapter, installHostTransport } from "../../web/src/desktop-adapters.ts";
import { nativeCloudReports } from "../src/renderer/features/reports/cloud-reports.ts";
import type { DesktopBridge } from "../src/shared/bridge.ts";

type S = PlatformComponents["schemas"];
const workspaceId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const attemptId = "33333333-3333-4333-8333-333333333333";
const gate = { passed: false, reasons: ["NOT_FINISHED"] };
const queued: S["RunReportDTO"] = {
    run: {
        id: runId,
        workspaceId,
        source: "CONNECTED_LOCAL",
        state: "QUEUED",
        snapshotHash: "a".repeat(64),
        createdAt: "2026-11-13T00:00:00Z",
    },
    cases: [],
    gateAtExecution: gate,
    gateNow: gate,
    statistics: { caseCount: 0, firstPassCount: 0, retryPassCount: 0, infrastructureErrorCount: 0 },
};
const streamed: S["RunReportDTO"] = {
    ...queued,
    cases: [
        {
            id: "44444444-4444-4444-8444-444444444444",
            caseVersionId: "55555555-5555-4555-8555-555555555555",
            state: "RUNNING",
            outcome: null,
            provenance: {},
            attempts: [
                {
                    id: attemptId,
                    attemptNo: 1,
                    runtimeId: null,
                    phase: "RUNNING",
                    outcome: null,
                    facts: {},
                    createdAt: "2026-11-13T00:00:00Z",
                    activatedAt: null,
                    finishedAt: null,
                    lastSequence: 0,
                    provenance: {},
                    gateAtExecution: gate,
                    gateNow: gate,
                    compensations: [],
                },
            ],
        },
    ],
};

/**
 * The real shared CloudReportAdapter first reads a queued snapshot without an Attempt, then parses the standard SSE
 * new-Attempt event, and the native button must immediately have the correct Run context; the test replaces only
 * network transport and host action recording, and does not fake business execution or file authorization success.
 */
test("native artifact context includes streamed Attempts and rejects cross-scope reports", async () => {
    let next = streamed;
    installHostTransport({
        json: async () => queued,
        binary: async () => {
            throw new Error("UNEXPECTED_BINARY");
        },
        stream: async () =>
            new Response(`event: report\nid: 1\ndata: ${JSON.stringify({ report: next })}\n\n`, {
                headers: { "Content-Type": "text/event-stream" },
            }),
    });
    const actions: Parameters<DesktopBridge["artifact"]>[0][] = [];
    const adapter = nativeCloudReports(workspaceId, new CloudReportAdapter(workspaceId), async (input) => {
        actions.push(input);
    });
    assert(adapter.nativeArtifact);
    const context = { runId, attemptId, artifactId: attemptId };
    await adapter.nativeArtifact(context, "preview");
    await adapter.nativeArtifact(context, "save");
    assert.deepEqual(
        actions.splice(0),
        ["preview", "save"].map((action) => ({ ...context, local: false, action })),
    );
    assert.equal((await adapter.report(runId)).cases.length, 0);
    const controller = new AbortController();
    await adapter.subscribe(
        runId,
        (report) => {
            assert.equal(report.cases[0]?.attempts[0]?.id, attemptId);
            controller.abort();
        },
        controller.signal,
    );
    await assert.rejects(adapter.nativeArtifact(context, "trace", controller.signal), /abort/i);
    await adapter.nativeArtifact(context, "trace");
    assert.deepEqual(actions, [{ local: false, runId, attemptId, artifactId: attemptId, action: "trace" }]);
    next = {
        ...streamed,
        run: { ...streamed.run, workspaceId: "66666666-6666-4666-8666-666666666666" },
    };
    const foreign = new AbortController();
    await assert.rejects(
        adapter.subscribe(runId, () => foreign.abort(), foreign.signal),
        /REPORT_CONTEXT_MISMATCH/,
    );
    assert.equal(actions.length, 1);
});
