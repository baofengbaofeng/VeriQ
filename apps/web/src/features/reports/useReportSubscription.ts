import { useEffect, type Dispatch, type SetStateAction } from "react";
import { observeReportHeader, type ReportAdapter, type ReportHeader } from "./adapters";

export function useReportSubscription({
    adapter,
    runId,
    signal,
    diagnostic,
    restart,
    setReport,
    setError,
    setGeneration,
}: {
    adapter: ReportAdapter;
    runId: string;
    signal?: AbortSignal;
    diagnostic: boolean;
    restart: number;
    setReport: Dispatch<SetStateAction<ReportHeader | undefined>>;
    setError: Dispatch<SetStateAction<string>>;
    setGeneration: Dispatch<SetStateAction<number>>;
}) {
    useEffect(() => {
        const lifetime = new AbortController();
        const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
        if (active.aborted) return;
        let subscription: AbortController | undefined;
        let refreshing = false;
        const fail = (error: unknown) => {
            if (active.aborted) return;
            setError(error instanceof Error ? error.message : String(error));
            setReport(undefined);
            lifetime.abort();
        };

        // A retry can reopen the same run. Only the observer for this execution ends on FINISHED.
        const apply = (header: ReportHeader, refreshDetails: boolean) => {
            if (active.aborted) return;
            setError("");
            if (!diagnostic) setReport(header);
            if (refreshDetails) setGeneration((g) => g + 1);
            if (header.run.state === "FINISHED") {
                subscription?.abort();
                subscription = undefined;
            } else if (!subscription) {
                subscription = new AbortController();
                void observe(AbortSignal.any([active, subscription.signal]));
            }
        };
        async function observe(live: AbortSignal) {
            const receive = (next: ReportHeader) => {
                if (!live.aborted) apply(next, true);
            };
            try {
                if (diagnostic || adapter.cloudWorkspaceId) {
                    await observeReportHeader(adapter, runId, receive, live);
                } else {
                    await adapter.subscribeHeader(runId, receive, live);
                }
            } catch (error) {
                if (!live.aborted) fail(error);
            }
        }
        const refresh = async (initial: boolean) => {
            if (subscription || refreshing || active.aborted) return;
            refreshing = true;
            try {
                apply(await adapter.header(runId, active), !initial || restart > 0);
            } catch (error) {
                fail(error);
            } finally {
                refreshing = false;
            }
        };
        const refocus = () => {
            if (document.visibilityState === "visible") void refresh(false);
        };
        document.addEventListener("visibilitychange", refocus, { signal: active });
        window.addEventListener("focus", refocus, { signal: active });
        void refresh(true);
        return () => lifetime.abort();
    }, [adapter, runId, signal, diagnostic, restart, setReport, setError, setGeneration]);
}
