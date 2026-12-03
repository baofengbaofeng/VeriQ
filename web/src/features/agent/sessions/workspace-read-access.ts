/**
 * 同一缓存和工作区代次中的对话正文与顶栏共享读取许可。明确撤权时同步结束所有持有该许可的在途操作。
 */
import { useSyncExternalStore } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { agentWorkspaceReadDenied } from "../adapters";

export type AgentWorkspaceRead =
    | { status: "allowed"; controller: AbortController }
    | { status: "denied"; error: unknown };

function grant(): AgentWorkspaceRead {
    return { status: "allowed", controller: new AbortController() };
}

/**
 * 持有一代工作区对话读取许可。正文和模型栏共用该控制器，但仍各自管理挂载寿命，局部卸载不撤销另一观察者。
 */
export class AgentWorkspaceReadAccess {
    private state = grant();
    private readonly listeners = new Set<() => void>();

    constructor(
        private readonly cache: QueryClient,
        private readonly key: readonly string[],
    ) {}

    getState = () => this.state;

    subscribe = (listener: () => void) => {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    };

    /**
     * 只接受当前许可上的明确读取拒绝。先记录拒绝，再同步取消旧请求并移除该员工的对话缓存，确保通知时已无私有旧状态。
     */
    deny(expected: AgentWorkspaceRead, error: unknown) {
        if (expected !== this.state || expected.status !== "allowed" || !agentWorkspaceReadDenied(error)) return;
        this.state = { status: "denied", error };
        expected.controller.abort();
        this.cache.removeQueries({ queryKey: this.key });
        for (const listener of this.listeners) listener();
    }

    /**
     * 调用方须先通过实际的会话目录读取核验授权。恢复只替换该次重试观察到的拒绝快照，晚回执不能恢复更新的拒绝。
     */
    restore(expected: AgentWorkspaceRead) {
        if (expected !== this.state || expected.status !== "denied") return;
        this.state = grant();
        for (const listener of this.listeners) listener();
    }
}

type WorkspaceReads = Map<string, AgentWorkspaceReadAccess>;
const cacheReads = new WeakMap<
    QueryClient,
    { generations: WeakMap<AbortSignal, WorkspaceReads>; standalone: WorkspaceReads }
>();

/**
 * 外部空间信号标识当前空间代次；未提供信号的独立挂载仍由所有者、工作区和查询客户端隔离。
 */
export function agentWorkspaceReadAccess(cache: QueryClient, workspaceId: string, owner: string, parent?: AbortSignal) {
    let scopes = cacheReads.get(cache);
    if (!scopes) {
        scopes = { generations: new WeakMap(), standalone: new Map() };
        cacheReads.set(cache, scopes);
    }
    let reads = scopes.standalone;
    if (parent) {
        reads = scopes.generations.get(parent) ?? new Map();
        scopes.generations.set(parent, reads);
    }
    const identity = JSON.stringify([workspaceId, owner]);
    let access = reads.get(identity);
    if (!access) {
        access = new AgentWorkspaceReadAccess(cache, ["workspace", workspaceId, "agent", owner]);
        reads.set(identity, access);
    }
    return access;
}

/**
 * 当前挂载订阅同一组所有者与工作区的许可快照。React 严格模式重放只重建订阅，已确认的读取拒绝仍由原作用域持有。
 */
export function useAgentWorkspaceReadAccess(workspaceId: string, owner: string, parent?: AbortSignal) {
    const access = agentWorkspaceReadAccess(useQueryClient(), workspaceId, owner, parent);
    return { access, read: useSyncExternalStore(access.subscribe, access.getState) };
}
