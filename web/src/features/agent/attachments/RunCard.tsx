/**
 * The session's Run association only locates the real authorized report. At most the newest non-terminal card in a
 * session uses a live subscription; other cards read their own report snapshots.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../../components/Button";
import { Spinner } from "../../../components/Spinner";
import { ApiError } from "../../../transport/api";
import { tx } from "../../../i18n/locale";
import type { ReportAdapter, ReportHeader } from "../../reports/adapters";
import { agentErrorCode, agentWorkspaceReadDenied, observeAgentRead, type AgentSchemas } from "../adapters";
import { AgentError } from "../feedback";

type Receipt = AgentSchemas["AgentReceipt"];

/**
 * The parent provides only IDs from run items deduplicated by the timeline; the report card must still read from the
 * existing report service and check the workspace and run relationship.
 */
export interface RunReference {
    id: string;
    decision?: Extract<Receipt, { type: "TRIGGER_PLAN" }>["decision"];
}

/**
 * The workspace report entry can be rendered as a link by Web or switch a local page in Electron, and appears only
 * after an authorized real report is obtained.
 */
export type ReportNavigation = (runId: string) => React.ReactNode;

const matching = (workspaceId: string, runId: string, report: ReportHeader) => {
    if (report.run.id !== runId || report.run.workspaceId !== workspaceId) throw new Error("REPORT_CONTEXT_MISMATCH");
    return report;
};

// Web provides a standard HTTP Problem, and the desktop keeps the authorization code; when either source explicitly
// denies, hide the previously cached report and navigation entry.
function accessDenied(error: unknown): boolean {
    const code = agentErrorCode(error);
    return (
        (error instanceof ApiError && [401, 403, 404, 410].includes(error.status)) ||
        agentWorkspaceReadDenied(error) ||
        code === "REPORT_EXPIRED" ||
        code === "RUN_NOT_FOUND"
    );
}

/**
 * Shows dispatch receipts, case progress, and the real gate for an already-read workspace Run. When the subscription
 * becomes invalid, it keeps the most recent authorized snapshot and provides a recovery entry.
 */
