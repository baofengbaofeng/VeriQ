/**
 * Real CLI help must expose online claiming and historical report reading; retired offline startup, signed
 * package download, and result import must not enter the command parser.
 */
import { requirePresent } from "@veriq/contracts/required";
import { execFile, execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, realpath, rm, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { attachmentBatchCount, attachmentBodyBytes } from "@veriq/contracts";

test("MVP CLI exposes connected runtime and historical reports", () => {
    const help = (...args: string[]) =>
        execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args, "--help"], { encoding: "utf8" });
    const root = help();
    assert.match(root, /^ {2}runtime +Run and control the online Agent$/m);
    assert.match(root, /^ {2}results +Historical local reports/m);
    assert.doesNotMatch(root, /^ {2}(run|bundle|upload)\b/m);
    const results = help("results");
    assert.match(results, /^ {2}history \[options\]$/m);
    assert.match(results, /^ {2}report \[options\] <runId>$/m);
    assert.match(results, /^ {2}cancel \[options\] <runId>$/m);
    assert.match(results, /^ {2}recover +Reconcile an interrupted local host/m);
    assert.doesNotMatch(results, /^ {2}(run|upload)\b/m);
});

const workspaceId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const diagnosticsPath = `/api/v1/workspaces/${workspaceId}/runs/${runId}/diagnostics`;
const token = "fixture-only-employee-oauth";

function employeeCommand(
    { origin, configDir }: { origin: string; configDir: string },
    command: readonly string[],
    ...options: string[]
) {
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
        const child = execFile(
            process.execPath,
            [
                "--import",
                "tsx",
                "src/cli.ts",
                "--config-dir",
                configDir,
                ...command,
                "--server",
                origin,
                "--workspace",
                workspaceId,
                ...options,
            ],
            { cwd: fileURLToPath(new URL("..", import.meta.url)), timeout: 10_000 },
            (error, stdout, stderr) => {
                const code = error ? error.code : 0;
                if (typeof code === "number") resolve({ code, stdout, stderr });
                else reject(error);
            },
        );
        child.stdin?.on("error", reject);
        child.stdin?.end(`${token}\n`);
    });
}

async function employeeCliFixture(t: TestContext, body: object, status = 200) {
    const configDir = await mkdtemp(join(await realpath(tmpdir()), "veriq-employee-cli-"));
    t.after(() => rm(configDir, { recursive: true, force: true }));
    const requests: Array<{
        method: string | undefined;
        path: string | undefined;
        authorization: string | undefined;
        cookie: string | undefined;
        body?: string;
        contentType?: string;
    }> = [];
    const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            const contentType = request.headers["content-type"];
            requests.push({
                method: request.method,
                path: request.url,
                authorization: request.headers.authorization,
                cookie: request.headers.cookie,
                ...(chunks.length ? { body: Buffer.concat(chunks).toString("utf8") } : {}),
                ...(contentType ? { contentType } : {}),
            });
            response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return { requests, origin: `http://127.0.0.1:${address.port}`, configDir };
}

const diagnosticsCommand = ["report", "diagnostics", "--run-id", runId];

