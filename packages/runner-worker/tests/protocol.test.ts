import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { frames, maxFrame, Session } from "../src/protocol.ts";

async function* chunks(...parts: Buffer[]) {
    yield* parts;
}

test("fragmented and joined frames decode exactly once", async () => {
    const body = Buffer.from(JSON.stringify("测"));
    const frame = Buffer.concat([Buffer.from([0, 0, 0, body.length]), body]);
    const all = Buffer.concat([frame, frame]);
    assert.deepEqual(await Array.fromAsync(frames(chunks(all.subarray(0, 5), all.subarray(5)))), ["测", "测"]);
});

test("reject invalid length, UTF-8 and truncation", async () => {
    const large = Buffer.alloc(4);
    large.writeUInt32BE(maxFrame + 1);
    for (const frame of [large, Buffer.alloc(4), Buffer.from([0, 0, 0, 3, 34, 255, 34]), Buffer.from([0, 0, 0, 10])]) {
        await assert.rejects(Array.fromAsync(frames(chunks(frame))));
    }
});

test("single START, strict shape, same attempt and binding", () => {
    const session = new Session();
    const hello = { v: 1, attempt: "a", binding: randomUUID(), seq: 1, command: { type: "HELLO" } };
    const start = { ...hello, seq: 2, command: { type: "START", data: {} } };
    assert.throws(() => session.accept(start));
    session.accept(hello);
    for (const patch of [
        { attempt: "b" },
        { binding: randomUUID() },
        { seq: 3 },
        { v: 2 },
        { other: true },
        { command: { ...start.command, other: true } },
    ]) {
        assert.throws(() => session.accept({ ...start, ...patch }));
    }
    session.accept(start);
    assert.throws(() => session.accept(start));
    session.accept({ ...hello, seq: 3, command: { type: "CANCEL" } });
    assert.throws(() => session.accept({ ...hello, seq: 4, command: { type: "CANCEL" } }));
});

test("browser observation is single-use and permits later cancellation", () => {
    const session = new Session();
    const hello = { v: 1, attempt: "a", binding: randomUUID(), seq: 1, command: { type: "HELLO" } };
    const observed = { ...hello, seq: 3, command: { type: "BROWSER_OBSERVED" } };
    session.accept(hello);
    assert.throws(() => session.accept({ ...observed, seq: 2 }));
    session.accept({ ...hello, seq: 2, command: { type: "START", data: {} } });
    session.accept(observed);
    assert.throws(() => session.accept({ ...observed, seq: 4 }));
    session.accept({ ...hello, seq: 4, command: { type: "CANCEL" } });
});

test("only the authenticated command can select protected execution", () => {
    const hello = { v: 1, attempt: "editor", binding: randomUUID(), seq: 1, command: { type: "HELLO" } };
    const data = { managed: true, artifact: {} };
    for (const managed of [true, false]) {
        const session = new Session();
        session.accept(hello);
        const frame = { ...hello, seq: 2, command: { type: "START", data, ...(managed ? { managed: true } : {}) } };
        for (const invalid of [false, null, 1, "true"])
            assert.throws(() => session.accept({ ...frame, command: { ...frame.command, managed: invalid } }));
        assert.deepEqual(session.accept(frame), frame.command);
        assert.throws(() => session.accept(frame));
    }
});
