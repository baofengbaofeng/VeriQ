// Run only on disposable build machines with the pinned Playwright browser.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const binary = (name) =>
    resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug", name + (process.platform === "win32" ? ".exe" : ""));
// Only the temporary profile and the operator's public key cross into the child process.
async function signedPackage(dir, env, engineId, script) {
    const { VERIQ_DEVICE: device, VERIQ_WORKSPACE: workspace, VERIQ_SERVER: origin, VERIQ_USER: owner } = env;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    await writeFile(env.VERIQ_OFFLINE_PUBLIC_KEY, publicKey.export({ format: "der", type: "spki" }).subarray(-32));
    const payload = JSON.stringify({
        v: 1,
        packageId: randomUUID(),
        runtimeId: device,
        workspaceId: workspace,
        user: owner,
        publicationId: randomUUID(),
        engineId,
        server: origin,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 180000).toISOString(),
        data: {},
        script,
        sha256: createHash("sha256").update(script).digest("hex"),
        timeoutMs: 60000,
        title: "native",
    });
    const file = join(dir, "signed.json");
    await writeFile(
        file,
        JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString("hex") }),
    );
    return { file, payload };
}

test("offline one-shot rejects a missing shell before admission and ignores the online mode", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "vq-offline-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
    const root = join(dir, "profile");
    const engineId = `node24-playwright1.65.0-chromium1254-${process.platform}-${process.arch}`;
    const env = {
        VERIQ_PROFILE: root,
        VERIQ_SERVER: "http://127.0.0.1:1",
        VERIQ_DEVICE: randomUUID(),
        VERIQ_WORKSPACE: randomUUID(),
        VERIQ_USER: "local",
        VERIQ_OFFLINE_PUBLIC_KEY: join(dir, "key"),
        VERIQ_HEADLESS: "0",
    };
    for (const key of [
        "PATH",
        "HOME",
        "SystemRoot",
        "WINDIR",
        "USERPROFILE",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "TMPDIR",
        "VERIQ_TRUSTED_TESTS",
        "VERIQ_WORKER",
        "VERIQ_SUPERVISOR",
        "PLAYWRIGHT_BROWSERS_PATH",
    ]) {
        if (process.env[key]) env[key] = process.env[key];
    }
    const script = `
        export default async function({page, expect}) {
            expect(process.env.VERIQ_HEADLESS).toBe("1");
            expect(await page.evaluate(() => navigator.userAgent)).toContain("HeadlessChrome/");
            await page.setContent("<p>offline</p>");
            await expect(page.locator("p")).toHaveText("offline");
        }
    `;
    const { file } = await signedPackage(dir, env, engineId, script);
    const run = (patch) =>
        exec(binary("veriq-agent"), [], {
            env: { ...env, ...patch, VERIQ_OFFLINE_PACKAGE: file },
            timeout: 90000,
        });
    const attempts = join(root, "execution", "attempts");
    await assert.rejects(run({ PLAYWRIGHT_BROWSERS_PATH: join(dir, "missing") }), (e) => e.code > 0 && !e.killed);
    assert.deepEqual(
        await readdir(attempts),
        [],
        "no worker or activation is allowed when the headless shell is missing",
    );
    await run({});
    const [id, ...others] = await readdir(attempts);
    assert.deepEqual(others, []);
    const report = JSON.parse(await readFile(join(attempts, id, "report.json"), "utf8"));
    assert.equal(report.outcome, "PASSED");
    assert.ok(report.proof.drained && report.proof.gate_closed);
    await assert.rejects(run({ VERIQ_HEADLESS: "1" }), (e) => e.code > 0 && !e.killed);
    assert.deepEqual(await readdir(attempts), [id], "a restarted run must not replay a signed package");
});

