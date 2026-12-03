import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { ProcessSupervisor } from "../src/execution/processes.ts";
import { workerEnvironment } from "../src/execution/worker-environment.ts";

/**
 * The actual native supervisor launches a Node worker that only observes the environment, verifying that the
 * visible connection crosses the existing fresh-env boundary and that no parent environment secrets are
 * inherited; this case does not claim a visible browser window succeeds locally, and a full Chromium window is
 * proven separately by dedicated CI.
 */
test("supervised visible worker receives only trusted display connection fields", async () => {
    const root = await mkdtemp("/tmp/veriq-display-env-");
    const processes = new ProcessSupervisor(join(root, "processes"));
    try {
        const child = await processes.start("display-probe", {
            executable: process.execPath,
            args: [
                "-e",
                "console.log(JSON.stringify({display:process.env.DISPLAY??null,authority:process.env.XAUTHORITY??nul" +
                    "l,secret:process.env.VERIQ_DEVICE_TOKEN??null}));process.on('message',()=>{});",
            ],
            cwd: root,
            env: workerEnvironment(root, join(root, "provider.mjs"), false, {
                DISPLAY: ":123.0",
                XAUTHORITY: "/tmp/veriq-display-authority",
                VERIQ_DEVICE_TOKEN: "must-not-inherit",
                LD_PRELOAD: "/untrusted/library",
            }),
        });
        assert.deepEqual(JSON.parse(await child.firstLine()), {
            display: ":123.0",
            authority: "/tmp/veriq-display-authority",
            secret: null,
        });
        assert.equal((await processes.terminateAttempt("display-probe", "TEST_FINISHED")).processStopped, true);
    } finally {
        await processes.terminateAttempt("display-probe", "TEST_FINALLY");
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * Headless execution carries no desktop display authorization; visible mode accepts only a local X11 display
 * number and a bounded absolute authority path, and remote display addresses, control characters, and relative
 * paths fail before process startup, so the new option does not expand into general environment injection.
 */
test("display environment rejects unsupported connection input and omits it in headless mode", () => {
    const headless = workerEnvironment("/tmp/run", "/tmp/run/provider.mjs", true, {
        DISPLAY: ":99",
        XAUTHORITY: "/tmp/auth",
    });
    assert.equal(headless.DISPLAY, undefined);
    assert.equal(headless.XAUTHORITY, undefined);
    for (const DISPLAY of [undefined, "remote.example:0", ":1\n", "--bad", ":999999"])
        assert.throws(
            () => workerEnvironment("/tmp/run", "/tmp/run/provider.mjs", false, { DISPLAY }),
            /VISIBLE_DISPLAY_UNAVAILABLE/,
        );
    for (const XAUTHORITY of ["relative", "/tmp/auth\n", "/" + "x".repeat(4096)])
        assert.throws(
            () =>
                workerEnvironment("/tmp/run", "/tmp/run/provider.mjs", false, {
                    DISPLAY: ":99",
                    XAUTHORITY,
                }),
            /VISIBLE_AUTHORITY_INVALID/,
        );
});