export function RunCard({
    workspaceId,
    owner,
    run,
    reports,
    signal,
    onWorkspaceReadDenied,
    focused,
    navigate,
    reportTerminal,
    follow,
    analyze,
    followingBusy,
}: {
    workspaceId: string;
    owner: string;
    run: RunReference;
    reports: Pick<ReportAdapter, "header" | "subscribeHeader">;
    signal: AbortSignal;
    onWorkspaceReadDenied: (error: unknown) => void;
    focused: boolean;
    navigate: ReportNavigation;
    follow?: () => void;
    analyze?: () => void;
    followingBusy: boolean;
    reportTerminal: (id: string, terminal: boolean) => void;
}) {
    const id = run.id;
    const cache = useQueryClient();
    const [streamError, setStreamError] = useState<unknown>();
    const generation = useRef(0);
    const [refreshSignal, setRefreshSignal] = useState(() => new AbortController());
    const key = useMemo(() => ["workspace", workspaceId, "agent", owner, "report", id], [workspaceId, owner, id]);
    const report = useQuery({
        queryKey: key,
        queryFn: async ({ signal: request }) => {
            const version = generation.current;
            const active = AbortSignal.any([signal, request]);
            const value = await observeAgentRead(reports.header(id, active), active, onWorkspaceReadDenied);
            const snapshot = matching(workspaceId, id, value);
            // The generation captured while owning this read request prevents a slow GET from overwriting a newer SSE
            // frame that already arrived; an explicit refresh stops the old stream and re-reads.
            if (version !== generation.current) return cache.getQueryData<ReportHeader>(key) ?? snapshot;
            return snapshot;
        },
        refetchInterval: (snapshot) =>
            !focused && snapshot.state.data && snapshot.state.data.run.state !== "FINISHED" ? 8_000 : false,
        refetchOnWindowFocus: (snapshot) => !focused || !snapshot.state.data,
    });
    const loaded = !!report.data;
    const terminal = report.data?.run.state === "FINISHED";
    const streaming = focused && loaded && !terminal && !report.error && !report.isFetching;
    useEffect(() => {
        if (!streaming) return;
        const lifetime = new AbortController();
        const active = AbortSignal.any([signal, lifetime.signal, refreshSignal.signal]);
        setStreamError(undefined);
        // Start the subscription only after the first authorized snapshot arrives, avoiding a slower initial read
        // overwriting received updates; the terminal body comes from the same report source.
        void reports
            .subscribeHeader(
                id,
                (next) => {
                    if (active.aborted) return;
                    const current = matching(workspaceId, id, next);
                    generation.current += 1;
                    cache.setQueryData(key, current);
                    if (next.run.state === "FINISHED") lifetime.abort();
                },
                active,
            )
            .catch(async (error: unknown) => {
                if (active.aborted) {
                    return;
                }
                const workspaceDenied = agentWorkspaceReadDenied(error);
                if (workspaceDenied && error instanceof ApiError) {
                    onWorkspaceReadDenied(error);
                    return;
                }
                setStreamError(error);
                // The desktop may derive an error code only from status when opening the stream, and a frame lacking an
                // authorization code only indicates a restricted stream; recheck the workspace with the current
                // report read.
                if (workspaceDenied || agentErrorCode(error) === "REPORT_ACCESS_CHANGED") {
                    try {
                        await observeAgentRead(reports.header(id, active), active, onWorkspaceReadDenied);
                    } catch (failure) {
                        // If the report read is explicitly denied, update only the card's restriction reason; a
                        // temporary transport interruption still keeps the first observed subscription restriction.
                        if (!active.aborted && accessDenied(failure)) {
                            setStreamError(failure);
                        }
                    }
                }
            });
        return () => lifetime.abort();
    }, [streaming, reports, id, signal, cache, key, workspaceId, refreshSignal, onWorkspaceReadDenied]);

    // Notify the parent from the report snapshot whether the current run reached a terminal state, so the exclusive
    // subscription slot can pass to another run that has not finished.
    useEffect(() => {
        if (loaded) reportTerminal(id, terminal);
    }, [id, loaded, reportTerminal, terminal]);

    // An explicit refresh closes the old subscription before reading the authorized snapshot, preventing a delayed
    // snapshot from overwriting the authoritative terminal state already observed for the same run.
    const refresh = async () => {
        refreshSignal.abort();
        await report.refetch();
        if (!signal.aborted) setRefreshSignal(new AbortController());
    };
    const problem = report.error ?? streamError;
    const inaccessible = accessDenied(report.error) || accessDenied(streamError);
    const value = inaccessible ? undefined : report.data;
    const finished = value?.finishedCaseCount;
    return (
        <div className="vq-agent-reply vq-agent-system-message">
            <span className="vq-agent-avatar" aria-hidden="true">
                <svg
                    aria-hidden="true"
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                >
                    <rect x="4" y="4" width="16" height="7" rx="2" />
                    <rect x="4" y="13" width="16" height="7" rx="2" />
                    <path d="M8 7.5h1m-1 9h1" strokeLinecap="round" />
                </svg>
            </span>
            <div className="vq-agent-reply-content">
                <span className="vq-agent-reply-name">{tx("VeriQ System")}</span>
                <section className="vq-agent-reply-body vq-agent-run" aria-label={tx("Run status")}>
                    <h4>{tx("Run status")}</h4>
                    <p>
                        <code>{id}</code>
                        {run.decision && <> · {run.decision}</>}
                    </p>
                    {report.isPending && <Spinner label={tx("Reading Run status…")} size="compact" />}
                    <AgentError error={problem} />
                    {value && (
                        <>
                            <p role="status">
                                {value.run.state}
                                {value.run.outcome && <> · {value.run.outcome}</>}
                                {value.run.reasonCode && <> · {value.run.reasonCode}</>}
                            </p>
                            <p>
                                {tx("Cases finished")} {finished} / {value.statistics.caseCount}
                                {" · "}
                                {tx("Passed first attempt")} {value.statistics.firstPassCount}
                                {" · "}
                                {tx("Passed after retry")} {value.statistics.retryPassCount}
                                {" · "}
                                {tx("Infrastructure errors")} {value.statistics.infrastructureErrorCount}
                            </p>
                            <p>
                                {tx("Gate at execution")} {value.gateAtExecution.passed ? "PASS" : "BLOCKED"}
                                {" · "}
                                {tx("Current gate")} {value.gateNow.passed ? "PASS" : "BLOCKED"}
                            </p>
                        </>
                    )}
                    <div className="vq-agent-message-actions">
                        {value && navigate(id)}
                        {value && !terminal && follow && (
                            <Button tone="ghost" onClick={follow} disabled={followingBusy}>
                                {tx("Follow in background")}
                            </Button>
                        )}
                        {value && analyze && (
                            <Button tone="ghost" onClick={analyze} disabled={followingBusy}>
                                {tx("Analyze in background")}
                            </Button>
                        )}
                        {(!terminal || report.error || !!streamError) && (
                            <Button tone="ghost" disabled={report.isFetching} onClick={() => void refresh()}>
                                {tx("Refresh run status")}
                            </Button>
                        )}
                    </div>
                </section>
            </div>
        </div>
    );
}