test("signed local browser execution and account-scoped CLI round trip", { timeout: 150000 }, async (t) => {
    const dir = await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "vq-"));
    const root = join(dir, "p");
    const engineId = `node24-playwright1.65.0-chromium1254-${process.platform}-${process.arch}`;
    const device = randomUUID(),
        workspace = randomUUID(),
        token = randomUUID();
    const host = process.env.VERIQ_REPORT_HOST_TEST;
    const employee = randomUUID();
    const owner = host ? randomUUID() : "local";
    const sample = Buffer.from("private-cloud-content");
    const image = host
        ? await readFile(new URL("../../../apps/desktop/src-tauri/icons/icon.png", import.meta.url))
        : null;
    const imageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let reads = 0;
    let registrations = 0;
    let revoked = false;
    const reportReceipt = randomUUID();
    const cursors = new Map();
    const server = createServer(async (req, res) => {
        if (host && req.url === `/api/v1/workspaces/${workspace}/devices/${device}`) {
            assert.equal(req.headers.authorization, "Bearer " + employee);
            return res
                .writeHead(200, { "content-type": "application/json" })
                .end(JSON.stringify({ runtimeId: device, name: "local", online: true, engineId }));
        }
        if (host && req.url === "/api/v1/logout") {
            assert.equal(req.headers.authorization, "Bearer " + employee);
            return res.writeHead(200, { "content-type": "application/json" }).end("{}");
        }
        if (host && req.url.startsWith(`/api/v1/workspaces/${workspace}/runs/`)) {
            assert.equal(req.headers.authorization, "Bearer " + employee);
            const query = new URL(req.url, origin);
            assert.equal(
                query.pathname,
                `/api/v1/workspaces/${workspace}/runs/${JSON.parse(payload).packageId}/report/artifacts`,
            );
            const screenshot = query.searchParams.get("q") === imageId;
            const source = screenshot ? image : sample;
            const entry = {
                id: query.searchParams.get("q"),
                attemptId: id,
                kind: screenshot ? "SCREENSHOT" : "BINARY",
                state: "AVAILABLE",
                sizeBytes: source.length,
                sha256: createHash("sha256").update(source).digest("hex"),
            };
            return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: [entry] }));
        }
        if (host && req.url.includes("/artifacts/") && req.headers.authorization === "Bearer " + employee) {
            assert.ok(req.url.startsWith(`/api/v1/workspaces/${workspace}/attempts/${id}/artifacts/`));
            if (req.url.endsWith("/" + imageId)) return res.writeHead(200).end(image);
            reads += 1;
            if (reads === 3) revoked = true;
            return res.writeHead(200).end(reads === 2 ? Buffer.alloc(sample.length) : sample);
        }
        if (host && req.url === "/api/v1/me") {
            assert.equal(req.headers.authorization, "Bearer " + employee);
            return res.writeHead(200, { "content-type": "application/json" }).end(
                JSON.stringify({
                    accountId: owner,
                    email: "local@example.test",
                    workspaces: [
                        {
                            workspaceId: workspace,
                            name: "local",
                            role: revoked ? "ADMIN" : "VIEWER",
                            permissions: revoked ? ["manage_environment"] : ["download", "manage_environment"],
                        },
                    ],
                }),
            );
        }
        if (host && req.headers.authorization === "Bearer " + employee) return res.writeHead(404).end();

        assert.equal(req.headers.authorization, "Bearer " + token);
        const chunks = [];
        for await (const c of req) chunks.push(c);
        if (req.url.startsWith(`/api/v1/uploads/offline/${reportReceipt}/`)) {
            const cursor = cursors.get(req.url.split("/").at(-1));
            assert.ok(cursor);
            assert.equal(req.headers["x-lease-token"], undefined);
            if (req.method === "PUT") {
                const bytes = Buffer.concat(chunks);
                assert.equal(Number(req.headers["x-upload-offset"]), cursor.offset);
                assert.equal(req.headers["x-chunk-sha256"], createHash("sha256").update(bytes).digest("hex"));
                cursor.chunks.push(req.headers["x-chunk-sha256"]);
                cursor.offset += bytes.length;
            } else if (req.method === "POST") {
                assert.equal(cursor.offset, cursor.size);
                cursor.complete = true;
            }
            return res.end(JSON.stringify(cursor));
        }
        const body = JSON.parse(Buffer.concat(chunks));
        if (req.url.endsWith("/presence")) {
            registrations++;
            return res.end(
                JSON.stringify({ runtimeId: device, workspaceId: workspace, sessionEpoch: "1", engineId, quota: 1 }),
            );
        }
        if (req.url.endsWith("/offline")) {
            for (const { sha256, size } of body.manifest.artifacts) {
                if (!cursors.has(sha256))
                    cursors.set(sha256, { size, offset: 0, complete: false, chunks: [], chunkSize: 1024 * 1024 });
            }
            return res.end(JSON.stringify({ receipt: reportReceipt, transfer: "CHUNKED" }));
        }
        assert.ok(req.url.endsWith("/claims"));
        assert.equal(body.capabilities.engineId, engineId);
        return res.writeHead(204).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const env = {
        ...process.env,
        VERIQ_PROFILE: root,
        VERIQ_SERVER: origin,
        VERIQ_TOKEN_FILE: join(root, "token"),
        VERIQ_DEVICE: device,
        VERIQ_WORKSPACE: workspace,
        VERIQ_USER: owner,
        VERIQ_OFFLINE_PUBLIC_KEY: join(dir, "key"),
    };
    delete env.VERIQ_OFFLINE_PACKAGE;
    delete env.VERIQ_CREDENTIAL_TARGET;
    let child;
    t.after(async () => {
        if (child && child.exitCode === null && !child.signalCode) {
            const exit = once(child, "exit");
            child.kill("SIGKILL");
            await exit;
        }
        server.closeAllConnections();
        server.close();
        await rm(dir, { recursive: true, force: true, maxRetries: 4 });
    });
    const script =
        "export default async function({page,expect}) { await page.setContent('<p>local</p>'); " +
        "await expect(page.locator('p')).toHaveText('local'); }";
    const { file, payload } = await signedPackage(dir, env, engineId, script);
    const agent = binary("veriq-agent");
    await exec(agent, [], { env: { ...env, VERIQ_OFFLINE_PACKAGE: file }, timeout: 90000 });
    const attempts = join(root, "execution", "attempts");
    const [id] = await readdir(attempts);
    const result = JSON.parse(await readFile(join(attempts, id, "report.json"), "utf8"));
    assert.equal(result.outcome, "PASSED");
    assert.equal(
        result.proof.scope,
        { linux: "linux_subreaper", win32: "windows_job", darwin: "macos_controlled" }[process.platform],
    );
    assert.equal(result.proof.drained, true);
    await writeFile(env.VERIQ_TOKEN_FILE, token, { mode: 0o600 });
    if (process.platform === "win32") {
        // Elevated runners may otherwise make Administrators the owner.
        const identity = (await exec("whoami.exe")).stdout.trim();
        await exec("icacls.exe", [env.VERIQ_TOKEN_FILE, "/setowner", identity]);
    }
    await assert.rejects(
        exec(agent, [], {
            env: { ...env, VERIQ_START_PAUSED: "1", VERIQ_DEVICE: randomUUID() },
            timeout: 10000,
        }),
        (e) => e.code > 0 && !e.killed,
    );
    assert.equal(registrations, 0, "a mismatched restart cannot acquire a remote lease");
    child = spawn(agent, [], { env, stdio: ["ignore", "ignore", "inherit"] });
    const invoke = async (op, vars = env) =>
        JSON.parse((await exec(binary("veriq"), ["local", op], { env: vars, timeout: 10000 })).stdout);
    let status;
    for (let i = 0; i < 50; i++) {
        assert.equal(child.exitCode, null);
        try {
            status = await invoke("status");
            if (status.online) break;
        } catch {}
        await sleep(200);
    }
    assert.equal(status?.device, device);
    assert.equal(status.online, true);
    const support = join(dir, "support.json");
    const diagnostics = (vars) =>
        exec(binary("veriq"), ["local", "diagnostics", support], { env: vars, timeout: 10000 });
    await assert.rejects(diagnostics({ ...env, VERIQ_WORKSPACE: randomUUID() }));
    const summary = JSON.parse((await diagnostics(env)).stdout);
    const bytes = await readFile(support);
    assert.deepEqual(summary, { schema: 1, bytes: bytes.length });
    const snapshot = JSON.parse(bytes);
    assert.equal(snapshot.online, true);
    assert.equal(snapshot.inventory.nodeCompatible, true);
    for (const secret of [workspace, device, token, origin, dir, id]) assert.equal(bytes.includes(secret), false);
    await assert.rejects(diagnostics(env));
    assert.deepEqual(await readFile(support), bytes);
    const synced = () => cursors.size > 0 && [...cursors.values()].every((c) => c.complete);
    for (let i = 0; i < 100 && !synced(); i++) await sleep(150);
    assert.ok(synced());
    await assert.rejects(invoke("pause", { ...env, VERIQ_WORKSPACE: randomUUID() }));
    assert.equal((await invoke("pause")).paused, true);
    assert.equal((await invoke("resume")).paused, false);
    if (host) {
        const file = join(dir, "employee");
        await writeFile(file, employee, { mode: 0o600 });
        const { stdout, stderr } = await exec(
            host,
            ["--ignored", "--exact", "log_probe::native_console", "--nocapture"],
            {
                timeout: 45000,
                env: {
                    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VERIQ_"))),
                    HOME: dir,
                    XDG_DATA_HOME: join(dir, "data"),
                    XDG_CACHE_HOME: join(dir, "cache"),
                    XDG_CONFIG_HOME: join(dir, "config"),
                    VERIQ_ORIGIN: origin,
                    VERIQ_SERVER: origin,
                    VERIQ_TOKEN_FILE: env.VERIQ_TOKEN_FILE,
                    VERIQ_AGENT: agent,
                    VERIQ_LOG_PROBE: "1",
                    VERIQ_REPORT_HOST_TEST: "1",
                    VERIQ_EMPLOYEE_TOKEN_FILE: file,
                    VERIQ_DEVICE: device,
                    VERIQ_WORKSPACE: workspace,
                    VERIQ_USER: owner,
                    VERIQ_PROFILE: root,
                },
            },
        );
        for (const secret of [employee, token, script]) assert.ok(!stdout.includes(secret) && !stderr.includes(secret));
        const line = stdout.split("\n").find((v) => v.startsWith("RENDERER "));
        assert.ok(line);
        assert.deepEqual(JSON.parse(line.slice(9)), [
            "doctor",
            "inventory",
            "device",
            "history",
            "offline gate",
            "published version",
            "timeline",
            "artifacts",
            "viewer cannot stop",
            "viewer cannot start",
            "viewer cannot prune",
            "preview mismatch",
            "isolated preview",
            "isolated trace",
            "local save",
            "cloud save",
            "tampered",
            "revoked",
            "no permission",
            "denied",
            "denied",
            "denied",
            "prune budget",
            "prune scope",
            "offline cache protected",
            "stopped",
            "restarted paused then resumed",
            "resume without respawn",
            "recovery without restart",
            "issuer locked",
            "second stop",
            "issuer confirmed",
            "issuer replay",
            "issuer revoked",
            "issuer rollback",
            "preview closed",
        ]);
        const pin = JSON.parse(await readFile(join(root, "offline-issuer.json"), "utf8"));
        assert.deepEqual(pin, {
            issuer: "qa",
            revision: 2,
            key: null,
            server: origin,
            user: owner,
            device,
            workspace,
            fingerprint: "21fe31dfa154a261626bf854046fd2271b7bed4b6abe45aa58877ef47f9721b9",
            revoked: ["21fe31dfa154a261626bf854046fd2271b7bed4b6abe45aa58877ef47f9721b9"],
        });
        assert.equal(child.exitCode, 0);
        const saved = (await readdir(root)).filter((f) => f.startsWith("veriq-evidence-"));
        assert.equal(saved.length, 2);
        assert.equal(reads, 3);
        assert.deepEqual(
            await readFile(
                join(
                    root,
                    saved.find((f) => f.endsWith(".bin")),
                ),
            ),
            sample,
        );
        assert.deepEqual(
            await readFile(
                join(
                    root,
                    saved.find((f) => f.endsWith(".zip")),
                ),
            ),
            await readFile(join(attempts, id, "evidence", "trace.zip")),
        );
        assert.ok(!stdout.includes(sample.toString()) && !stderr.includes(sample.toString()));
        console.log(
            "PASS isolated screenshot and Playwright trace actions with dark theme and logout cleanup, " +
                "confirmed stop, scope-checked restart and profile unlock, local and cloud evidence save, " +
                "tampering and revocation, health inventory, bound device, offline Chromium, " +
                "real Agent status and report socket, Tauri WebView and negative scope reads",
        );
    }
});

