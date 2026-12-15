import type { AgentRequest, Scope, Slot, Snapshot } from "../../shared/concurrency";

export function visibility(data: Snapshot | undefined, now: number) {
    if (!data) return "empty";
    if (!data.online) return "offline";
    const age = now - Date.parse(data.updatedAt);
    return Number.isFinite(age) && age >= -5000 && age < 10000 ? "live" : "stale";
}

export function cancelTarget(expected: Slot, current: Slot | undefined): AgentRequest | undefined {
    const { slot, attempt, generation, state } = expected;
    if (!attempt || !generation || (state !== "running" && state !== "preparing")) return;
    if (
        slot !== current?.slot ||
        attempt !== current.attempt ||
        generation !== current.generation ||
        state !== current.state
    )
        return;
    return { op: "cancel", slot, attempt, generation, state };
}

export async function exchange(scope: Scope, command: AgentRequest) {
    const data = await window.veriq.concurrency?.(scope, command);
    if (!data || data.user !== scope.user || data.workspace !== scope.workspace || data.device !== scope.device)
        throw new Error("AGENT_SCOPE_DENIED");
    return data;
}
