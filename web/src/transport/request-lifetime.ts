/**
 * Real mount effects manage session request ownership; after React Strict Mode replay the same
 * screen uses a new controller while old callbacks keep their own cancellation signal.
 */
import { useEffect, useState } from "react";
import { inheritAgentFormSignal } from "./agent-form-origin";

type Lifetime = { parent?: AbortSignal; signal: AbortSignal; generation: number };

/**
 * Returns the committed lifetime signal; callers do not mount queries until the first effect
 * sets it or the parent changes. The generation can rebuild a query view holding an old signal.
 */
export function useRequestLifetime(parent?: AbortSignal): Lifetime | undefined {
    const [lifetime, setLifetime] = useState<Lifetime>();
    useEffect(() => {
        const controller = new AbortController();
        const signal = parent
            ? inheritAgentFormSignal(AbortSignal.any([parent, controller.signal]), parent)
            : controller.signal;
        setLifetime((previous) => ({ parent, signal, generation: (previous?.generation ?? 0) + 1 }));
        return () => controller.abort();
    }, [parent]);
    if (!lifetime || lifetime.parent !== parent || lifetime.signal.aborted) return undefined;
    return lifetime;
}
