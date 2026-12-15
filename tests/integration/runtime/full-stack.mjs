// Requires an isolated control plane with an active compiler, a fresh database,
// built Linux runtime binaries and the pinned Playwright Chromium installation.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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
async function api(path, body, expected = 200, token = actor) {
    const response = await fetch(new URL(`/api/v1/${path}`, origin), {
        method: body === undefined ? "GET" : "POST",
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
const grant = await api(`${root}devices`, { name: `runtime-${randomUUID()}`, quota: 2 });
const device = await api("runtime/enroll", { enrollmentToken: grant.enrollmentToken }, 200, null);
secrets.push(actor, grant.enrollmentToken, device.token);
const source = `export default async function test({page,expect,data}){
    await page.setContent("<p>ready</p>");
    if(data.cancel) await page.waitForTimeout(90000);
    await expect(page.locator("p")).toHaveText(data.expected,{ timeout: 1000 });
}`;
const compile = await api(`${root}publications`, { title: "runtime evidence", source, timeoutMs: 120000 }, 202);
const publication = await poll("publication", async () => {
    const row = await api(`${root}compilations/${compile.compilationId}`);
    assert.notEqual(row.state, "FAILED", "Compiler rejected the runtime case");
    return row.state === "PUBLISHED" && row;
});
const run = await api(`${root}runs`, {
    publicationId: publication.publicationId,
    requestId: randomUUID(),
    matrix: [{ cancel: true, expected: "ready" }, { expected: "ready" }, { expected: "wrong" }],
});
const directory = await mkdtemp(join(tmpdir(), "veriq-full-stack-"));
const tokenFile = join(directory, "token");
const profile = join(directory, "agent");
await writeFile(tokenFile, device.token, { mode: 0o600 });
// Keep the operator password and other service credentials out of the runtime.
const childEnv = { VERIQ_SERVER: origin.origin, VERIQ_PROFILE: profile, VERIQ_TOKEN_FILE: tokenFile, VERIQ_LIMIT: "2" };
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
        assert.equal(report.proof.scope, "linux_subreaper");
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
        assert.deepEqual(local.artifacts.map((a) => a.name).sort(), ["screenshot.png", "trace.zip"]);
        assert.deepEqual(
            report.manifest.artifacts,
            local.artifacts.map((a) => a.sha256),
        );
        for (const artifact of local.artifacts) {
            const route = `${path}/artifacts/${artifact.sha256}`;
            await api(route, undefined, 401, device.token);
            const bytes = await api(route);
            privateBytes(bytes);
            assert.equal(bytes.length, artifact.size);
            assert.equal(createHash("sha256").update(bytes).digest("hex"), artifact.sha256);
            assert.equal(bytes.subarray(0, 4).toString("hex"), artifact.name === "trace.zip" ? "504b0304" : "89504e47");
        }
    }
    assert.equal(ids.size, 3);
} finally {
    agent.kill("SIGTERM");
    const [code] = await exit;
    await rm(directory, { recursive: true, force: true });
    privateBytes(Buffer.concat(diagnostics));
    assert.equal(code, 0, "Agent shutdown failed");
}
console.log("PASS publication, cancellation, passed and failed assertions, stop proofs and verified report artifacts");