test("report diagnostics submits default and explicit page queries with employee OAuth", async (t) => {
    const receipt = { data: { items: [], total: 0, totalPages: 0, page: 4, size: 7 } };
    const fixture = await employeeCliFixture(t, receipt);
    const { requests, origin } = fixture;
    const defaults = await employeeCommand(fixture, diagnosticsCommand, "--kind", "FAILURE");
    assert.equal(defaults.code, 0, defaults.stderr);
    const filtered = await employeeCommand(
        fixture,
        diagnosticsCommand,
        "--kind",
        "RETRY_RECOVERY",
        "--page",
        "4",
        "--size",
        "7",
        "--query",
        "重试 + %?",
    );
    assert.equal(filtered.code, 0, filtered.stderr);
    assert.deepEqual(JSON.parse(filtered.stdout), receipt);
    const combined = await employeeCommand(fixture, diagnosticsCommand, "--kind", "ALL");
    assert.equal(combined.code, 0, combined.stderr);
    assert.equal(requests.length, 3);
    for (const request of requests) {
        assert.equal(request.method, "GET");
        assert.equal(request.authorization, `Bearer ${token}`);
        assert.equal(request.cookie, undefined);
    }
    const urls = requests.map(({ path }) => new URL(path ?? "", origin));
    assert.deepEqual(
        urls.map((url) => url.pathname),
        [diagnosticsPath, diagnosticsPath, diagnosticsPath],
    );
    assert.deepEqual(
        urls.map((url) => Object.fromEntries(url.searchParams)),
        [
            { kind: "FAILURE", page: "1", size: "25" },
            { kind: "RETRY_RECOVERY", page: "4", size: "7", q: "重试 + %?" },
            { kind: "ALL", page: "1", size: "25" },
        ],
    );
});

test("report diagnostics rejects an unsupported kind before making a request", async (t) => {
    const fixture = await employeeCliFixture(t, {});
    const result = await employeeCommand(fixture, diagnosticsCommand, "--kind", "SUCCESS");
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /FAILURE.*RETRY_RECOVERY/);
    assert.equal(fixture.requests.length, 0);
});

const dashboardCommand = ["quality", "dashboard"];

test("quality dashboard sends its default and selected windows to the employee endpoint", async (t) => {
    const receipt = { data: { days: 90 } };
    const fixture = await employeeCliFixture(t, receipt);
    for (const options of [[], ["--days", "7"], ["--days", "90"]]) {
        const result = await employeeCommand(fixture, dashboardCommand, ...options);
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), receipt);
    }
    assert.deepEqual(
        fixture.requests,
        ["30", "7", "90"].map((days) => ({
            method: "GET",
            path: `/api/v1/workspaces/${workspaceId}/quality/dashboard?days=${days}`,
            authorization: `Bearer ${token}`,
            cookie: undefined,
        })),
    );
});

test("quality dashboard rejects an unsupported window before making a request", async (t) => {
    const fixture = await employeeCliFixture(t, {});
    const result = await employeeCommand(fixture, dashboardCommand, "--days", "8");
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /7.*30.*90/);
    assert.equal(fixture.requests.length, 0);
});

const sessionId = "33333333-3333-4333-8333-333333333333";
const defectId = "44444444-4444-4444-8444-444444444444";
const proposalId = "55555555-5555-4555-8555-555555555555";
const agentSessions = `/api/v1/workspaces/${workspaceId}/agent/sessions`;
const sendCommand = ["agent", "send", sessionId];
const createdAt = "2026-12-04T15:00:00.000000Z";

test("agent session-create sends optional title and prints the employee session receipt", async (t) => {
    const receipt = { data: { id: sessionId, workspaceId, title: "修复讨论", createdAt, archived: false } };
    const fixture = await employeeCliFixture(t, receipt, 201);
    const result = await employeeCommand(fixture, ["agent", "session-create"], "--title", "修复讨论");
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), receipt);
    assert.deepEqual(fixture.requests, [
        {
            method: "POST",
            path: agentSessions,
            authorization: `Bearer ${token}`,
            cookie: undefined,
            contentType: "application/json",
            body: JSON.stringify({ title: "修复讨论" }),
        },
    ]);
});

