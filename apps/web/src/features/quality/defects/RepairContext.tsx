import type { PlatformComponents } from "@veriq/contracts";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useRef } from "react";
import { Link } from "react-router-dom";
import { DetailTable } from "../../../components/DetailTable";
import { Spinner } from "../../../components/Spinner";
import { ErrorState } from "../../../components/ErrorState";
import { tx, useAppLocale } from "../../../i18n/locale";
import { request } from "../../../transport/api";
import { Button } from "../../../components/Button";
import { Tooltip } from "../../../components/Tooltip";
import "../evidence/quality-evidence.css";

export type DefectRepairContext = PlatformComponents["schemas"]["DefectRepairContextEnvelope"]["data"];
type Context = DefectRepairContext;
type Repository = Context["sourceRepository"];

export function RepairContext({
    path,
    workspaceId,
    signal,
    canAskAgent,
    canInspectRepository,
    editAction,
    onAnalyze,
}: {
    path: string;
    workspaceId: string;
    signal?: AbortSignal;
    canAskAgent: boolean;
    canInspectRepository: boolean;
    editAction?: ReactNode;
    onAnalyze: (context: Context, repository: boolean) => void;
}) {
    const { language } = useAppLocale();
    const region = useRef<HTMLElement>(null);
    const repair = useQuery({
        queryKey: ["workspace", workspaceId, "defect-repair-context", path],
        gcTime: 0,
        queryFn: ({ signal: current }) =>
            request<Context>(
                `${path}/repair-context`,
                "GET",
                undefined,
                signal ? AbortSignal.any([signal, current]) : current,
            ),
    });
    const data = repair.isSuccess && repair.isFetchedAfterMount ? repair.data : undefined;
    const suggestedActions =
        data?.suggestedActions.filter(
            (action) => action !== "COMPARE_FAILED_STEP" && action !== "VERIFY_WITH_RETEST",
        ) ?? [];
    const title = tx("Repair context");
    return (
        <>
            <section ref={region} tabIndex={-1} className="vq-repair-context" aria-label={title}>
                <span aria-hidden="true" className="vq-repair-ribbon">
                    <span>Context</span>
                </span>
                {repair.error && (
                    <ErrorState
                        error={repair.error}
                        retry={() => {
                            region.current?.focus();
                            void repair.refetch();
                        }}
                    />
                )}
                {!data && !repair.error && <Spinner label={tx("Loading VeriQ…")} />}
                {data && (
                    <>
                        <DetailTable
                            label={title}
                            fields={[
                                {
                                    label: tx("Repair source code repository"),
                                    value: repositoryReference(data.sourceRepository),
                                },
                                {
                                    label: tx("Knowledge repository"),
                                    value: repositoryReference(data.knowledgeRepository),
                                },
                                {
                                    label: tx("System logs in repair context"),
                                    value: new Intl.NumberFormat(language).format(data.logCount),
                                },
                            ]}
                        />
                        {canAskAgent && canInspectRepository && data.repositoryConfigured && (
                            <div className="vq-actions">
                                <Button
                                    tone="secondary"
                                    size="regular"
                                    onClick={() => onAnalyze({ ...data, suggestedActions }, true)}
                                >
                                    {tx("Analyze repository code with Agent")}
                                </Button>
                            </div>
                        )}
                        {data.repositoryEvidence?.map(({ kind, commit, path, excerpt }) => (
                            <details key={`${kind}/${commit}/${path}`}>
                                <summary>{tx(`Repository excerpt ${kind}`)}</summary>
                                <p>
                                    {tx("Repository excerpt commit")} <code>{commit}</code> · <code>{path}</code>
                                </p>
                                <pre>{excerpt}</pre>
                            </details>
                        ))}
                        {!!suggestedActions.length && (
                            <ol>
                                {suggestedActions.map((action) => (
                                    <li key={action}>{tx(`Repair action ${action}`)}</li>
                                ))}
                            </ol>
                        )}
                    </>
                )}
            </section>
            {(data?.runId || (data && canAskAgent) || editAction) && (
                <div className="vq-actions vq-test-defect-detail-actions">
                    {data?.runId && (
                        <Tooltip content={tx("View system logs")}>
                            <Link
                                className="vq-btn vq-btn-ghost"
                                to={`/reports?${new URLSearchParams({ workspaceId, runId: data.runId })}#system-logs`}
                            >
                                <span>{tx("View system logs")}</span>
                            </Link>
                        </Tooltip>
                    )}
                    {data && canAskAgent && (
                        <Button
                            tone="secondary"
                            size="regular"
                            tooltip={tx("Analyze defect with Agent")}
                            onClick={() => onAnalyze({ ...data, suggestedActions }, false)}
                        >
                            <span>{tx("Analyze defect with Agent")}</span>
                        </Button>
                    )}
                    {editAction}
                </div>
            )}
        </>
    );
}

function repositoryReference(repository: Repository) {
    if (!repository) return null;
    const address = URL.parse(repository.url);
    if (address?.protocol !== "https:" || address.username || address.password) return null;
    return (
        <>
            <a href={address.href} target="_blank" rel="noopener noreferrer">
                {repository.url}
            </a>{" "}
            · <code>{repository.ref}</code>
        </>
    );
}
