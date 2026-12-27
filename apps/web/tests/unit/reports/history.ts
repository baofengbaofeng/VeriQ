import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
    reportAuthentication,
    reportHistoryBatches,
    ReportSequenceError,
    type ReportAdapter,
    type ReportEvent,
} from "../../../src/features/reports/adapters";

const context = { attemptId: randomUUID(), runId: randomUUID() };
const event = (sequence: number): ReportEvent => ({
    schemaVersion: "1.0",
    attemptId: context.attemptId,
    sequence,
    timestamp: "2026-11-22T10:00:00Z",
    type: "STEP_FINISHED",
    payload: { withheld: true },
    valuesAvailable: false,
});

async function read(history: ReportAdapter["history"], cursor = 0, signal = new AbortController().signal) {
    const batches: ReportEvent[][] = [];
    for await (const batch of reportHistoryBatches({ history }, context, cursor, signal)) batches.push(batch);
    return batches;
}

test("a full worker result publishes one initial page and one suffix, followed by incremental reads", async () => {
    // The Worker accepts 1024 expanded steps and 4096 checks. Add five outer protocol events.
    const events = Array.from({ length: 5125 }, (_, i) => event(i + 1));
    const cursors: number[] = [];
    const history: ReportAdapter["history"] = async (attempt, after, signal) => {
        assert.deepEqual(attempt, context);
        assert.equal(signal?.aborted, false);
        cursors.push(after);
        const items = events.slice(after, after + 100);
        const nextSequence = after + items.length;
        return { items, nextSequence, hasMore: nextSequence < events.length };
    };
    const batches = await read(history);
    assert.deepEqual(
        batches.map((batch) => batch.length),
        [100, 5025],
    );
    assert.deepEqual(batches.flat(), events);
    assert.deepEqual(
        cursors,
        Array.from({ length: 52 }, (_, i) => i * 100),
    );
    assert.deepEqual(await read(history, 5125), []);
    const authentication = { stage: "IDP", outcome: "FAILED", durationMs: 31, errorCode: "SSO_FLOW_INVALID" };
    events.push({ ...event(5126), type: "ATTEMPT_FINISHED", payload: { authentication } });
    const update = await read(history, 5125);
    assert.deepEqual(update, [[events[5125]]]);
    assert.deepEqual(reportAuthentication([...batches.flat(), ...update.flat()]), authentication);
});

test("duplicate pages, gaps, foreign attempts and invalid cursors cannot be committed", async () => {
    for (const page of [
        { items: [event(2)], nextSequence: 2 },
        { items: [event(4)], nextSequence: 4 },
        { items: [event(3), event(3)], nextSequence: 4 },
        { items: [{ ...event(3), attemptId: randomUUID() }], nextSequence: 3 },
        { items: [event(3)], nextSequence: 4 },
        { items: [], nextSequence: 2, hasMore: true },
    ]) {
        await assert.rejects(
            read(async () => ({ hasMore: false, ...page }), 2),
            ReportSequenceError,
        );
    }
});

test("closing the view interrupts an outstanding request even if a late transport returns data", async () => {
    const controller = new AbortController();
    const reads: number[] = [];
    const history: ReportAdapter["history"] = async (_, after) => {
        reads.push(after);
        if (after === 1) controller.abort();
        return { items: [event(after + 1)], hasMore: after < 10, nextSequence: after + 1 };
    };
    const batches = reportHistoryBatches({ history }, context, 0, controller.signal);
    assert.deepEqual((await batches.next()).value, [event(1)]);
    await assert.rejects(batches.next(), { name: "AbortError" });
    await assert.rejects(read(history, 1, controller.signal), { name: "AbortError" });
    assert.deepEqual(reads, [0, 1]);
});

test("retry resumes at the last published page and discards the uncommitted suffix after a gap", async () => {
    let resumed = false;
    const reads: number[] = [];
    const history: ReportAdapter["history"] = async (_, after) => {
        reads.push(after);
        const sequence = !resumed && after === 2 ? 4 : after + 1;
        return { items: [event(sequence)], hasMore: after < 2, nextSequence: after + 1 };
    };
    const stream = reportHistoryBatches({ history }, context, 0, new AbortController().signal);
    assert.deepEqual((await stream.next()).value, [event(1)]);
    await assert.rejects(stream.next(), ReportSequenceError);
    resumed = true;
    assert.deepEqual(await read(history, 1), [[event(2), event(3)]]);
    assert.deepEqual(reads, [0, 1, 2, 1, 2]);
});

test("a cursor at the safe integer boundary can finish but cannot advance into an ambiguous sequence", async () => {
    const last = Number.MAX_SAFE_INTEGER;
    assert.deepEqual(await read(async () => ({ items: [], hasMore: false, nextSequence: last }), last), []);
    const overflow = async () => ({ items: [event(last + 1)], hasMore: false, nextSequence: last + 1 });
    await assert.rejects(read(overflow, last), ReportSequenceError);
});
