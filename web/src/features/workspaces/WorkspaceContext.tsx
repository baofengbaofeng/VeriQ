/**
 * VeriQ's Workspace scope publishes the selected ID and cancellation controller as a single snapshot, closing old
 * subscriptions and clearing space queries on switch; authenticated users still isolate all session resources via
 * the Provider's key.
 */

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type ScopeState = {
    selected: string;
    signal?: AbortSignal;
    select: (workspaceId: string) => void;
    subscribe: (dispose: () => void) => () => void;
};
const WorkspaceContext = createContext<ScopeState>({
    selected: "",
    select: () => {},
    subscribe: () => () => {},
});
/**
 * Feature pages read the selected space, cancellation signal, and subscription ownership through this entry; the
 * selection callback always reads the space current at call time, and re-selecting the same space does not close
 * subscriptions, cancel requests, or clear the query cache.
 */
export const useWorkspace = () => useContext(WorkspaceContext);

/**
 * Each authenticated user's Provider independently owns the query client, subscription set, and current controller;
 * ordinary re-renders keep these resources alive, and final unmount reads the latest controller and cleans up all
 * queries and subscriptions.
 */
export function WorkspaceProvider({ children }: { children: ReactNode }) {
    const [client] = useState(
        () =>
            new QueryClient({
                defaultOptions: {
                    queries: { retry: false, staleTime: 0 },
                    mutations: { retry: false },
                },
            }),
    );
    const [subscriptions] = useState(() => new Set<() => void>());
    const [lifetime] = useState(() => ({
        current: { selected: "", controller: new AbortController() },
    }));
    const [scope, setScope] = useState(lifetime.current);
    const dispose = useCallback(() => {
        for (const unsubscribe of subscriptions) unsubscribe();
        subscriptions.clear();
    }, [subscriptions]);
    useEffect(
        () => () => {
            dispose();
            lifetime.current.controller.abort();
            void client.cancelQueries();
            client.clear();
        },
        [client, dispose, lifetime],
    );
    /**
     * The switch event follows the order of closing subscriptions first, then aborting old requests; the current
     * snapshot is updated inside the event to support retained callbacks, and the React commit then publishes the
     * space and signal together without running cleanup side effects in the state updater.
     */
    const select = useCallback(
        (workspaceId: string) => {
            if (workspaceId === lifetime.current.selected) return;
            dispose();
            lifetime.current.controller.abort();
            const next = { selected: workspaceId, controller: new AbortController() };
            lifetime.current = next;
            void client.cancelQueries({ queryKey: ["workspace"] });
            client.removeQueries({ queryKey: ["workspace"] });
            setScope(next);
        },
        [client, dispose, lifetime],
    );
    /**
     * The identity of each subscription's close function is held by its single registration; active cancellation,
     * space switching, and final unmount can call the same close function repeatedly. The first close removes it from
     * the set immediately, preventing later cleanup from releasing subscription resources twice.
     */
    const subscribe = useCallback(
        (unsubscribe: () => void) => {
            let disposed = false;
            const close = () => {
                if (disposed) return;
                disposed = true;
                subscriptions.delete(close);
                unsubscribe();
            };
            subscriptions.add(close);
            return close;
        },
        [subscriptions],
    );
    return (
        <QueryClientProvider client={client}>
            <WorkspaceContext.Provider
                value={{
                    selected: scope.selected,
                    select,
                    signal: scope.controller.signal,
                    subscribe,
                }}
            >
                {children}
            </WorkspaceContext.Provider>
        </QueryClientProvider>
    );
}

/**
 * An embedded domain page holds only the cancellation signal of an already-verified workspace. Its separate query
 * cache and this-signal-bound subscriptions are destroyed with the form, preserving the outer session's data and
 * selection.
 */
export function PinnedFormWorkspace({
    selected,
    signal,
    children,
}: {
    selected: string;
    signal: AbortSignal;
    children: ReactNode;
}) {
    const [client] = useState(
        () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }),
    );
    useEffect(
        () => () => {
            client.clear();
        },
        [client],
    );
    const subscribe = useCallback(
        (dispose: () => void) => {
            let disposed = false;
            function release() {
                if (disposed) return;
                disposed = true;
                signal.removeEventListener("abort", release);
                dispose();
            }
            if (signal.aborted) release();
            else signal.addEventListener("abort", release, { once: true });
            return release;
        },
        [signal],
    );
    return (
        <QueryClientProvider client={client}>
            <WorkspaceContext.Provider value={{ selected, signal, subscribe, select: () => {} }}>
                {children}
            </WorkspaceContext.Provider>
        </QueryClientProvider>
    );
}
