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
        // Keep the parent signal available for form attribution. The derived signal also aborts on
        // local unmount without cancelling a sibling view that shares the same parent.
        const signal = parent
            ? inheritAgentFormSignal(AbortSignal.any([parent, controller.signal]), parent)
            : controller.signal;
        // Increment on each committed effect, including a development remount with the same parent.
        // Query owners can then distinguish a fresh controller from its already aborted predecessor.
        setLifetime((previous) => ({ parent, signal, generation: (previous?.generation ?? 0) + 1 }));
        return () => controller.abort();
    }, [parent]);
    // Rendering can observe new props before the replacement effect runs. Suppress the old lifetime
    // during this gap so child queries cannot start under the previous identity.
    if (!lifetime || lifetime.parent !== parent || lifetime.signal.aborted) return undefined;
    return lifetime;
}
