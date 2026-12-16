// Linux LOG04. Run the test executable with the real Tauri builder and bundled renderer.
// Only an ephemeral test origin and a local synthetic session are visible to the process.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkConsole, checkControl, normalize } from "./verify.mjs";

const binary = process.argv[2];
assert.ok(binary && process.env.DISPLAY);
const directory = await mkdtemp(join(tmpdir(), "veriq-logs-"));
const token = randomUUID();
const file = join(directory, "token");
const seen = [];
const server = createServer((req, res) => {
    assert.equal(req.url, "/api/v1/me");
    assert.equal(req.headers.authorization, "Bearer " + token);
    const status = seen.length % 2 ? 429 : 200;
    seen.push({
        headers: { "x-trace-id": req.headers["x-trace-id"], "x-cspanid": req.headers["x-cspanid"] },
        method: req.method,
        status,
    });
    res.writeHead(status, { "content-type": "application/json" }).end(
        JSON.stringify({ accountId: "fixture", workspaces: [] }),
    );
});
try {
    await writeFile(file, token, { mode: 0o600 });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const child = spawn(binary, ["--ignored", "--exact", "log_probe::native_console", "--nocapture"], {
        timeout: 45000,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
            ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VERIQ_"))),
            HOME: directory,
            XDG_DATA_HOME: join(directory, "data"),
            XDG_CACHE_HOME: join(directory, "cache"),
            XDG_CONFIG_HOME: join(directory, "config"),
            VERIQ_PROFILE: join(directory, "profile"),
            VERIQ_LOG_PROBE: "1",
            VERIQ_ORIGIN: "http://127.0.0.1:" + server.address().port,
            VERIQ_EMPLOYEE_TOKEN_FILE: file,
            LOG_LEVEL: "NOTICE",
        },
    });
    let out = "",
        err = "";
    child.stdout.setEncoding("utf8").on("data", (v) => (out += v));
    child.stderr.setEncoding("utf8").on("data", (v) => (err += v));
    const [code, signal] = await once(child, "close");
    assert.ok(!out.includes(token) && !err.includes(token), "Session in diagnostic output");
    assert.equal(code, 0, signal ?? err.slice(-900));
    const guides = out.split("\n").filter((s) => s.startsWith("GUIDE "));
    for (const path of ["/desktop/index.html", "/guide.css", "/guide.js", "/index.js", "/desktop/catalog.json",
        "/desktop/settings-diagnostics.html"]) {
        assert.ok(guides.includes("GUIDE " + path), "Missing " + path + " in " + guides.join(", "));
    }
    console.log("PASS native offline guide index, assets, catalog and nested article");
    const rows = err.split("\n").filter((s) => s.startsWith("["));
    assert.ok(
        rows.some(
            (s) =>
                s.includes("event=desktop.started") &&
                normalize(s) === "[NOTICE] _undef||source=desktop||event=desktop.started",
        ),
    );
    const http = rows.filter((s) => s.includes(" _com_http_"));
    assert.ok(seen.length >= 2);
    assert.equal(http.length, seen.length);
    assert.equal(new Set(seen.map((r) => r.headers["x-trace-id"])).size, seen.length);
    for (const request of seen)
        checkControl(
            http.find((line) => line.includes(request.headers["x-trace-id"])),
            request,
            "desktop.control",
        );
    const encoded = out.split("\n").find((line) => line.startsWith("RENDERER "));
    assert.ok(encoded, "Missing native renderer output");
    checkConsole("desktop.renderer", JSON.parse(encoded.slice(9)));
    console.log(
        "PASS Tauri host startup and",
        seen.length,
        "correlated HTTP records on stderr, six WebKitGTK renderer records",
    );
} finally {
    server.close();
    server.closeAllConnections();
    await rm(directory, { recursive: true, force: true });
}
