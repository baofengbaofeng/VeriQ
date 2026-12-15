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
test("signed local browser execution and account-scoped CLI round trip", { timeout: 150000 }, async (t) => {
    const dir = await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "vq-"));
    const root = join(dir, "p");
    const engineId = `node24-playwright1.65.0-chromium1254-${process.platform}-${process.arch}`;
    const device = randomUUID(),
        workspace = randomUUID(),
        token = randomUUID();
    const server = createServer(async (req, res) => {
        assert.equal(req.headers.authorization, "Bearer " + token);
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks));
        if (req.url.endsWith("/presence"))
            return res.end(
                JSON.stringify({ runtimeId: device, workspaceId: workspace, sessionEpoch: "1", engineId, quota: 1 }),
            );
        if (req.url.endsWith("/offline")) return res.end(JSON.stringify({ receipt: randomUUID() }));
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
        VERIQ_USER: "local",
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
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    await writeFile(env.VERIQ_OFFLINE_PUBLIC_KEY, publicKey.export({ format: "der", type: "spki" }).subarray(-32));
    const script =
        "export default async function({page,expect}) { await page.setContent('<p>local</p>'); await expect(page.locator('p')).toHaveText('local'); }";
    const payload = JSON.stringify({
        v: 1,
        packageId: randomUUID(),
        runtimeId: device,
        workspaceId: workspace,
        user: "local",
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
    await assert.rejects(invoke("pause", { ...env, VERIQ_WORKSPACE: randomUUID() }));
    assert.equal((await invoke("pause")).paused, true);
    assert.equal((await invoke("resume")).paused, false);
});