test(
    "CLI correlates local receipts and never replays an uncertain change",
    { skip: process.platform === "win32" },
    async (t) => {
        const { createServer: listen } = await import("node:net");
        const root = await mkdtemp(join(tmpdir(), "vq-reply-"));
        const workspace = randomUUID(),
            device = randomUUID();
        const env = { VERIQ_WORKSPACE: workspace, VERIQ_DEVICE: device, VERIQ_PROFILE: root };
        await writeFile(join(root, "nonce"), randomUUID(), { mode: 0o600 });
        let response,
            changes = 0;
        const server = listen((socket) => {
            socket.once("data", (bytes) => {
                const input = JSON.parse(bytes.toString());
                if (input.op === "pause") changes++;
                const receipt = response(input);
                if (receipt !== undefined) socket.end(receipt);
            });
        });
        t.after(async () => {
            server.close();
            await rm(root, { recursive: true, force: true });
        });
        server.listen(join(root, "agent.sock"));
        await once(server, "listening");
        const invoke = () => exec(binary("veriq"), ["local", "pause"], { env, timeout: 10000 });
        const success = { user: "local", workspace, device, settings: {}, slots: [] };
        for (const [value, expected] of [
            [{ ok: false, error: "BUSY" }, "AGENT_BUSY"],
            [{ ok: false, error: "REJECTED" }, "AGENT_REJECTED"],
            [{ ok: false, error: "RESULT_UNKNOWN" }, "AGENT_RESULT_UNKNOWN"],
            [{ ok: true, data: success, v: 2 }, "AGENT_INVALID"],
            [{ ok: true, data: success, id: "other" }, "AGENT_INVALID"],
            [{ ok: true, data: { ...success, workspace: "other" } }, "AGENT_SCOPE_DENIED"],
            [undefined, "AGENT_RESULT_UNKNOWN"],
            [null, "AGENT_RESULT_UNKNOWN"],
            ["partial", "AGENT_INVALID"],
        ]) {
            const before = changes;
            response = ({ id }) => {
                if (value === undefined) return undefined;
                if (value === null) return "";
                if (value === "partial") return JSON.stringify({ id, v: 1, ok: true, data: success });
                return JSON.stringify({ id, v: 1, ...value }) + "\n";
            };
            await assert.rejects(invoke(), (error) => error.stderr.includes(expected));
            assert.equal(changes, before + 1);
        }
        response = ({ id }) => JSON.stringify({ id, v: 1, ok: true, data: success }) + "\n";
        assert.deepEqual(JSON.parse((await invoke()).stdout), success);
    },
);

