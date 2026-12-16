import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, realpath, symlink } from "node:fs/promises";
import { DesktopAgent } from "../../../runtime/src/agent/desktop-service.ts";

/**
 * The background test creates durable state in a real private temporary directory, and the status interface must
 * reflect the independent Node version and empty history; unknown commands and arbitrary file paths are rejected
 * before touching the execution engine, without relying on simulated browser results.
 */
test("independent Node24 agent reports an idle durable profile", async () => {
    const root = await realpath(await mkdtemp("/tmp/veriq-t19-agent-"));
    try {
        const agent = new DesktopAgent(root, {
            origin: "http://127.0.0.1:8888",
            engineDirectory: "/trusted/engine",
            browserExecutable: "/trusted/browser",
        });
        const status = await agent.dispatch({ operation: "status" });
        assert.equal(typeof status, "object");
        assert.equal((status as { node: string }).node, process.versions.node);
        assert.equal((status as { active: unknown }).active, null);
        assert.equal((status as { historyCount: number }).historyCount, 0);
        assert.equal("history" in (status as object), false);
        assert(!JSON.stringify(status).includes("deviceToken"));
        for (const operation of ["run", "upload", "download"])
            await assert.rejects(agent.dispatch({ operation }), /AGENT_OPERATION_DENIED/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("agent refuses arbitrary path and process operations", async () => {
    const root = await realpath(await mkdtemp("/tmp/veriq-t19-agent-"));
    try {
        const agent = new DesktopAgent(root, {
            origin: "http://127.0.0.1:8888",
            engineDirectory: "/trusted/engine",
            browserExecutable: "/trusted/browser",
        });
        for (const value of [
            { operation: "spawn", command: "sh" },
            { operation: "status", path: "/etc/passwd" },
        ])
            await assert.rejects(agent.dispatch(value), /AGENT_OPERATION_DENIED|IPC_PAYLOAD_INVALID/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * Headed mode cannot be enabled merely because a path exists in the configuration; a real installed headless shell,
 * even after passing version probing, may only be used for headless runs; a missing file must return unavailable
 * and must not leak host paths or exception details to the renderer.
 */
test("browser capability distinguishes the installed headless shell from headed distribution", async () => {
    const { probeBrowser } = await import("../../../runtime/src/browser/capability.ts");
    const { registry } = await import("playwright-core/lib/coreBundle");
    const binary = registry.registry.findExecutable("chromium-headless-shell").executablePath();
    assert.equal((await probeBrowser(binary, false)).available, true);
    assert.equal((await probeBrowser(binary, true)).available, false);
    const { chromium } = await import("@playwright/test");
    assert.equal((await probeBrowser(chromium.executablePath(), true)).available, true);
    assert.equal((await probeBrowser(undefined, true)).available, false);
    const aliases = await realpath(await mkdtemp("/tmp/veriq-browser-alias-"));
    try {
        await symlink(binary, aliases + "/chrome");
        assert.equal((await probeBrowser(aliases + "/chrome", true)).available, false);
        await symlink(chromium.executablePath(), aliases + "/chromium");
        assert.equal((await probeBrowser(aliases + "/chromium", true)).available, true);
    } finally {
        await rm(aliases, { recursive: true, force: true });
    }
});

/**
 * The self-check version context may only come from actual inventory verification, and when the release directory
 * is missing the background must refuse diagnosis instead of fabricating capabilities from a version string in the
 * configuration; this failure occurs before any device registration, so the status still has no device authorization.
 */
test("missing production release cannot produce advertised capabilities", async () => {
    const root = await realpath(await mkdtemp("/tmp/veriq-release-missing-"));
    try {
        const agent = new DesktopAgent(root, {
            origin: "http://127.0.0.1:8888",
            engineDirectory: root + "/missing",
            browserExecutable: "/missing/browser",
        });
        await assert.rejects(
            agent.dispatch({ operation: "doctor" }),
            process.platform === "darwin" ? { message: "DARWIN_NATIVE_DISTRIBUTION_REQUIRED" } : { code: "ENOENT" },
        );
        const status = (await agent.dispatch({ operation: "status" })) as { device?: unknown };
        assert.equal(status.device, undefined);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

/**
 * The background projection test keeps the real claim loop, recovery log, disk probe entry points and status
 * requests, and replaces only the browser self-check, device session and OS idle-block results.
 */
test("online disk pause preserves another error and keeps retained scratch visible after stop", async (t) => {
    const { default: fs, mkdir, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { DeviceSession } = await import("../../../runtime/src/agent/credentials.ts");
    const { AgentClient } = await import("../../../runtime/src/agent/transport.ts");
    const root = await realpath(await mkdtemp("/tmp/vq-desktop-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const origin = "http://127.0.0.1:8888";
    const id = "11111111-1111-4111-8111-111111111111";
    const agent = new DesktopAgent(root, { origin, engineDirectory: "/missing/engine", browserExecutable: "/missing" });
    Reflect.set(agent, "lastError", "AGENT_REQUEST_TIMEOUT");
    Reflect.set(agent, "deviceConfig", async () => ({ server: origin, runnerId: id }));
    const capabilities = { engineVersion: "0.1.0", os: "linux", arch: "x64", browsers: ["chromium"] };
    Reflect.set(agent, "diagnose", async () => ({ ok: true, capabilities }));
    const temporary = process.platform === "darwin" ? join(root, "control") : tmpdir();
    if (process.platform === "darwin") {
        const { createDarwinSource } = await import("../../../runtime/src/execution/darwin-source.ts");
        await mkdir(temporary, { mode: 0o700 });
        const source = await createDarwinSource({ temporaryDirectory: temporary });
        // This case isolates the external installation identity; the actual private log and observer still consume
        // the brand capability issued by the real source probe, so an empty object cannot stand in.
        Reflect.set(agent, "darwinExecution", async () => source);
    }
    t.mock.method(DeviceSession.prototype, "open", async () => {});
    t.mock.method(DeviceSession.prototype, "close", async () => {});
    let sampled!: () => void;
    let claimed!: () => void;
    const firstSample = new Promise<void>((resolve) => {
        sampled = resolve;
    });
    const firstClaim = new Promise<void>((resolve) => {
        claimed = resolve;
    });
    let capacity = 0n;
    let claimCount = 0;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(fs, "statfs", async (path: string) => {
        if (path === temporary) sampled();
        return { type: 0n, bsize: 4096n, blocks: 400000n, bfree: capacity, bavail: capacity, files: 1n, ffree: 1n };
    });
    t.mock.method(AgentClient.prototype, "request", async (path: string) => {
        if (path === "/api/v1/runtime/self") return { capabilities };
        if (path.endsWith("/reconcile")) return {};
        assert.equal(path, "/api/v1/runtime/jobs/claim");
        claimCount++;
        claimed();
    });
    const attempts = join(root, "agent", "attempts");
    await mkdir(attempts, { recursive: true, mode: 0o700 });
    await writeFile(
        join(attempts, `${id}.json`),
        JSON.stringify({ state: "ALLOCATED", claim: { attemptId: id, fencingToken: 1 }, work: join(root, "work") }),
        { mode: 0o600 },
    );
    const status = () =>
        agent.dispatch({ operation: "status" }) as Promise<{
            online: boolean;
            error?: string;
            pausedReason?: string;
            scratchCleanupPending?: boolean;
        }>;
    try {
        await agent.dispatch({ operation: "onlineStart" });
        await Promise.race([firstSample, firstClaim]);
        const paused = await status();
        assert.equal(paused.online, true);
        assert.equal(paused.pausedReason, "RUNTIME_STORAGE_LOW");
        assert.equal(paused.scratchCleanupPending, true);
        assert.equal(paused.error, "AGENT_REQUEST_TIMEOUT");
        assert.equal(claimCount, 0);
        capacity = 131072n;
        t.mock.timers.tick(10000);
        await firstClaim;
        const resumed = await status();
        assert.equal(resumed.pausedReason, undefined);
        assert.equal(resumed.error, "AGENT_REQUEST_TIMEOUT");
        assert.equal(resumed.scratchCleanupPending, true);
        await agent.dispatch({ operation: "onlineStop" });
        const stopped = await status();
        assert.equal(stopped.online, false);
        assert.equal(stopped.scratchCleanupPending, true);
    } finally {
        await agent.dispatch({ operation: "onlineStop" });
    }
});
