import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { chromium, type BrowserContextOptions, type LaunchOptions } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import { inventory } from "../src/engine.generated.ts";
import { execute } from "../src/execution.ts";
import type { Event } from "../src/protocol.ts";

type Failure = "launch" | "version" | "screenshot" | "closed" | "trace" | "video" | "flush" | "noVideo" | "crash";

// Keep real module loading, policy selection, artifact writers and event sequencing. Only the
// browser boundary is simulated so failures can be injected between capture and finalization.
function attempt(t: TestContext, failure?: Failure) {
    const original = process.cwd();
    const dir = mkdtempSync(join(tmpdir(), "veriq-execution-"));
    const keys = ["VERIQ_RECORD_VIDEO", "VERIQ_RECORD_DOWNLOADS", "VERIQ_HEADLESS", "VERIQ_TRUSTED_TESTS"];
    const saved = keys.map((key) => [key, process.env[key]] as const);
    t.after(() => {
        process.chdir(original);
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        rmSync(dir, { force: true, recursive: true });
    });
    for (const key of keys) delete process.env[key];
    process.chdir(dir);
    for (const path of ["workspace", "tmp/video", "downloads", "evidence"]) mkdirSync(path, { recursive: true });
    const events: Event[] = [];
    const calls: string[] = [];
    const options: { launch?: LaunchOptions; context?: BrowserContextOptions; screenshot?: unknown } = {};
    const browser = Object.assign(new EventEmitter(), {
        version: () => (failure === "version" ? "wrong" : inventory.browserVersion),
        close: async () => {
            calls.push("browser.close");
            browser.emit("disconnected");
        },
        newContext: async (config: BrowserContextOptions) => {
            options.context = config;
            return context;
        },
    });
    const video = {
        path: async () => {
            calls.push("video.path");
            if (failure === "video") throw new Error("private video location");
            const path = resolve("tmp/video/recording.webm");
            writeFileSync(path, "video fixture");
            return path;
        },
        delete: async () => {
            calls.push("video.delete");
            if (failure === "flush") throw new Error("private encoder details");
        },
    };
    const page = Object.assign(new EventEmitter(), {
        video: () => (failure === "noVideo" ? null : video),
        isClosed: () => failure === "closed",
        locator: (selector: string) => selector,
        screenshot: async (config: { path: string }) => {
            calls.push("screenshot");
            options.screenshot = config;
            if (failure === "screenshot") throw new Error("private screen");
            writeFileSync(config.path, "screenshot fixture");
        },
        run: (data: unknown) => {
            page.emit("download", { createReadStream: async () => Readable.from([Buffer.from("file fixture")]) });
            if (failure === "crash") {
                page.emit("crash");
                browser.emit("disconnected");
            }
            return data;
        },
    });
    const context = {
        newPage: async () => page,
        cookies: async () => [],
        tracing: {
            start: async () => {
                calls.push("trace.start");
                if (failure === "trace") throw new Error("private trace details");
            },
            stop: async ({ path }: { path: string }) => {
                calls.push("trace.stop");
                writeFileSync(path, zipSync({ "events.trace": strToU8('{"type":"before"}') }));
            },
        },
        close: async () => {
            calls.push("context.close");
            if (failure === "flush") throw new Error("private encoder details");
        },
    };
    t.mock.method(chromium, "launch", async (config: LaunchOptions) => {
        options.launch = config;
        if (failure === "launch") throw new Error("private launch arguments");
        return browser;
    });
    const step = Promise.withResolvers<void>();
    const emit = (message: Event) => {
        events.push(message);
        if (message.type === "STEP_STARTED") step.resolve();
    };
    const run = (body: string, data: object = {}, observed = Promise.resolve()) => {
        writeFileSync("workspace/test.mjs", "export default async ({ page, data, expect }) => {\n" + body + "\n};");
        return execute(data, emit, observed);
    };
    return { browser, page, options, calls, events, emit, run, started: step.promise };
}

