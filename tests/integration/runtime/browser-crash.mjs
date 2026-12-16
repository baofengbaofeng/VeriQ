// Opt in with VERIQ_TEST_DEVICE_SLOTS=2 on an isolated Linux host that can run
// both browsers at once. Only signal the pinned browser of this test's own child.
import inventory from "../../../distribution/engines.generated.json" with { type: "json" };
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { readFile, readdir, readlink, realpath } from "node:fs/promises";
import { join } from "node:path";

export async function browserCrash({ api, root, agent, profile, device, poll }) {
    assert.equal(process.platform, "linux");
    const bin = await realpath(
        join(
            process.env.PLAYWRIGHT_BROWSERS_PATH,
            "chromium_headless_shell-" + inventory.chromium,
            inventory.platforms.find((p) => p.platform === "linux" && p.nodeArch === process.arch).shell,
        ),
    );
    const pending = new Map();
    const fixture = createServer((req, res) => {
        if (req.url === "/A" || req.url === "/B") pending.set(req.url, res);
        else res.writeHead(200, { "content-type": "text/html" }).end("<p>ready</p>");
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    try {
        const source = `export default async function ({page,expect,data}) {
    await page.goto("http://127.0.0.1:${fixture.address().port}/"+data.key, {timeout:90000});
    await expect(page.locator("p")).toHaveText("ready");
}`;
        const matrix = [{ key: "A" }, { key: "B" }, { key: "C" }];
        const compile = await api(root + "publications", { title: "crash isolation", source, timeoutMs: 120000 }, 202);
        const publication = await poll("publication", async () => {
            const row = await api(`${root}compilations/${compile.compilationId}`);
            assert.notEqual(row.state, "FAILED", "Compiler rejected the runtime case");
            return row.state === "PUBLISHED" && row;
        });

        const run = await api(`${root}runs`, {
            publicationId: publication.publicationId,
            requestId: randomUUID(),
            matrix,
        });
        const rows = async () => {
            assert.equal(agent.exitCode, null, "Agent exited before settlement");
            const result = await api(`${root}runs/${run.runId}`);
            assert.equal(result.total, 3);
            return result.items;
        };
        await poll("two overlapping navigations", () => pending.has("/A") && pending.has("/B"));
        const [a, b] = await rows();
        const parentOf = async (pid) => {
            const stat = await readFile("/proc/" + pid + "/stat", "utf8");
            const items = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
            return { ppid: Number(items[1]), started: Number(items[19]) };
        };
        const processFor = async (row) => {
            const record = JSON.parse(
                await readFile(join(profile, "execution", "attempts", row.attemptId, "prepared.json"), "utf8"),
            );
            assert.equal(record.attempt_id, row.attemptId);
            assert.equal(record.device_id, device.runtimeId);
            assert.deepEqual(await parentOf(record.supervisor_pid), {
                ppid: agent.pid,
                started: record.supervisor_start,
            });
            assert.deepEqual(await parentOf(record.worker_pid), {
                ppid: record.supervisor_pid,
                started: record.worker_start,
            });
            const candidates = [];
            for (const entry of await readdir("/proc")) {
                if (!/^[0-9]+$/.test(entry)) continue;
                try {
                    if (
                        (await parentOf(entry)).ppid === record.worker_pid &&
                        (await readlink("/proc/" + entry + "/exe")) === bin
                    )
                        candidates.push(Number(entry));
                } catch (e) {
                    if (!["ESRCH", "ENOENT"].includes(e.code)) throw e;
                }
            }
            assert.equal(candidates.length, 1);
            return candidates[0];
        };
        const victim = await processFor(a);
        const survivor = await processFor(b);
        assert.notEqual(victim, survivor);
        assert.equal(await processFor(a), victim);
        process.kill(victim, "SIGKILL");
        await poll("A settled after Chromium crash", async () => (await rows())[0].phase === "CLOSED");
        assert.equal(await processFor(b), survivor);
        pending.get("/B").writeHead(200, { "content-type": "text/html" }).end("<p>ready</p>");
        console.log("PASS two Chromium process trees confirmed, A killed while B remained alive until A receipt");
        const final = await poll("all three receipts", async () => {
            const list = await rows();
            return list.every((r) => r.phase === "CLOSED") && list;
        });
        assert.deepEqual(
            final.map((row) => row.outcome),
            ["ERROR", "PASSED", "PASSED"],
        );

        const receipts = new Set();
        for (const row of final) {
            const path = "reports/" + row.attemptId;
            const report = await api(path);
            assert.equal(report.outcome, row.outcome);
            assert.equal(report.evidence, "ACKNOWLEDGED");
            assert.equal(report.capacity, "RELEASED");
            assert.ok(report.receipt);
            receipts.add(report.receipt);
            const local = JSON.parse(
                await readFile(join(profile, "execution", "attempts", row.attemptId, "stopped.json"), "utf8"),
            );
            assert.deepEqual(local.proof, report.proof);
            assert.equal(report.proof.attempt_id, row.attemptId);
            assert.equal(report.proof.drained, true);
            if (row.outcome === "ERROR") {
                assert.equal(local.reason, "BROWSER_CRASH");
                assert.ok(report.events.some((e) => e.type === "ERROR" && e.code === "BROWSER_CRASH"));
            } else {
                assert.deepEqual(local.artifacts.map((a) => a.name).sort(), [
                    "screenshot.png",
                    "trace.zip",
                    "video.webm",
                ]);
                for (const artifact of local.artifacts) {
                    const bytes = await api(path + "/artifacts/" + artifact.sha256);
                    assert.equal(createHash("sha256").update(bytes).digest("hex"), artifact.sha256);
                }
            }
        }
        assert.equal(receipts.size, 3);
        console.log("PASS real Chromium A crash, B survival, C acquisition, separate receipts and evidence");
    } finally {
        fixture.close();
        fixture.closeAllConnections();
    }
}
