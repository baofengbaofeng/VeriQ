/**
 * An open report stream belongs to the initiating view; if the renderer cancels while waiting for the host to create
 * a handle, it must still release the handle, so the shared four-subscription quota is not exhausted.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { openDesktopStream } from "../src/renderer/ipc/stream.ts";

test("closing the conversation while the host opens a stream releases the late handle", async () => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const runId = "00000000-0000-4000-8000-000000000002";
    const opening = Promise.withResolvers<string>();
    const closed: string[] = [];
    let pending: string | undefined;
    const transport = {
        streamOpen: (_request: unknown, handle?: string) => {
            pending = handle;
            return opening.promise;
        },
        streamClose: async (id: string) => {
            closed.push(id);
        },
        streamPull: async () => assert.fail("late stream was pulled"),
    };
    const lifetime = new AbortController();
    const stream = openDesktopStream(
        transport,
        { operation: "streamRunReport", params: { workspaceId, runId }, data: {} },
        lifetime.signal,
    );
    lifetime.abort();
    assert.deepEqual(closed, [pending]);
    opening.resolve("late-handle");
    const result = await Promise.allSettled([stream]);
    assert.deepEqual(closed, [pending, "late-handle"]);
    assert.equal(result[0]?.status, "rejected");
});

import { operation } from "../src/renderer/ipc/operation";
import catalog from "../src/shared/operations.generated.json" with { type: "json" };

test("the workspace form card can request only a read of its saved turn", () => {
    const workspaceId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const turnId = crypto.randomUUID();
    const path = `/workspaces/${workspaceId}/agent/sessions/${sessionId}/turns/${turnId}/workspace-form`;
    assert.deepEqual(operation(path, "GET"), {
        operation: "getAgentWorkspaceForm",
        params: { workspaceId, sessionId, turnId },
    });
    assert.throws(() => operation(path, "POST"), /HOST_OPERATION_UNAVAILABLE/);
    assert.throws(() => operation(path, "GET", undefined, { "X-VeriQ-Agent-Form": turnId }), /HOST_HEADER_DENIED/);
});

test("only the approved channel can construct each desktop operation", () => {
    assert.ok(!("archiveWorkspace" in catalog));
    assert.ok(!("createRun" in catalog));
    assert.equal(catalog.createDraftTrial.request, "DraftTrial");
    assert.equal(catalog.createDraftTrial.path, "/api/v1/workspaces/{workspaceId}/draft-trials");
    for (const [name, rule] of Object.entries(catalog)) {
        const path = ("adapterPath" in rule ? rule.adapterPath : rule.path).slice(7).replace(/\{[^}]+\}/g, "id");
        for (const channel of ["cloud", "download", "stream"] as const) {
            const build = () => operation(path, rule.method, undefined, undefined, channel);
            if (channel === (rule.channel === "local" ? "cloud" : rule.channel)) {
                assert.equal(build().operation, name, path);
            } else assert.throws(build, /HOST_OPERATION_UNAVAILABLE/);
        }
    }
});
