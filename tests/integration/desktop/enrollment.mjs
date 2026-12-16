// Run on Linux with the log-probe binary, compiled renderer and a disposable profile.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
const exec = promisify(execFile);
const home = await mkdtemp("/tmp/vqe-");
const profile = join(home, "p");
const file = join(home, "employee");
const employee = randomUUID(),
    accountId = randomUUID(),
    workspaceId = randomUUID(),
    device = randomUUID();
const grant = randomBytes(32).toString("hex"),
    token = randomBytes(32).toString("hex");
const prefix = "/api/v1/workspaces/" + workspaceId + "/devices";
let creates = 0,
    exchanges = 0,
    revoke = 0,
    presence = 0;
let retiring = false;
const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const b of req) chunks.push(b);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    const send = (v) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(v));
    if (req.url === "/api/v1/runtime/enroll") {
        assert.equal(req.headers.authorization, undefined);
        assert.deepEqual(body, { enrollmentToken: grant });
        exchanges++;
        return send({ runtimeId: device, token });
    }
    if (req.url.startsWith("/api/v1/runtime/")) {
        assert.equal(req.headers.authorization, "Bearer " + token);
        if (req.url.endsWith("/presence")) {
            presence++;
            if (retiring) return res.writeHead(401).end();
            return send({ runtimeId: device, workspaceId, sessionEpoch: "1", quota: 1 });
        }
        assert.ok(req.url.endsWith("/claims"));
        return res.writeHead(204).end();
    }
    assert.equal(req.headers.authorization, "Bearer " + employee);
    if (req.url.split("?")[0] === "/api/v1/me")
        return send({
            accountId,
            email: "enroll@example.test",
            workspaces: [{ workspaceId, role: "ADMIN", name: "enrollment", permissions: ["manage_environment"] }],
        });
    if (req.url === prefix) {
        assert.equal(req.method, "POST");
        assert.deepEqual(body, {
            name: "smoke",
            engineId: "node24-playwright1.65.0-chromium1254-linux-x64",
            sharedWithWorkspace: false,
            quota: 1,
        });
        creates++;
        return send({ runtimeId: device, enrollmentToken: grant });
    }
    if (req.url === prefix + "/" + device + "/revoke") {
        assert.deepEqual(body, {});
        revoke++;
        return send({});
    }
    res.writeHead(404).end();
});
try {
    await writeFile(file, employee, { mode: 0o600 });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const env = {
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VERIQ_"))),
        HOME: home,
        XDG_DATA_HOME: join(home, "data"),
        XDG_CACHE_HOME: join(home, "cache"),
        XDG_CONFIG_HOME: join(home, "config"),
        VERIQ_PROFILE: profile,
        VERIQ_WORKSPACE: workspaceId,
        VERIQ_ORIGIN: "http://127.0.0.1:" + server.address().port,
        VERIQ_DEVICE_PROBE: "1",
        VERIQ_LOG_PROBE: "1",
        VERIQ_ALLOW_PRIVATE_DEVICE_FILE: "1",
        VERIQ_AGENT: resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug/veriq-agent"),
        VERIQ_EMPLOYEE_TOKEN_FILE: file,
    };
    const run = async (expected) => {
        const { stdout, stderr } = await exec(
            process.argv[2],
            ["--ignored", "--exact", "log_probe::native_console", "--nocapture"],
            { env, timeout: 45000 },
        );
        for (const s of [employee, grant, token]) assert.ok(!stdout.includes(s) && !stderr.includes(s));
        const line = stdout.split("\n").find((t) => t.startsWith("RENDERER "));
        assert.ok(line);
        assert.deepEqual(JSON.parse(line.slice(9)), expected);
    };
    await run(["empty", "scope", "code", "consumed", "challenge", "approve", "replay", "bound"]);
    assert.deepEqual([creates, exchanges, revoke, presence], [1, 1, 0, 0]);
    const record = await readFile(join(profile, "device-binding.json"), "utf8");
    assert.deepEqual(JSON.parse(record).scope, { user: accountId, device, workspace: workspaceId });
    assert.ok(!record.includes(token) && !record.includes(grant));
    const dir = join(
        profile,
        (await readdir(profile)).find((f) => f.startsWith("d-")),
    );
    const credential = join(dir, "device.token");
    assert.equal((await stat(credential)).mode & 0o777, 0o600);
    assert.equal(await readFile(credential, "utf8"), token);
    await run(["reloaded", "started", "online", "retired"]);
    assert.deepEqual([creates, exchanges, revoke], [1, 1, 1]);
    assert.ok(presence >= 1);
    assert.ok((await readdir(dir)).includes("retired.json"));
    assert.ok((await readdir(join(dir, "database"))).some((name) => name.startsWith("maintenance-")));
    await assert.rejects(stat(credential), { code: "ENOENT" });
    console.log("PASS host-only enrollment, single-use challenge, restart, scoped credentials, snapshot and unbind");
} finally {
    // A failed renderer assertion can leave its independent Agent online.
    // Let the fixture reject its next heartbeat before removing the profile.
    if (exchanges && !revoke) {
        retiring = true;
        await new Promise((resolve) => setTimeout(resolve, 7000));
    }
    server.closeAllConnections();
    server.close();
    await rm(home, { recursive: true, force: true, maxRetries: 4 });
}
