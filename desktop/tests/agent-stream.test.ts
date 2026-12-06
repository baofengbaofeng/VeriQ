/**
 * An open report stream belongs to the initiating view; if the renderer cancels while waiting for the host to create
 * a handle, it must still release the handle, so the shared four-subscription quota is not exhausted.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { openDesktopStream } from "../src/renderer/ipc/stream.ts";

test("closing the conversation while Electron opens a stream releases the late handle", async () => {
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