test("a missing package manifest rejects startup before any launch attempt", async (t) => {
    const check = attempt(t);
    const engine = new URL("../src/engine.ts", import.meta.url).href;
    // Intercept only this worker's manifest lookup without moving files in the shared installation.
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier === "@playwright/test/package.json" && context.parentURL === engine)
                throw new Error("missing package manifest");
            return next(specifier, context);
        },
    });
    try {
        await check.run("throw new Error('must not execute')");
    } finally {
        hooks.deregister();
    }
    assert.equal(check.options.launch, undefined);
    assert.deepEqual(check.events, [{ type: "ERROR", code: "ENGINE_MISMATCH" }]);
});

for (const failure of ["launch", "version"] as const) {
    test("reject " + failure + " before observing a step or loading the case", async (t) => {
        const check = attempt(t, failure);
        await check.run("throw new Error('must not execute')");
        const code = failure === "launch" ? "ENGINE_UNAVAILABLE" : "ENGINE_MISMATCH";
        assert.deepEqual(check.events, [{ type: "ERROR", code }]);
        assert.deepEqual(check.calls, failure === "launch" ? [] : ["browser.close"]);
        assert.equal(check.options.context, undefined);
    });
}

test("the agent owns capture options and the context flushes before archival", async (t) => {
    const check = attempt(t);
    process.env.VERIQ_RECORD_VIDEO = "1";
    process.env.VERIQ_RECORD_DOWNLOADS = "1";
    const data = { _veriqSensitive: false, order: "inbox", headless: false, trusted: true };
    await check.run('expect(page.run(data)).toEqual({ order: "inbox", headless: false, trusted: true })', data);
    assert.deepEqual(check.options.launch, {
        headless: true,
        chromiumSandbox: true,
        downloadsPath: resolve("downloads"),
        timeout: 15000,
    });
    assert.deepEqual(check.options.context, {
        recordVideo: { dir: resolve("tmp/video"), size: { width: 800, height: 450 } },
    });
    assert.deepEqual(check.options.screenshot, {
        path: resolve("evidence/screenshot.png"),
        mask: ['input[type="password"]'],
        timeout: 3000,
    });
    assert.deepEqual(check.events, [
        { type: "STEP_STARTED" },
        { type: "STEP_FINISHED", outcome: "PASSED" },
        { type: "ARTIFACT", name: "trace.zip" },
        { type: "ARTIFACT", name: "downloads.tar" },
        { type: "ARTIFACT", name: "screenshot.png" },
        { type: "ARTIFACT", name: "video.webm" },
        { type: "COMPLETED", outcome: "PASSED" },
    ]);
    assert.deepEqual(check.calls, [
        "trace.start",
        "trace.stop",
        "screenshot",
        "context.close",
        "video.path",
        "video.delete",
        "browser.close",
    ]);
    assert.equal(check.page.listenerCount("download"), 0);
    assert.equal(check.browser.listenerCount("disconnected"), 0);
    assert.equal(readFileSync("evidence/video.webm", "utf8"), "video fixture");
    assert.equal(readFileSync("evidence/screenshot.png", "utf8"), "screenshot fixture");
    assert.ok(readFileSync("evidence/downloads.tar").includes("file fixture"));
    assert.ok(existsSync("evidence/trace.zip"));
});

for (const sensitive of [true, null, "false"]) {
    test("sensitive or invalid policy blocks every ordinary artifact: " + sensitive, async (t) => {
        const check = attempt(t);
        process.env.VERIQ_RECORD_VIDEO = "1";
        process.env.VERIQ_RECORD_DOWNLOADS = "1";
        await check.run('expect(page.run(data)).toEqual({ order: "visible" })', {
            _veriqSensitive: sensitive,
            order: "visible",
        });
        assert.deepEqual(check.options.context, {});
        assert.deepEqual(check.calls, ["context.close", "browser.close"]);
        assert.deepEqual(check.events, [
            { type: "STEP_STARTED" },
            { type: "STEP_FINISHED", outcome: "PASSED" },
            { type: "COMPLETED", outcome: "PASSED" },
        ]);
        assert.deepEqual(readdirSync("evidence"), []);
    });
}

