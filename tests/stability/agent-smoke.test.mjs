// VERIQ_AGENT=/absolute/path/to/veriq-agent node --test tests/stability/agent-smoke.test.mjs
// A real Linux Agent and IPC endpoint against a local empty queue. The fixture has no owner
// lock or persistence. Its times are unsuitable for P01/P02 acceptance.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test(
    "idle and SIGKILL restart reach real Agent IPC and record complete measurements",
    {
        skip: process.platform !== "linux" || !process.env.VERIQ_AGENT,
    },
    async (t) => {
        const workspaceId = randomUUID(),
            runtimeId = randomUUID(),
            token = randomUUID() + randomUUID();
        const endpoints = new Map([
            ["/api/v1/login", { workspaces: [{ workspaceId }], token: randomUUID() }],
            [`/api/v1/workspaces/${workspaceId}/devices`, { enrollmentToken: randomUUID() }],
            ["/api/v1/runtime/enroll", { token, runtimeId }],
            ["/api/v1/runtime/presence", { workspaceId, runtimeId, sessionEpoch: "1", quota: 1 }],
            ["/api/v1/runtime/claims", null],
        ]);
        const instances = new Set();
        const server = createServer((req, res) => {
            req.resume();
            if (req.url === "/api/v1/runtime/presence") instances.add(req.headers["x-veriq-instance"]);
            const response = endpoints.get(req.url);
            res.statusCode = response === undefined ? 404 : response === null ? 204 : 200;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(response));
        });
        const dir = mkdtempSync(join(tmpdir(), "veriq-agent-smoke-"));
        t.after(() => {
            server.close();
            rmSync(dir, { force: true, recursive: true });
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        for (const mode of ["idle", "restart"]) {
            const output = join(dir, `${mode}.ndjson`);
            const child = spawn(process.execPath, ["benchmarks/runtime.mjs", mode], {
                env: {
                    PATH: process.env.PATH,
                    HOME: dir,
                    VERIQ_AGENT: process.env.VERIQ_AGENT,
                    ...(process.env.VERIQ_SUPERVISOR ? { VERIQ_SUPERVISOR: process.env.VERIQ_SUPERVISOR } : {}),
                    VERIQ_A: `http://127.0.0.1:${server.address().port}`,
                    VERIQ_BENCH_ISOLATED: "1",
                    VERIQ_ADMIN_PASSWORD: "fixture",
                    SECONDS_TO_RUN: "1",
                    ROUNDS: "1",
                    RESULTS: output,
                },
                stdio: ["ignore", "ignore", "inherit"],
            });
            const [code] = await once(child, "exit");
            assert.equal(code, 0);
            const raw = readFileSync(output, "utf8");
            assert.ok(!raw.includes(token));
            const rows = raw
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line));
            assert.equal(rows.at(-1).event, "finished");
            if (mode === "idle") assert.ok(rows.find((row) => row.event === "summary").resources.rssMiB.agent.max > 0);
            else assert.ok(rows.find((row) => row.event === "restart").ms > 0);
        }
        assert.ok(!instances.has(undefined));
        assert.equal(instances.size, 3, "A restarted process needs a new instance");
    },
);
