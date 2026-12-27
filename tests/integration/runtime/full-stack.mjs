// Requires an isolated control plane with an active compiler, a fresh database,
// built Linux runtime binaries and the pinned Playwright Chromium installation.
import { checkEvidence } from "../assets/evidence.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { start } from "../../../apps/desktop/recorder/browser.mjs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const env = process.env;
const base = env.VERIQ_A;
const password = env.VERIQ_ADMIN_PASSWORD;
assert.ok(base && password, "Specify VERIQ_A and VERIQ_ADMIN_PASSWORD");
const origin = new URL(base);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname), "Use an isolated loopback API");
const secrets = [password];
function privateBytes(bytes) {
    for (const value of secrets) assert.ok(!bytes.includes(value), "credential exposed by runtime");
}
let actor;
async function api(path, body, expected = 200, token = actor, method) {
    const response = await fetch(new URL(`/api/v1/${path}`, origin), {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
    });
    assert.equal(response.status, expected, `${path} HTTP status`);
    if (!response.ok) return;
    if (response.headers.get("content-type") === "application/octet-stream")
        return Buffer.from(await response.arrayBuffer());
    return response.json();
}
async function poll(label, read) {
    const end = Date.now() + 180000;
    do {
        const result = await read();
        if (result) return result;
        await sleep(500);
    } while (Date.now() < end);
    assert.fail(`Timed out waiting for ${label}`);
}
const login = await api("login", { email: "admin@example.test", password });
actor = login.token;
const root = `workspaces/${login.workspaces[0].workspaceId}/`;
const engineId = `node24-playwright1.65.0-chromium1254-${process.platform}-${process.arch}`;
const grant = await api(`${root}devices`, { name: `runtime-${randomUUID()}`, quota: 2, engineId });
const device = await api("runtime/enroll", { enrollmentToken: grant.enrollmentToken }, 200, null);
secrets.push(actor, grant.enrollmentToken, device.token);
const asset = (action, body, status) => api(root + "assets/" + action, body, status);
const requirement = await asset("import-requirement", {
    key: "DOC_" + randomUUID().toUpperCase(),
    title: "Checkout",
    expectedRevision: 0,
    files: [{ name: "spec.md", dataBase64: Buffer.from("# Checkout\n\nSubmit").toString("base64") }],
});
const anchor = "spec.md#line:3";
assert.equal((await asset("get-version", { id: requirement.id })).body.anchors[anchor], "Submit");
const matrix = [
    { key: "cancel", cancel: true, expected: "ready" },
    { key: "match", expected: "ready" },
    { key: "mismatch", expected: "wrong" },
];
const dataset = await asset("save-version", {
    kind: "DATASET",
    key: "DATA_" + randomUUID().toUpperCase(),
    title: "Checkout cases",
    expectedRevision: 0,
    body: { rows: matrix },
});
const fixture = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
        "<button onclick=\"document.querySelector('p')" +
            '.textContent=\'ready\'">Submit</button><p>pending</p><a download="checkout.txt" ' +
            'href="data:text/plain,order-42">Save</a>',
    );
});
fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
fixture.unref();
const recorder = await start("http://127.0.0.1:" + fixture.address().port, true, env.VERIQ_TRUSTED_TESTS === "1");
let source;
try {
    await recorder.navigate("/checkout");
    await recorder.mode("record");
    await recorder.page.locator("button").click();
    await poll("recorded click", () => recorder.poll().some((event) => event.type === "click"));
    source = recorder
        .source()
        .replace("{ page, data }", "{ page, data, expect }")
        .replace(
            /}\s*$/,
            `
    if(data.cancel) await page.waitForTimeout(90000);
    const ready=page.waitForEvent("download");
    await page.locator("a").click();
    await ready;
    await expect(page.locator("p")).toHaveText(data.expected,{ timeout: 1000 });
}`,
        );
    assert.match(source, /\.click\(\)/);
} finally {
    await recorder.close();
}
const compile = await api(
    `${root}publications`,
    {
        engineId,
        title: "runtime evidence",
        source,
        dependencies: [dataset.id],
        timeoutMs: 120000,
    },
    202,
);
const publication = await poll("publication", async () => {
    const row = await api(`${root}compilations/${compile.compilationId}`);
    assert.notEqual(row.state, "FAILED", "Compiler rejected the runtime case");
    return row.state === "PUBLISHED" && row;
});
await asset("link-case", { requirementId: requirement.id, publicationId: publication.publicationId, anchor });
const run = await api(`${root}runs`, {
    publicationId: publication.publicationId,
    requestId: randomUUID(),
    matrix,
});
const directory = await mkdtemp(join(tmpdir(), "veriq-full-stack-"));
const tokenFile = join(directory, "token");
const profile = join(directory, "agent");
await writeFile(tokenFile, device.token, { mode: 0o600 });
// Keep the operator password and other service credentials out of the runtime.
const childEnv = {
    VERIQ_SERVER: origin.origin,
    VERIQ_PROFILE: profile,
    VERIQ_TOKEN_FILE: tokenFile,
    VERIQ_LIMIT: "2",
    VERIQ_RECORD_VIDEO: "1",
    VERIQ_RECORD_DOWNLOADS: "1",
};
for (const k of [
    "PATH",
    "HOME",
    "VERIQ_SUPERVISOR",
    "VERIQ_TRUSTED_TESTS",
    "VERIQ_WORKER",
    "PLAYWRIGHT_BROWSERS_PATH",
]) {
    if (env[k]) childEnv[k] = env[k];
}
const command = env.VERIQ_AGENT ?? resolve(env.CARGO_TARGET_DIR ?? "target", "debug/veriq-agent");
const agent = spawn(command, [], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
const exit = once(agent, "exit");
const diagnostics = [];
for (const stream of [agent.stdout, agent.stderr]) stream.on("data", (bytes) => diagnostics.push(bytes));
try {
    const rows = async () => {
        assert.equal(agent.exitCode, null, "Agent exited before settlement");
        const result = await api(`${root}runs/${run.runId}`);
        assert.equal(result.total, 3);
        return result.items;
    };
    const first = await poll("activation", async () => {
        const [attempt] = await rows();
        return ["ACTIVATED", "RUNNING"].includes(attempt.phase) && attempt;
    });
    const cancelPath = `${root}attempts/${first.attemptId}/cancel`;
    await api(cancelPath, { fencingToken: String(Number(first.fencingToken) + 1) }, 409);
    const cancelled = await api(cancelPath, { fencingToken: first.fencingToken });
    assert.equal(cancelled.accepted, true);
    const final = await poll("all three receipts", async () => {
        const list = await rows();
        return list.every((r) => r.phase === "CLOSED") && list;
    });
    assert.deepEqual(
        final.map((row) => row.outcome),
        ["CANCELLED", "PASSED", "FAILED"],
    );
    const ids = new Set();
    for (const row of final) {
        const path = `reports/${row.attemptId}`;
        await api(path, undefined, 401, device.token);
        const report = await api(path);
        privateBytes(JSON.stringify(report));
        assert.equal(report.outcome, row.outcome);
        assert.equal(report.runId, run.runId);
        assert.equal(report.publicationId, publication.publicationId);
        assert.equal(report.capacity, "RELEASED");
        assert.equal(report.evidence, "ACKNOWLEDGED");
        assert.ok(report.receipt);
        ids.add(report.receipt);
        assert.equal(report.proof.attempt_id, row.attemptId);
        assert.equal(report.proof.device_id, device.runtimeId);
        assert.equal(report.proof.fence, Number(row.fencingToken));
        assert.equal(
            report.proof.scope,
            { linux: "linux_subreaper", win32: "windows_job", darwin: "macos_controlled" }[process.platform],
        );
        assert.equal(report.proof.drained, true);
        assert.equal(report.proof.gate_closed, true);
        assert.equal(report.eventCount, report.events.length);
        assert.equal(report.eventCount, report.manifest.eventCount);
        for (const [i, event] of report.events.entries()) assert.equal(event.seq, i + 1);
        const attempt = join(profile, "execution", "attempts", row.attemptId);
        const local = JSON.parse(await readFile(join(attempt, "stopped.json"), "utf8"));
        assert.deepEqual(local.proof, report.proof);
        for (const file of await readdir(join(attempt, "logs")))
            privateBytes(await readFile(join(attempt, "logs", file)));
        if (row.outcome === "CANCELLED") continue;
        assert.equal(report.events.find((e) => e.type === "STEP_FINISHED")?.outcome, row.outcome);
        assert.equal(report.events.at(-1).type, "COMPLETED");
        assert.deepEqual(local.artifacts.map((a) => a.name).sort(), [
            "downloads.tar",
            "screenshot.png",
            "trace.zip",
            "video.webm",
        ]);
        assert.deepEqual(
            report.manifest.artifacts,
            local.artifacts.map((a) => a.sha256),
        );
        const evidencePath = root + "attempts/" + row.attemptId + "/artifacts";
        const listing = await api(evidencePath + "?sort=kind:asc");
        assert.deepEqual(
            listing.items.map((file) => file.kind),
            ["DOWNLOAD", "SCREENSHOT", "TRACE", "VIDEO"],
        );
        const traces = await api(
            root +
                "runs/" +
                run.runId +
                "/report/artifacts?caseExecutionId=" +
                row.jobId +
                "&includeLabels=true&kinds=TRACE",
        );
        assert.equal(traces.total, 1);
        assert.equal(traces.items[0].caseExecutionId, row.jobId);
        assert.equal(traces.items[0].attemptId, row.attemptId);
        const traceBytes = await api(evidencePath + "/" + traces.items[0].id);
        assert.equal(createHash("sha256").update(traceBytes).digest("hex"), traces.items[0].sha256);
        await api(evidencePath + "/" + randomUUID(), undefined, 404);
        console.log("PASS scoped report trace filter and verified public artifact download");
        for (const artifact of local.artifacts) {
            const route = `${path}/artifacts/${artifact.sha256}`;
            await api(route, undefined, 401, device.token);
            const bytes = await api(route);
            privateBytes(bytes);
            assert.equal(bytes.length, artifact.size);
            assert.ok(report.artifacts.some((f) => f.sha256 === artifact.sha256 && f.size === bytes.length));
            if (artifact.name === "downloads.tar") {
                assert.equal(bytes.subarray(512, 520).toString(), "order-42");
                assert.equal(bytes.includes("checkout.txt"), false);
            }
            if (env.VERIQ_REPORT_PROBE && row.outcome === "FAILED" && artifact.name === "trace.zip") {
                await writeFile(
                    env.VERIQ_REPORT_PROBE,
                    JSON.stringify({
                        attemptId: row.attemptId,
                        digest: artifact.sha256,
                        receipt: report.receipt,
                    }),
                );
            }
            assert.equal(createHash("sha256").update(bytes).digest("hex"), artifact.sha256);
            assert.equal(
                bytes.subarray(0, 4).toString("hex"),
                {
                    "downloads.tar": "646f776e",
                    "trace.zip": "504b0304",
                    "screenshot.png": "89504e47",
                    "video.webm": "1a45dfa3",
                }[artifact.name],
            );
        }
    }
    assert.equal(ids.size, 3);
    const failed = final[2].attemptId;
    const defect = await asset("open-defect", { attemptId: failed, title: "Unexpected checkout message" });
    if (env.VERIQ_EVIDENCE_SOURCES) await checkEvidence(asset, defect.id);
    const defectDirectory = root + "test-defects";
    const eligible = await api(
        defectDirectory + "/execution-options?source=AUTOMATED&executionId=" + final[2].jobId,
    );
    assert.equal(eligible.items[0].outcome, "FAILED");
    const triage = await api(defectDirectory, {
        requestId: randomUUID(),
        title: "Order failure",
        description: "Checkout assertion",
        caseExecutionId: final[2].jobId,
    });
    assert.equal(triage.runId, run.runId);
    assert.equal(triage.caseExecutionId, final[2].jobId);
    const update = (data, status = 200) => api(defectDirectory + "/" + triage.id, data, status, actor, "PATCH");
    await update({ revision: 1, state: "READY_FOR_RETEST" });
    await update({ revision: 2, state: "CLOSED", retestCaseExecutionId: final[2].jobId }, 409);
    const manual = await asset("assign-manual", {
        publicationId: publication.publicationId,
        assigneeId: login.accountId,
        title: "Verify checkout",
        steps: [{ instruction: "Submit", expected: "ready" }],
    });
    await asset("record-step", {
        id: manual.id,
        expectedRevision: 1,
        index: 0,
        outcome: "PASSED",
        observation: "ready",
    });
    await asset("complete-manual", { id: manual.id, expectedRevision: 2 });
    // A previous passing attempt or an unrelated manual observation cannot close this failure.
    const revision = { id: defect.id, expectedRevision: 1 };
    await asset("record-retest", { ...revision, manualId: manual.id }, 409);
    await asset("record-retest", { ...revision, attemptId: final[1].attemptId }, 409);
    const planName = "Checkout " + randomUUID();
    const plan = await api(root + "plans/create", {
        name: planName,
        at: "02:30",
        timeZone: "UTC",
        fold: "SECOND",
        missed: "CATCH_UP",
        publicationId: publication.publicationId,
        sequential: true,
        matrix: [matrix[1]],
    });
    const trigger = { planId: plan.planId, revision: 1, requestId: randomUUID() };
    const retry = await api(root + "plans/trigger", trigger);
    assert.deepEqual(await api(root + "plans/trigger", trigger), retry);
    await api(root + "plans/setEnabled", { planId: plan.planId, revision: 1, enabled: false });
    const passed = await poll("new passing attempt", async () => {
        const [row] = (await api(root + "runs/" + retry.runId)).items;
        return row.phase === "CLOSED" && row;
    });
    assert.equal(passed.outcome, "PASSED");
    const notices = await api("notifications?kinds=RUN_STARTED,RUN_FINISHED&q=" + encodeURIComponent(planName));
    assert.equal(notices.total, 2);
    assert.ok(notices.items.every((n) => n.runId === retry.runId && n.planName === planName));
    assert.equal(notices.items.find((n) => n.kind === "RUN_FINISHED").outcome, "PASSED");
    assert.equal(notices.items.find((n) => n.kind === "RUN_STARTED").outcome, null);
    console.log("PASS manual plan trigger, replay, real worker and start and finish notifications");
    const options = await api(
        defectDirectory + "/execution-options?defectId=" + triage.id + "&executionId=" + passed.jobId,
    );
    assert.equal(options.items[0].outcome, "PASSED");
    const closed = await update({ revision: 2, state: "CLOSED", retestCaseExecutionId: passed.jobId });
    assert.equal(closed.state, "CLOSED");
    assert.equal(closed.retestCaseExecutionId, passed.jobId);
    assert.equal(closed.caseExecutionId, final[2].jobId);
    console.log("PASS automated defect selection, run provenance and passing retest on another job");
    await asset("record-retest", { ...revision, attemptId: passed.attemptId });
    const detail = await asset("get-defect", { id: defect.id });
    assert.equal(detail.state, "CLOSED");
    assert.equal(detail.retests[0].attemptId, passed.attemptId);
    const firstEdit = await api(
        defectDirectory + "/" + defect.id,
        { revision: detail.revision, issueKey: "AUTO-1" },
        200,
        actor,
        "PATCH",
    );
    assert.equal(firstEdit.retestCaseExecutionId, passed.jobId);
    assert.equal((await api(defectDirectory + "/" + defect.id)).retestCaseExecutionId, passed.jobId);
    assert.equal((await api("reports/" + failed)).outcome, "FAILED");
    const dashboard = await asset("get-dashboard", { days: 7 });
    assert.ok(dashboard.requirements.covered >= 1);
    assert.ok(dashboard.totals.manual.PASSED >= 1);
    assert.ok(dashboard.totals.defects.CLOSED >= 1);
    assert.ok(dashboard.totals.automated.FAILED >= 1);
    console.log(
        "PASS requirement anchor, dataset, recorded click, manual observation, failure, automated " +
            "retest and dashboard history",
    );
    const trace = () => asset("get-trace", { id: requirement.id, historySize: 100 });
    await asset("link-case", {
        requirementId: requirement.id,
        publicationId: publication.publicationId,
        anchor: "spec.md#line:1",
    });
    const original = await trace();
    assert.equal(original.items.length, 2);
    assert.deepEqual(original.items[0].automated, original.items[1].automated);
    assert.deepEqual(original.items[0].manual, original.items[1].manual);
    assert.ok(original.items[0].automated.some((row) => row.attemptId === failed));
    assert.ok(original.items[0].manual.some((row) => row.manualId === manual.id));
    const summary = await api(root + "quality/dashboard?period=30D");
    assert.ok(summary.runs.failed >= 1);
    assert.ok(summary.runs.passed >= 1);
    assert.ok(summary.requirements.linked >= 1);
    assert.equal(
        summary.periodTrend.reduce((n, row) => n + row.failed, 0),
        summary.runs.failed,
    );
    const debug = {
        publicationId: publication.publicationId,
        requestId: randomUUID(),
        matrix: matrix.slice(1),
        debug: true,
    };
    const session = await api(root + "runs", debug);
    await api(root + "runs", { ...debug, debug: false }, 409);
    const attempts = await poll("two debug results", async () => {
        const { items } = await api(root + "runs/" + session.runId);
        return items.length === 2 && items.every((item) => item.phase === "CLOSED") && items;
    });
    assert.deepEqual(
        attempts.map((item) => item.outcome),
        ["PASSED", "FAILED"],
    );
    for (const row of attempts) {
        assert.equal(row.debug, true);
        assert.equal((await api("reports/" + row.attemptId)).debug, true);
    }
    assert.equal((await api("reports/" + failed)).debug, false);
    await asset("open-defect", { attemptId: attempts[1].attemptId, title: "debug only" }, 404);
    assert.equal(
        (await api(defectDirectory + "/execution-options?source=AUTOMATED&executionId=" + attempts[1].jobId)).total,
        0,
    );
    await api(
        defectDirectory,
        { requestId: randomUUID(), title: "Debug", description: "Excluded", caseExecutionId: attempts[1].jobId },
        404,
    );
    assert.deepEqual(await trace(), original);
    const updated = await api(root + "quality/dashboard?period=30D");
    assert.deepEqual(updated.runs, summary.runs);
    assert.deepEqual(updated.defects, summary.defects);
    console.log("PASS dashboard formal totals and failure trend exclude debug activity");
    const after = await asset("get-dashboard", { days: 7 });
    assert.deepEqual(after.totals.automated, dashboard.totals.automated);
    assert.deepEqual(after.totals.defects, dashboard.totals.defects);
    for (const outcome of ["PASSED", "FAILED"]) {
        assert.equal(after.totals.debug[outcome], dashboard.totals.debug[outcome] + 1);
        assert.equal(
            Object.values(after.days).reduce((sum, bucket) => sum + bucket.debug[outcome], 0),
            after.totals.debug[outcome],
        );
    }
    console.log("PASS debug runs have separate daily and total counts and cannot affect formal history or defects");
    if (env.VERIQ_TEST_DEVICE_SLOTS === "2") {
        const { browserCrash } = await import("./browser-crash.mjs");
        await browserCrash({ api, root, agent, profile, device, poll });
    }
} finally {
    fixture.close();
    agent.kill("SIGTERM");
    const [code] = await exit;
    await rm(directory, { recursive: true, force: true });
    privateBytes(Buffer.concat(diagnostics));
    assert.equal(code, 0, "Agent shutdown failed");
}
console.log(
    "PASS publication, cancellation, passed and failed assertions, stop proofs and verified report artifacts",
);