for (const error of ["matcher", "script"]) {
    test(error + " failures report only the outcome even when tracing fails", async (t) => {
        const check = attempt(t, "trace");
        const matcher = error === "matcher";
        await check.run(matcher ? 'expect("private value").toBe("mismatch")' : 'throw Error("private value")');
        assert.deepEqual(check.events, [
            { type: "STEP_STARTED" },
            { type: "STEP_FINISHED", outcome: matcher ? "FAILED" : "ERROR" },
            { type: "ARTIFACT_MISSING", name: "trace.zip" },
            { type: "ARTIFACT", name: "screenshot.png" },
            matcher ? { type: "COMPLETED", outcome: "FAILED" } : { type: "ERROR", code: "SCRIPT_ERROR" },
        ]);
        assert.deepEqual(readdirSync("evidence"), ["screenshot.png"]);
    });
}

for (const failure of ["closed", "screenshot", "video", "flush", "noVideo"] as const) {
    test("missing evidence preserves the case outcome for " + failure, async (t) => {
        const check = attempt(t, failure);
        const video = !["closed", "screenshot"].includes(failure);
        if (video) process.env.VERIQ_RECORD_VIDEO = "1";
        await check.run("page.run(data)", { recordVideo: true, recordDownloads: true });
        assert.deepEqual(
            check.events.filter((event) => event.type === "ARTIFACT_MISSING"),
            [{ type: "ARTIFACT_MISSING", name: video ? "video.webm" : "screenshot.png" }],
        );
        assert.deepEqual(check.events.at(-1), { type: "COMPLETED", outcome: "PASSED" });
        assert.equal(check.calls.includes("video.delete"), failure === "video" || failure === "flush");
        assert.equal(check.calls.includes("screenshot"), failure !== "closed");
        assert.equal(
            check.events.some((event) => "name" in event && event.name === "downloads.tar"),
            false,
        );
    });
}

test("a page and browser crash deliver one terminal error without a successful completion", async (t) => {
    const check = attempt(t, "crash");
    await check.run("page.run(data)");
    assert.deepEqual(check.events, [{ type: "STEP_STARTED" }, { type: "ERROR", code: "BROWSER_CRASH" }]);
    assert.deepEqual(readdirSync("evidence"), []);
});

test("invalid managed data cannot run workspace code or opt into ordinary capture", async (t) => {
    const check = attempt(t);
    process.env.VERIQ_RECORD_VIDEO = "1";
    process.env.VERIQ_RECORD_DOWNLOADS = "1";
    writeFileSync("workspace/test.mjs", 'import { writeFileSync } from "node:fs"; writeFileSync("unexpected", "1")');
    const data = { context: { _veriqSensitive: true }, artifact: {} };
    await execute(data, check.emit, Promise.resolve(), true);
    assert.equal(existsSync("unexpected"), false);
    assert.deepEqual(check.options.context, {});
    assert.deepEqual(data.context, {});
    assert.deepEqual(check.calls, ["context.close", "browser.close"]);
    assert.deepEqual(check.events, [
        { type: "STEP_STARTED" },
        { type: "STEP_FINISHED", outcome: "ERROR" },
        { type: "ERROR", code: "SCRIPT_ERROR" },
    ]);
});

if (process.platform === "darwin") {
    test("a disconnect while awaiting browser observation blocks context and script startup", async (t) => {
        const check = attempt(t);
        const gate = Promise.withResolvers<void>();
        const running = check.run('throw Error("must not execute")', {}, gate.promise);
        await check.started;
        assert.equal(check.options.context, undefined);
        check.browser.emit("disconnected");
        gate.resolve();
        await running;
        assert.equal(check.options.context, undefined);
        assert.deepEqual(check.events, [{ type: "STEP_STARTED" }, { type: "ERROR", code: "BROWSER_CRASH" }]);
    });
}
