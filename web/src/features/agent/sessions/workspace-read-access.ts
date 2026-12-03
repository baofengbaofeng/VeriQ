/**
 * Conversation bodies and the top bar in the same cache and workspace generation share a read permit; on explicit
 * revocation, all in-flight operations holding that permit are ended synchronously.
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
 * Holds one workspace generation's conversation read permit. The body and model bar share this controller but still
 * manage their own mount lifetimes; a local unmount does not revoke another observer.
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
     * Accept only an explicit read denial on the current permit. Record the denial first, then synchronously cancel
     * old requests and remove this employee's conversation cache, ensuring no private stale state remains when
     * notifying.
     */
    deny(expected: AgentWorkspaceRead, error: unknown) {
        if (expected !== this.state || expected.status !== "allowed" || !agentWorkspaceReadDenied(error)) return;
        this.state = { status: "denied", error };
        expected.controller.abort();
        this.cache.removeQueries({ queryKey: this.key });
        for (const listener of this.listeners) listener();
    }

    /**
     * The caller must first verify authorization through an actual session directory read. Restore replaces only the
     * denial snapshot observed by that retry; a late receipt cannot restore a newer denial.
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
 * The outer space signal identifies the current space generation; a standalone mount without a signal is still
 * isolated by owner, workspace, and query client.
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
 * The current mount subscribes to the permit snapshot for the same owner and workspace. A React strict-mode replay
 * only rebuilds the subscription, while the confirmed read denial is still held by the original scope.
 */
export function useAgentWorkspaceReadAccess(workspaceId: string, owner: string, parent?: AbortSignal) {
    const access = agentWorkspaceReadAccess(useQueryClient(), workspaceId, owner, parent);
    return { access, read: useSyncExternalStore(access.subscribe, access.getState) };
}
