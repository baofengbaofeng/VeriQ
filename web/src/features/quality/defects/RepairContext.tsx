import type { PlatformComponents } from "@veriq/contracts";
import { useQuery } from "@tanstack/react-query";
import { useId, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { DetailTable } from "../../../components/DetailTable";
import { ErrorState } from "../../../components/ErrorState";
import { tx, useAppLocale } from "../../../i18n/locale";
import { request } from "../../../transport/api";
import { Button } from "../../../components/Button";
import "../evidence/quality-evidence.css";

type Context = PlatformComponents["schemas"]["DefectRepairContextEnvelope"]["data"];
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
    onAnalyze: (repository: boolean) => void;
}) {
    const { language } = useAppLocale();
    const heading = useId();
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
            <section className="vq-repair-context" aria-labelledby={heading}>
                <h2 id={heading}>{title}</h2>
                {repair.error && <ErrorState error={repair.error} retry={() => void repair.refetch()} />}
                {!data && !repair.error && <p role="status">{tx("Loading VeriQ…")}</p>}
                {data && (
                    <>
                        <DetailTable
                            label={title}
                            fields={[
                                {
                                    label: tx("Source code repository"),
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
                                <Button tone="secondary" size="regular" onClick={() => onAnalyze(true)}>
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
                        <Link
                            className="vq-btn vq-btn-secondary"
                            title={tx("View system logs")}
                            to={`/reports?${new URLSearchParams({ workspaceId, runId: data.runId })}#system-logs`}
                        >
                            <span>{tx("View system logs")}</span>
                        </Link>
                    )}
                    {data && canAskAgent && (
                        <Button
                            tone="secondary"
                            size="regular"
                            title={tx("Analyze defect with Agent")}
                            onClick={() => onAnalyze(false)}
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
    if (!repository) return "—";
    const address = URL.parse(repository.url);
    if (address?.protocol !== "https:" || address.username || address.password) return "—";
    return (
        <>
            <a href={address.href} target="_blank" rel="noopener noreferrer">
                {repository.url}
            </a>{" "}
            · <code>{repository.ref}</code>
        </>
    );
}
