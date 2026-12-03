import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, realpath } from "node:fs/promises";
import { localRetentionDefaults } from "../src/shared/retention-policy.ts";
import { DesktopAgent } from "../../runtime/src/agent/desktop-service.ts";

const uuid = "11111111-1111-4111-8111-111111111111";
const startOnline = { operation: "onlineStart" };
const unavailableExecution = process.platform === "darwin" ? /DARWIN_NATIVE_DISTRIBUTION_REQUIRED/ : /ENOENT/;

/**
 * 启动阶段复用真实 DesktopAgent 与私有文件状态，只延迟本机最早的发行/自检门禁到测试明确释放。
 * Darwin 缺少安装能力、其它平台缺少引擎时仍由真实门禁失败，测试借此检查等待期间的并发预留。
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
 * 两个启动请求以及工作区、在线模式切换不能同时占有尚未完成的启动事务，读取状态却应继续返回；第一个真实在线自检失败之后
 * ，预留必须释放，后续请求不得永远停留在 BUSY。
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
 * 取消引用状态中那一次启动的独立标识，陈旧标识必须拒绝而不能伤及当前启动；取消成功仅说明该启动已收敛，不能伪造 Run 或
 * 进程停止回执，之后允许用户重新发起新的操作。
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
        const { LocalStore } = await import("../../runtime/src/offline/store.ts");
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
 * 停止后台先撤销已经预留的启动并等待它退出，不允许在等待间隙接受新启动；实例关闭后继续收到的旧 IPC 也应失败，以覆盖
 * broker 发完停止回执到实际关闭 socket 之间的小窗口。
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
 * 人工升级准备在真实临时档案取得合作锁与 SQLite 空闲事务之后才返回，准备完成立即封住后续执行并等待显式停止释放；测试不
 * 运行安装器或伪造进程排空记录，空历史只证明这个新建测试档案没有旧执行。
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
