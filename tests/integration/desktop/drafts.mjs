// Reopen one isolated profile with a fresh identity for each effective permission set.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assistant, expected, rights, verifyStreams } from "./assistant.mjs";

const binary = process.argv[2];
assert.ok(binary && process.env.DISPLAY);
const home = await mkdtemp(join(tmpdir(), "veriq-drafts-"));
const token = randomUUID();
const file = join(home, "token");
const accountId = randomUUID();
const workspaceId = randomUUID();
const profile = join(home, "profile");
let role;
const cloud = () => role === "ASSISTANT" || role === "PASSWORD";
const recovery = () => role === "ARCHIVED" || role === "NO_EDIT";
let revoked = 0;
let forwarded = 0;
const alternate = createServer((_req, res) => {
    forwarded++;
    res.writeHead(401).end();
});
let next;
const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    if (req.url === "/api/v1/logout" && role === "CHANGE") {
        assert.equal(req.method, "POST");
        revoked++;
        return res.writeHead(200).end("{}");
    }
    if (req.url.split("?")[0] !== "/api/v1/me" && cloud()) return assistant(req, res, workspaceId);
    if (req.url.split("?")[0] !== "/api/v1/me") return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
            accountId,
            email: "fixture@example.test",
            workspaces: [
                {
                    workspaceId,
                    archived: role === "ARCHIVED",
                    permissions:
                        role === "ASSISTANT"
                            ? rights()
                            : recovery() || role === "VIEWER"
                              ? ["view"]
                              : ["view", "edit"],
                    role: cloud() || recovery() ? "EDITOR" : role,
                    name: role === "CHANGE" ? next : role === "PASSWORD" ? "password" : "test",
                },
            ],
        }),
    );
});
try {
    await mkdir(profile, { mode: 0o700 });
    await writeFile(file, token, { mode: 0o600 });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    alternate.listen(0, "127.0.0.1");
    await once(alternate, "listening");
    next = `http://127.0.0.1:${alternate.address().port}`;
    const cases = {
        ASSISTANT: expected,
        PASSWORD: ["HOST_HTTP_403 FORBIDDEN", "still signed in", "password retired", "SIGNED_OUT"],
        EDITOR: ["empty", "ordered", "variable order", "ambiguous locator", "STALE_TABLE_QUERY"],
        NO_EDIT: ["no edit", "RECORDING_DENIED", "RECORDING_DENIED", "unchanged"],
        ARCHIVED: ["archived", "RECORDING_DENIED", "RECORDING_DENIED", "unchanged"],
        VIEWER: ["RECORDING_DENIED", "RECORDING_DENIED"],
        ADMIN: ["reopened", "restored", "RECORDING_DENIED", "DRAFT_CONFLICT", "preserved"],
        CHANGE: ["INVALID_ORIGIN", "PROXY_INVALID", next, "signed out"],
        RESTART: [next, "signed out"],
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
                VERIQ_CONNECTION_PROBE: ["CHANGE", "RESTART"].includes(role) ? "1" : "0",
                VERIQ_DRAFT_PROBE: "1",
                VERIQ_ASSISTANT_PROBE: cloud() ? "1" : "0",
                VERIQ_WORKSPACE: workspaceId,
                VERIQ_ORIGIN: `http://127.0.0.1:${server.address().port}`,
                VERIQ_EMPLOYEE_TOKEN_FILE: file,
            },
        });
        let out = "",
            err = "";
        child.stdout.setEncoding("utf8").on("data", (s) => (out += s));
        child.stderr.setEncoding("utf8").on("data", (s) => (err += s));
        const [code, signal] = await once(child, "close");
        for (const secret of [
            token,
            "probe-current-only",
            "probe-new-only",
            "私密问题",
            "私密回复",
            "私密标题",
            "回归 A",
            "回归 B",
        ])
            assert.ok(!out.includes(secret) && !err.includes(secret));
        assert.equal(code, 0, signal ?? err.slice(-900));
        const result = out.split("\n").find((line) => line.startsWith("RENDERER "));
        assert.ok(result, "Missing renderer assertion results");
        assert.deepEqual(JSON.parse(result.slice(9)), cases[role]);
        if (role === "ASSISTANT")
            assert.equal(await readFile(join(profile, "attachment"), "utf8"), "source fixture");
    }
    assert.equal(revoked, 1);
    assert.equal(forwarded, 0);
    assert.deepEqual(JSON.parse(await readFile(join(profile, "desktop-connection.json"), "utf8")), {
        origin: next,
        proxy: "http://relay.example:9000",
    });
    console.log(
        "PASS Tauri connection change, old service logout, no credential forwarding and signed-out restart",
    );
    verifyStreams();
    console.log(
        "PASS three Tauri processes, ordered edits and choices, revoked access, restart, scope and conflict checks",
    );
} finally {
    alternate.close();
    alternate.closeAllConnections();
    server.close();
    server.closeAllConnections();
    await rm(home, { recursive: true, force: true });
}
