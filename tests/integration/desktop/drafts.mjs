// Use one profile and origin across four fresh processes, with no production credentials.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assistant, expected, verifyStreams } from "./assistant.mjs";

const binary = process.argv[2];
assert.ok(binary && process.env.DISPLAY);
const home = await mkdtemp(join(tmpdir(), "veriq-drafts-"));
const token = randomUUID();
const file = join(home, "token");
const accountId = randomUUID();
const workspaceId = randomUUID();
const profile = join(home, "profile");
let role;
const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + token);
    if (req.url !== "/api/v1/me" && role === "ASSISTANT") return assistant(req, res, workspaceId);
    if (req.url !== "/api/v1/me") return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
            accountId,
            email: "fixture@example.test",
            workspaces: [{ workspaceId, role: role === "ASSISTANT" ? "EDITOR" : role, name: "test" }],
        }),
    );
});
try {
    await mkdir(profile, { mode: 0o700 });
    await writeFile(file, token, { mode: 0o600 });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const cases = {
        ASSISTANT: expected,
        EDITOR: ["empty", "ordered", "variable order", "ambiguous locator", "STALE_TABLE_QUERY"],
        VIEWER: ["RECORDING_DENIED", "RECORDING_DENIED"],
        ADMIN: ["reopened", "restored", "RECORDING_DENIED", "DRAFT_CONFLICT", "preserved"],
    };
    for (role of Object.keys(cases)) {
        const child = spawn(binary, ["--ignored", "--exact", "log_probe::native_console", "--nocapture"], {
            timeout: 45000,
            stdio: ["ignore", "pipe", "pipe"],
            env: {
                ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VERIQ_"))),
                HOME: home,
                XDG_DATA_HOME: join(home, "data"),
                XDG_CACHE_HOME: join(home, "cache"),
                XDG_CONFIG_HOME: join(home, "config"),
                VERIQ_PROFILE: profile,
                VERIQ_LOG_PROBE: "1",
                VERIQ_DRAFT_PROBE: "1",
                VERIQ_ASSISTANT_PROBE: role === "ASSISTANT" ? "1" : "0",
                VERIQ_WORKSPACE: workspaceId,
                VERIQ_ORIGIN: "http://127.0.0.1:" + server.address().port,
                VERIQ_EMPLOYEE_TOKEN_FILE: file,
            },
        });
        let out = "",
            err = "";
        child.stdout.setEncoding("utf8").on("data", (s) => (out += s));
        child.stderr.setEncoding("utf8").on("data", (s) => (err += s));
        const [code, signal] = await once(child, "close");
        for (const secret of [token, "私密问题", "私密回复", "私密标题", "回归 A", "回归 B"]) assert.ok(!out.includes(secret) && !err.includes(secret));
        assert.equal(code, 0, signal ?? err.slice(-900));
        const result = out.split("\n").find((line) => line.startsWith("RENDERER "));
        assert.ok(result, "Missing renderer assertion results");
        assert.deepEqual(JSON.parse(result.slice(9)), cases[role]);
    }
    verifyStreams();
    console.log(
        "PASS three Tauri processes, ordered edits and choices, revoked access, restart, scope and conflict checks",
    );
} finally {
    server.close();
    server.closeAllConnections();
    await rm(home, { recursive: true, force: true });
}
