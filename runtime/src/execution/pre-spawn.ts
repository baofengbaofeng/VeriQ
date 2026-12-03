/**
 * Online and offline non-derived states use an explicit allowlist rather than excluding some launching state, and an
 * unknown new state fails closed by default; this function only recognizes state names, and persistent commit,
 * ownership
 * generation, and unsettled native intent must still be verified independently by each call entry.
 */
export function isPreSpawnState(state: string, source: "ONLINE" | "OFFLINE"): boolean {
    /**
     * The two state machines agree only in the initial allocation stage, and offline recovery accepts only a
     * non-derived
     * generation explicitly marked by the transaction; an ordinary RECOVERING, even without an in-memory ChildProcess
     * yet, cannot use the shared function to obtain a non-derived stop conclusion.
     */
    return source === "ONLINE"
        ? ["ALLOCATED", "ACTIVATING", "ACTIVATED"].includes(state)
        : ["ALLOCATED", "RECOVERING_UNSPAWNED"].includes(state);
}
