/**
 * These standalone Node cases verify only error settlement and test-directory retention policy; controlled logs
 * are not real Agent stop evidence. The real process lifecycle, browser publication, and recovery-directory
 * release must still be observed in the independent managed-engine acceptance.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupCaseProfile, withCleanup } from "../../../../../tests/e2e/browser/support/case-profile-cleanup.js";

// All four settlement combinations and the thrown-undefined case must distinguish error presence; a single
// failure checks original object identity, a double failure checks error order and cause, ensuring cleanup
// cannot mask a body failure that happened first.
test("body and cleanup preserve exact outcomes including thrown undefined", async () => {
    for (const bodyFailed of [false, true]) {
        for (const cleanupFailed of [false, true]) {
            for (const bodyError of [undefined, new Error("body")]) {
                const cleanupError = new Error("cleanup");
                let cleaned = 0;
                let failed = false;
                let result: unknown;
                try {
                    await withCleanup(
                        async () => {
                            if (bodyFailed) throw bodyError;
                        },
                        async () => {
                            cleaned += 1;
                            if (cleanupFailed) throw cleanupError;
                        },
                    );
                } catch (error) {
                    failed = true;
                    result = error;
                }
                assert.equal(cleaned, 1);
                assert.equal(failed, bodyFailed || cleanupFailed);
                if (bodyFailed && cleanupFailed) {
                    assert.ok(result instanceof AggregateError);
                    assert.deepEqual(result.errors, [bodyError, cleanupError]);
                    assert.equal(result.cause, bodyError);
                } else if (bodyFailed) assert.equal(result, bodyError);
                else if (cleanupFailed) assert.equal(result, cleanupError);
            }
        }
    }
    let failed = false;
    try {
        await withCleanup(
            async () => {},
            async () => {
                throw undefined;
            },
        );
    } catch (error) {
        failed = true;
        assert.equal(error, undefined);
    }
    assert.equal(failed, true);
});

// The filesystem regression uses isolated directories created by this test to construct missing journals, an
// unreadable path, bad JSON, an unknown stop state, and an evidence write failure; any failure must retain the
// original directory, and only an explicit STOPPED permits deletion.
test("profile cleanup retains uncertain journals and failed evidence writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "veriq-web-cleanup-"));
    try {
        for (const scenario of ["absent", "not-directory", "malformed", "running", "write-failed", "stopped"]) {
            const profile = join(root, scenario);
            const processes = join(profile, "agent/processes");
            const evidence = join(root, scenario + ".json");
            await mkdir(join(profile, "agent"), { recursive: true });
            if (scenario === "not-directory") await writeFile(processes, "blocked");
            else if (scenario !== "absent") {
                await mkdir(processes);
                await writeFile(
                    join(processes, "one.process.json"),
                    scenario === "malformed"
                        ? "{"
                        : JSON.stringify({
                              attemptId: "11111111-1111-4111-8111-111111111111",
                              state: scenario === "running" ? "RUNNING" : "STOPPED",
                              pid: 123,
                              guardianPid: 456,
                              nonce: "must-not-be-copied",
                          }),
                );
            }
            if (["absent", "stopped"].includes(scenario)) {
                await cleanupCaseProfile(profile, evidence);
                await assert.rejects(stat(profile), { code: "ENOENT" });
                const summary = await readFile(evidence, "utf8");
                assert.equal(summary.includes("must-not-be-copied"), false);
                assert.equal(JSON.parse(summary).length, scenario === "absent" ? 0 : 1);
            } else {
                await assert.rejects(
                    cleanupCaseProfile(
                        profile,
                        scenario === "write-failed" ? join(root, "missing/summary.json") : evidence,
                    ),
                );
                assert.equal((await stat(profile)).isDirectory(), true);
            }
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
