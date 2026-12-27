import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { engine } from "../src/engine.ts";
import { frames, type Event } from "../src/protocol.ts";

const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const preload = new URL("./support/managed-browser.ts", import.meta.url).href;
const windows = process.platform === "win32";
const options = { timeout: 30000 };

function packet(data: object) {
    const body = Buffer.from(JSON.stringify(data));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    return Buffer.concat([length, body]);
}

// The Windows worker opens separate named pipes. No TCP listener or network endpoint is used.
async function pipe(t: TestContext, path: string) {
    const server = createServer();
    t.after(() => server.close());
    const connected = Promise.withResolvers<Socket>();
    server.once("connection", connected.resolve);
    server.listen(path);
    await once(server, "listening");
    return { socket: connected.promise };
}

async function worker(t: TestContext, fixture?: "managed" | "reject") {
    const cwd = mkdtempSync(join(tmpdir(), "veriq-worker-ipc-"));
    const binding = randomUUID();
    const attempt = "attempt-" + randomUUID();
    const env: NodeJS.ProcessEnv = {
        PLAYWRIGHT_BROWSERS_PATH: join(cwd, "empty-browser-directory"),
        VERIQ_HEADLESS: "1",
    };
    for (const key of ["SystemRoot", "PATH", "TEMP", "TMP", "TMPDIR", "HOME"])
        if (process.env[key]) env[key] = process.env[key];
    if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = resolve(process.env.NODE_V8_COVERAGE);
    for (const name of ["tmp", "workspace", "evidence", "downloads"]) mkdirSync(join(cwd, name));
    const args = [entry];
    if (fixture) {
        env.VERIQ_FIXTURE = fixture;
        args.unshift("--import", preload);
    }
    const name = String.raw`\\.\pipe\veriq-` + binding;
    if (windows) env.VERIQ_CHANNEL = name;
    const input = windows ? await pipe(t, name + "-commands") : undefined;
    const output = windows ? await pipe(t, name + "-events") : undefined;
    const child = spawn(process.execPath, args, {
        cwd,
        env,
        stdio: windows ? "ignore" : ["ignore", "ignore", "ignore", "pipe"],
    });
    const exited = once(child, "exit").then(([code]) => code);
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
        rmSync(cwd, { recursive: true, force: true });
    });
    const commands = input ? await input.socket : child.stdio[3];
    const events = output ? await output.socket : commands;
    assert.ok(commands instanceof Socket && events instanceof Socket);
    const reader = frames(events);
    const identity = { v: 1, attempt, binding };
    let sent = 0;
    let received = 0;
    const send = (command: object, patch = {}) =>
        commands.write(packet({ ...identity, seq: ++sent, command, ...patch }));
    const expect = async (event: Event) => {
        const next = await reader.next();
        assert.equal(next.done, false);
        assert.deepEqual(next.value, { ...identity, seq: ++received, event });
    };
    // Fragment the initial header across writes to exercise the real inherited command stream.
    const hello = packet({ ...identity, seq: ++sent, command: { type: "HELLO" } });
    commands.write(hello.subarray(0, 2));
    commands.write(hello.subarray(2));
    assert.ok(engine && child.pid);
    await expect({ type: "READY", pid: child.pid, engine });
    async function managed() {
        send({ type: "START", managed: true, data: { context: { _veriqSensitive: true }, artifact: "fixture" } });
        await expect({ type: "STEP_STARTED" });
        if (process.platform === "darwin") send({ type: "BROWSER_OBSERVED" });
    }
    async function request() {
        await managed();
        const next = await reader.next();
        assert.equal(next.done, false);
        const frame = next.value;
        assert.ok(frame && typeof frame === "object" && "event" in frame);
        const event = frame.event;
        assert.ok(event && typeof event === "object" && "id" in event && typeof event.id === "string");
        assert.match(event.id, /^[a-f0-9-]{36}$/);
        assert.deepEqual(frame, {
            ...identity,
            seq: ++received,
            event: { type: "DATASET_REQUEST", id: event.id, version: "orders", parameters: { page: 1 } },
        });
        return event.id;
    }
    async function cancel() {
        send({ type: "CANCEL" });
        await expect({ type: "CANCEL_ACK" });
        assert.equal(await exited, 0);
    }
    return { commands, send, expect, exited, managed, request, cancel };
}

test("a channel for the wrong platform fails before the handshake", options, () => {
    const env: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot };
    if (!windows) env.VERIQ_CHANNEL = "unexpected";
    if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = resolve(process.env.NODE_V8_COVERAGE);
    const child = spawnSync(process.execPath, [entry], { env, timeout: options.timeout });
    assert.equal(child.error, undefined);
    assert.equal(child.status, 1);
    assert.equal(child.stderr.length, 0);
});

test("the real worker exits with an error on supervisor EOF", options, async (t) => {
    const run = await worker(t);
    run.commands.end();
    assert.equal(await run.exited, 1);
});

test("a different attempt cannot replace the one bound by READY", options, async (t) => {
    const run = await worker(t);
    run.send({ type: "START", data: {} }, { attempt: randomUUID() });
    assert.equal(await run.exited, 1);
});

test("a missing browser reports a local error code and the control loop remains cancellable", options, async (t) => {
    const run = await worker(t);
    run.send({ type: "START", data: { managed: true } });
    await run.expect({ type: "ERROR", code: "ENGINE_UNAVAILABLE" });
    await run.cancel();
});

test("managed execution waits for a matching dataset reply and emits only the case summary", options, async (t) => {
    const run = await worker(t, "managed");
    const id = await run.request();
    run.send({ type: "DATASET_RESULT", id, result: { count: 2, private: "must not appear in the summary" } });
    await run.expect({
        type: "CASE_RESULT",
        result: {
            businessOutcome: "PASSED",
            retrySafety: "READ_ONLY",
            cleanupStatus: "SKIPPED",
            truncated: false,
            steps: [],
        },
    });
    await run.expect({ type: "STEP_FINISHED", outcome: "PASSED" });
    await run.expect({ type: "COMPLETED", outcome: "PASSED" });
    await run.cancel();
});

test("cancellation interrupts a pending dataset request without waiting for the source", options, async (t) => {
    const run = await worker(t, "managed");
    await run.request();
    await run.cancel();
});

test("a late response for another dataset request terminates the bound worker", options, async (t) => {
    const run = await worker(t, "managed");
    await run.request();
    run.send({ type: "DATASET_RESULT", id: randomUUID(), result: { count: 2 } });
    assert.equal(await run.exited, 1);
});

test("a context startup failure never forwards browser diagnostics", options, async (t) => {
    const run = await worker(t, "reject");
    await run.managed();
    await run.expect({ type: "ERROR", code: "SCRIPT_ERROR" });
    await run.cancel();
});
