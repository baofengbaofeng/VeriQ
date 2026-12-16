import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { trackFixture, stopFixture } from "../../../tests/e2e/desktop/lifecycle.ts";
import { electronFixture } from "./support/electron-fixture.ts";

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((finish) => {
        resolve = finish;
    });
    return { promise, resolve };
}

function controlledFixture() {
    const abort = new AbortController();
    let teardown: (() => Promise<void>) | undefined;
    const fixture = electronFixture(
        {
            signal: abort.signal,
            after: (hook) => {
                teardown = hook;
            },
        },
        join(tmpdir(), "veriq-electron-lifecycle-"),
    );
    function cleanup() {
        assert(teardown);
        return teardown();
    }
    return { fixture, abort, cleanup };
}

/**
 * The build may still write real files late after cancellation, so deletion must wait for compilation to finish,
 * and the test's subsequent flow must stop before actually starting the app.
 */
test("fixture cancellation drains a late build without starting Electron", async (t) => {
    const { fixture, abort, cleanup } = controlledFixture();
    const directory = await fixture.directory;
    t.after(() => rm(directory, { recursive: true, force: true }));
    const building = deferred();
    const finishBuild = deferred();
    let launched = false;
    const running = (async () => {
        await fixture.prepare(async () => {
            building.resolve();
            await finishBuild.promise;
            await writeFile(join(directory, "late-bundle.js"), "ready");
        });
        await fixture.launch(async () => {
            launched = true;
            return { close: async () => {} };
        });
    })();
    const cancelled = new Error("cancel while building");
    const rejected = assert.rejects(running, (error) => error === cancelled);
    await building.promise;
    abort.abort(cancelled);
    const closed = cleanup();
    finishBuild.resolve();
    await Promise.all([rejected, closed]);
    assert.equal(launched, false);
    await assert.rejects(access(directory), { code: "ENOENT" });
});

/**
 * A real child process stands in for the Electron in a late receipt, and close confirms the fixture directory
 * still exists, so files needed by an already launched process are not deleted.
 */
test("fixture cancellation closes an in-flight launch before removing its directory", async (t) => {
    const { fixture, abort, cleanup } = controlledFixture();
    const directory = await fixture.directory;
    t.after(() => rm(directory, { recursive: true, force: true }));
    const child = trackFixture(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]));
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) await stopFixture(child);
    });
    await once(child, "spawn");
    const launching = deferred();
    const finishLaunch = deferred();
    const running = fixture.launch(async () => {
        launching.resolve();
        await finishLaunch.promise;
        return {
            async close() {
                await access(directory);
                await stopFixture(child);
            },
        };
    });
    const cancelled = new Error("cancel while launching");
    const rejected = assert.rejects(running, (error) => error === cancelled);
    await launching.promise;
    abort.abort(cancelled);
    const closed = cleanup();
    finishLaunch.resolve();
    await Promise.all([rejected, closed]);
    assert.equal(child.signalCode, "SIGTERM");
    await assert.rejects(access(directory), { code: "ENOENT" });
});
