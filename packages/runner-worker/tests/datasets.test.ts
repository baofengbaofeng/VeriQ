import { DatasetChannel } from "../src/datasets.ts";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Session, type Event } from "../src/protocol.ts";
import { setImmediate } from "node:timers/promises";
test("dataset responses are bound to managed sessions and preserve cancellation sequencing", () => {
    const hello = {
        v: 1,
        seq: 1,
        attempt: "editor",
        binding: randomUUID(),
        command: { type: "HELLO" },
    };
    for (const managed of [true, false]) {
        const session = new Session();
        session.accept(hello);
        session.accept({
            ...hello,
            seq: 2,
            command: { type: "START", data: {}, ...(managed ? { managed } : {}) },
        });
        const reply = {
            ...hello,
            seq: 3,
            command: { type: "DATASET_RESULT", id: randomUUID(), result: null },
        };
        if (managed) assert.deepEqual(session.accept(reply), reply.command);
        else assert.throws(() => session.accept(reply));
        const seq = managed ? 4 : 3;
        session.accept({ ...hello, seq, command: { type: "CANCEL" } });
        assert.throws(() => session.accept({ ...reply, seq: seq + 1 }));
    }
});
test("dataset IPC serializes concurrent lookups, rejects substitutions and ignores cancelled values", async () => {
    const outbound: Extract<Event, { type: "DATASET_REQUEST" }>[] = [];
    const channel = new DatasetChannel((e) => {
        if (e.type === "DATASET_REQUEST") outbound.push(e);
    });
    const first = new AbortController(),
        second = new AbortController();
    const one = channel.read(randomUUID(), {}, first.signal);
    const two = channel.read(randomUUID(), {}, second.signal);
    await setImmediate();
    assert.equal(outbound.length, 1);
    assert.throws(() => channel.reply(randomUUID(), {}));
    first.abort();
    channel.reply(outbound[0]!.id, { rows: [] });
    await assert.rejects(one);
    await setImmediate();
    assert.equal(outbound.length, 2);
    assert.throws(() => channel.reply(outbound[0]!.id, {}));
    channel.reply(outbound[1]!.id, { rows: [] });
    assert.deepEqual(await two, { rows: [] });
});
test("file part zero travels separately from dataset parameters and uses the same single pending request", async () => {
    const requests: Extract<Event, { type: "DATASET_REQUEST" }>[] = [];
    const channel = new DatasetChannel((event) => {
        if (event.type === "DATASET_REQUEST") requests.push(event);
    });
    const version = randomUUID();
    const signal = new AbortController().signal;
    const data = channel.read(version, { filePart: 1 }, signal);
    const file = channel.read(version, {}, signal, 0);
    await setImmediate();
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.filePart, undefined);
    channel.reply(requests[0]!.id, { rows: [] });
    await data;
    await setImmediate();
    assert.equal(requests[1]!.filePart, 0);
    assert.equal(requests[1]!.version, version);
    const result = { part: 0, dataBase64: "AQ==" };
    channel.reply(requests[1]!.id, result);
    assert.deepEqual(await file, result);
});
