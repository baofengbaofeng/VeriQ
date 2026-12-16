// P01. An idle Agent has no resident Supervisor. Hold the real PREPARE pipe
// open without assigning a job to sample the full pre-assignment lifetime.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const binary =
    process.env.VERIQ_SUPERVISOR ??
    (process.env.VERIQ_AGENT && join(dirname(process.env.VERIQ_AGENT), "veriq-supervisor"));

test(
    "P01 unassigned Linux Supervisor stays within 20 MiB and expires without a worker",
    {
        skip: process.platform !== "linux" || !binary,
        timeout: 20000,
    },
    async (t) => {
        const start = performance.now();
        const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"], env: {} });
        t.after(() => {
            if (child.exitCode === null && !child.signalCode) child.kill();
        });
        const done = once(child, "exit");
        const dir = "/proc/" + child.pid;
        // /proc/<pid>/task/<tid>/children needs CONFIG_CHECKPOINT_RESTORE.
        const children = dir + "/task/" + child.pid + "/children";
        let sampledMs = 0;
        let peakKiB = 0;
        let samples = 0;
        let output = "";
        child.stdout.setEncoding("utf8").on("data", (text) => {
            output += text;
        });
        child.stderr.resume();
        const sample = async () => {
            while (child.exitCode === null && !child.signalCode) {
                await sleep(100);
                if (child.exitCode !== null || child.signalCode) break;
                try {
                    const status = readFileSync(dir + "/status", "utf8");
                    const high = status.match(/^VmHWM:\s+(\d+) kB$/m);
                    if (high) {
                        peakKiB = Math.max(peakKiB, Number(high[1]));
                        samples++;
                        sampledMs = performance.now() - start;
                    }
                    if (existsSync(children)) assert.equal(readFileSync(children, "utf8").trim(), "");
                } catch (error) {
                    if (error.code === "ENOENT" || error.code === "ESRCH") break;
                    throw error;
                }
            }
        };
        const [[code, signal]] = await Promise.all([done, sample()]);
        assert.equal(signal, null);
        assert.equal(code, 1);
        assert.equal(output, "");
        assert.ok(performance.now() - start >= 9900 && samples >= 20 && sampledMs >= 9000);
        t.diagnostic(JSON.stringify({ peakKiB, samples, sampledMs: Math.floor(sampledMs) }));
        assert.ok(peakKiB > 0 && peakKiB <= 20 * 1024);
    },
);