test("agent send defaults routing and forwards explicit defect and proposal identities", async (t) => {
    const receipt = {
        data: {
            id: "66666666-6666-4666-8666-666666666666",
            text: "请分析执行结果",
            status: "COMPLETED",
            createdAt,
            reply: "Synthetic reply",
        },
    };
    const fixture = await employeeCliFixture(t, receipt);
    const cases = [
        {
            requestId: "77777777-7777-4777-8777-777777777777",
            text: "请分析执行结果",
            runId,
        },
        {
            requestId: "88888888-8888-4888-8888-888888888888",
            text: "请分析缺陷",
            domain: "DEFECT_REPAIR",
            defectId,
        },
        {
            requestId: "99999999-9999-4999-8999-999999999999",
            text: "confirm",
            expectedProposalId: proposalId,
        },
    ];
    const bodyPath = join(fixture.configDir, "agent-turn.json");
    for (const turn of cases) {
        await writeFile(bodyPath, JSON.stringify(turn));
        const result = await employeeCommand(fixture, sendCommand, "--body-file", bodyPath);
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), receipt);
    }
    assert.deepEqual(
        fixture.requests.map((request) => JSON.parse(request.body ?? "")),
        [{ ...cases[0], domain: "AUTO" }, cases[1], { ...cases[2], domain: "AUTO" }],
    );
    assert.deepEqual(
        fixture.requests.map(({ body: _body, ...request }) => request),
        Array.from({ length: 3 }, () => ({
            method: "POST",
            path: `${agentSessions}/${sessionId}/turns`,
            authorization: `Bearer ${token}`,
            cookie: undefined,
            contentType: "application/json",
        })),
    );
});

test("agent send refuses invalid UTF-8 and oversized files before submitting", async (t) => {
    const fixture = await employeeCliFixture(t, {});
    const invalid = join(fixture.configDir, "invalid.json");
    const oversized = join(fixture.configDir, "oversized.json");
    await writeFile(invalid, Buffer.from([0x7b, 0xff, 0x7d]));
    await writeFile(oversized, "");
    await truncate(oversized, attachmentBodyBytes(attachmentBatchCount) + 1);
    const rejected: Array<[string, string]> = [
        [invalid, "AGENT_BODY_INVALID"],
        [oversized, "AGENT_BODY_LIMIT"],
    ];
    if (process.platform !== "win32") {
        const fifo = join(fixture.configDir, "body-pipe");
        execFileSync("mkfifo", [fifo]);
        rejected.push([fifo, "AGENT_BODY_INVALID"]);
    }
    for (const [bodyPath, code] of rejected) {
        const result = await employeeCommand(fixture, sendCommand, "--body-file", bodyPath);
        assert.equal(result.code, 1);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, new RegExp(`VeriQ: ${code}\\.`));
    }
    assert.equal(fixture.requests.length, 0);
});

test("database evidence CLI reads the exact attempt and verifies a named rule through the employee API", async (t) => {
    const fixture = await employeeCliFixture(t, { data: { outcome: "SUPPORTED" } });
    const attemptId = "33333333-3333-4333-8333-333333333333";
    const selection = {
        connectionRevision: 2,
        attemptId,
        connectionId: "44444444-4444-4444-8444-444444444444",
        object: "orders",
        rule: "paid",
        requestId: "55555555-5555-4555-8555-555555555555",
    };
    const file = join(fixture.configDir, "selection.json");
    await writeFile(file, JSON.stringify(selection));
    const read = await employeeCommand(fixture, ["evidence", "database", runId], "--attempt", attemptId);
    assert.equal(read.code, 0, read.stderr);
    const verify = await employeeCommand(fixture, ["evidence", "database-verify", runId], "--body-file", file);
    assert.equal(verify.code, 0, verify.stderr);
    const base = `/api/v1/workspaces/${workspaceId}/runs/${runId}/database-evidence`;
    assert.deepEqual(
        fixture.requests.map(({ method, path }) => [method, path]),
        [
            ["GET", base + "?includeObservedAt=true&attemptId=" + attemptId],
            ["POST", base + "/verify-v2"],
        ],
    );
    assert.deepEqual(JSON.parse(requirePresent(requirePresent(fixture.requests[1]).body)), selection);
    assert.ok(fixture.requests.every((request) => request.authorization === `Bearer ${token}` && !request.cookie));
    assert.deepEqual(JSON.parse(verify.stdout), { data: { outcome: "SUPPORTED" } });
});