test(
    "CLI rejects unsafe employee credentials before HTTP and preserves replacements after logout",
    { skip: process.platform === "win32" },
    async (t) => {
        const { chmod, symlink, rename } = await import("node:fs/promises");
        const root = await mkdtemp(join(tmpdir(), "vq-private-"));
        const employee = join(root, "employee"),
            device = join(root, "device");
        const token = "a".repeat(64);
        let count = 0;
        const server = createServer(async (req, res) => {
            count++;
            if (req.url === "/api/v1/runtime/logout") {
                await rename(device, join(root, "old"));
                await writeFile(device, token, { mode: 0o600 });
                res.end(
                    JSON.stringify({
                        runtimeId: randomUUID(),
                        workspaceId: randomUUID(),
                        status: "REVOKED",
                        trustStatus: "MANAGED",
                    }),
                );
            } else res.end(JSON.stringify({ valid: req.headers.authorization === "Bearer " + token }));
        });
        t.after(async () => {
            server.close();
            await rm(root, { recursive: true, force: true });
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const run = (op, file = "employee") =>
            exec(binary("veriq"), [op], {
                cwd: root,
                env: {
                    VERIQ_SERVER: `http://127.0.0.1:${server.address().port}`,
                    VERIQ_EMPLOYEE_TOKEN_FILE: file,
                    VERIQ_TOKEN_FILE: device,
                },
            });
        await writeFile(employee, token, { mode: 0o600 });
        await chmod(employee, 0o644);
        const denied = (error) => !error.stderr.includes(token) && error.stderr.includes("private credential");
        await assert.rejects(run("me"), denied);
        await chmod(employee, 0o600);
        await symlink(employee, join(root, "link"));
        await assert.rejects(run("me", "link"), denied);
        await writeFile(employee, "x".repeat(8193));
        await assert.rejects(run("me"), denied);
        assert.equal(count, 0);
        await writeFile(employee, token + "\n");
        assert.equal(JSON.parse((await run("me")).stdout).valid, true);
        await writeFile(device, token, { mode: 0o600 });
        await assert.rejects(
            run("logout"),
            (error) => error.stderr.includes("revoked remotely") && !error.stderr.includes(token),
        );
        assert.equal(await readFile(device, "utf8"), token);
        assert.equal(count, 2);
    },
);
