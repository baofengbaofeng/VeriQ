import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, realpath } from "node:fs/promises";
import { localRetentionDefaults } from "../src/shared/retention-policy.ts";
import { DesktopAgent } from "../../../runtime/src/agent/desktop-service.ts";

const uuid = "11111111-1111-4111-8111-111111111111";
const startOnline = { operation: "onlineStart" };
const unavailableExecution = process.platform === "darwin" ? /DARWIN_NATIVE_DISTRIBUTION_REQUIRED/ : /ENOENT/;

/**
 * The startup stage reuses the real DesktopAgent and private file state, and only delays the earliest local
 * release/self-check gate until the test explicitly releases it. When Darwin lacks installation capability or
 * other platforms lack the engine, the real gate still fails, and the test uses this to check concurrent
 * reservation during waiting.
 */
async function pendingStart() {
    const root = await realpath(await mkdtemp("/tmp/veriq-startup-"));
    const agent = new DesktopAgent(root, {
        origin: "http://127.0.0.1:8888",
        engineDirectory: "/missing/engine",
        browserExecutable: "/missing/browser",
    });
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const started = new Promise<void>((resolve) => {
        entered = resolve;
    });
    const boundary = process.platform === "darwin" ? "darwinExecution" : "diagnose";
    const original = Reflect.get(agent, boundary);
    assert.equal(typeof original, "function");
    let delayed = false;
    Reflect.set(agent, boundary, async (...args: unknown[]) => {
        if (!delayed) {
            delayed = true;
            entered();
            await gate;
        }
        return original.apply(agent, args);
    });
    const first = agent.dispatch(startOnline).then(
        (value) => ({ value }),
        (error) => ({ error }),
    );
    try {
        await Promise.race([
            started,
            first.then((result) => {
                throw new Error("Online startup ended before reaching the diagnostic gate", { cause: result });
            }),
        ]);
    } catch (error) {
        release();
        await rm(root, { recursive: true, force: true });
        throw error;
    }
    return {
        root,
        agent,
        first,
        release,
        dispose: async () => {
            release();
            await first;
            await rm(root, { recursive: true, force: true });
        },
    };
}

/**
 * Two startup requests, workspace and online-mode switches cannot simultaneously hold an incomplete startup
 * transaction, while status reads should continue to return; after the first real online self-check fails, the
 * reservation must be released and later requests must not stay BUSY forever.
 */
test("pending startup rejects competing mutations and releases after failure", async () => {
    const fixture = await pendingStart();
    try {
        for (const command of [
            startOnline,
            { operation: "select", workspaceId: uuid },
            { operation: "prepareMaintenance" },
            { operation: "pruneCache", workspaceId: uuid, ...localRetentionDefaults },
        ])
            await assert.rejects(fixture.agent.dispatch(command), /AGENT_BUSY/);
        const status = (await fixture.agent.dispatch({ operation: "status" })) as {
            preparing?: { id: string; operation: string };
        };
        assert.equal(status.preparing?.operation, "onlineStart");
        fixture.release();
        assert.match(String(((await fixture.first) as { error: Error }).error), unavailableExecution);
        await assert.rejects(fixture.agent.dispatch(startOnline), unavailableExecution);
    } finally {
        await fixture.dispose();
    }
});

/**
 * Cancellation references the independent identifier of that startup in the status, and a stale identifier must
 * be rejected without harming the current startup; a successful cancellation only means that startup has settled,
 * and it cannot fake a Run or process-stop receipt, after which the user may start a new operation.
 */
test("startup cancellation targets its operation and waits for release", async () => {
    const fixture = await pendingStart();
    try {
        const status = (await fixture.agent.dispatch({ operation: "status" })) as {
            preparing: { id: string };
        };
        await assert.rejects(fixture.agent.dispatch({ operation: "cancel", startupId: uuid }), /STARTUP_NOT_FOUND/);
        let finished = false;
        const cancelled = fixture.agent
            .dispatch({ operation: "cancel", startupId: status.preparing.id })
            .then((value) => {
                finished = true;
                return value;
            });
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(finished, false);
        await assert.rejects(fixture.agent.dispatch(startOnline), /AGENT_BUSY/);
        fixture.release();
        await cancelled;
        assert.match(String(((await fixture.first) as { error: Error }).error), /AGENT_START_CANCELLED/);
        await assert.rejects(fixture.agent.dispatch(startOnline), unavailableExecution);
        const { LocalStore } = await import("../../../runtime/src/offline/store.ts");
        const { DatabaseSync } = await import("node:sqlite");
        const current = "22222222-2222-4222-8222-222222222222";
        const store = await LocalStore.open(fixture.root + "/offline");
        store.reserve(uuid, current, "33333333-3333-4333-8333-333333333333");
        store.close();
        const db = new DatabaseSync(fixture.root + "/offline/veriq.sqlite");
        db.prepare("INSERT INTO veriq_local_runs(run_id,workspace_id,run_created_at,state) VALUES(?,?,?,?)").run(
            uuid,
            uuid,
            new Date().toISOString(),
            "FINISHED",
        );
        db.close();
        const controller = new AbortController();
        Reflect.set(fixture.agent, "selectedWorkspace", uuid);
        Reflect.set(fixture.agent, "runController", controller);
        await assert.rejects(fixture.agent.dispatch({ operation: "cancel", runId: uuid }), /RUN_NOT_ACTIVE/);
        assert.equal(controller.signal.aborted, false);
        await fixture.agent.dispatch({ operation: "cancel", runId: current });
        assert.equal(controller.signal.aborted, true);
    } finally {
        await fixture.dispose();
    }
});

/**
 * Stopping the background first revokes the already reserved startup and waits for it to exit, and a new startup
 * must not be accepted during the wait; old IPC received after the instance closes should also fail, covering the
 * small window between the broker sending the stop receipt and actually closing the socket.
 */
test("stop drains the reserved startup and prevents later work", async () => {
    const fixture = await pendingStart();
    try {
        const stopped = fixture.agent.dispatch({ operation: "stop" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        await assert.rejects(fixture.agent.dispatch(startOnline), /AGENT_BUSY|AGENT_STOPPED/);
        fixture.release();
        assert.deepEqual(await stopped, { stopped: true });
        assert.match(String(((await fixture.first) as { error: Error }).error), /AGENT_START_CANCELLED/);
        await assert.rejects(fixture.agent.dispatch(startOnline), /AGENT_STOPPED/);
    } finally {
        await fixture.dispose();
    }
});

/**
 * Manual upgrade preparation returns only after the real temporary profile obtains the cooperative lock and an
 * idle SQLite transaction; once preparation completes it immediately seals later execution and waits for an
 * explicit stop to release; the test does not run the installer or fabricate a process-drain record, and an empty
 * history only proves this newly created test profile has no old executions.
 */
test("maintenance holds idle ownership until explicit stop and prevents a new run", async () => {
    const root = await realpath(await mkdtemp("/tmp/veriq-maintenance-"));
    const agent = new DesktopAgent(root, {
        origin: "http://127.0.0.1:8888",
        engineDirectory: "/missing/engine",
        browserExecutable: "/missing/browser",
    });
    try {
        const receipt = (await agent.dispatch({ operation: "prepareMaintenance" })) as {
            ready: boolean;
        };
        assert.equal(receipt.ready, true);
        await assert.rejects(agent.dispatch(startOnline), /AGENT_STOPPED/);
        assert.deepEqual(await agent.dispatch({ operation: "stop" }), { stopped: true });
    } finally {
        await agent.dispatch({ operation: "stop" });
        await rm(root, { recursive: true, force: true });
    }
});
