import type { PlatformComponents } from "@veriq/contracts";
import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { Link } from "react-router-dom";
import { DetailTable } from "../../../components/DetailTable";
import { ErrorState } from "../../../components/ErrorState";
import { tx, useAppLocale } from "../../../i18n/locale";
import { request } from "../../../transport/api";
import { agentShortcutPath } from "../../agent/domain-shortcut";
import "../evidence/quality-evidence.css";

type Context = PlatformComponents["schemas"]["DefectRepairContextEnvelope"]["data"];
type Repository = Context["sourceRepository"];

export function RepairContext({
    path,
    workspaceId,
    signal,
    canAskAgent,
    canInspectRepository,
}: {
    path: string;
    workspaceId: string;
    signal?: AbortSignal;
    canAskAgent: boolean;
    canInspectRepository: boolean;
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
    const title = tx("Repair context");
    return (
        <section className="vq-repair-context" aria-labelledby={heading}>
            <h2 id={heading}>{title}</h2>
            {repair.error && <ErrorState error={repair.error} retry={() => void repair.refetch()} />}
            {!data && !repair.error && <p role="status">{tx("Loading VeriQ…")}</p>}
            {data && (
                <>
                    <DetailTable
                        label={title}
                        fields={[
                            { label: tx("Source code repository"), value: repositoryReference(data.sourceRepository) },
                            { label: tx("Knowledge repository"), value: repositoryReference(data.knowledgeRepository) },
                            {
                                label: tx("System logs in repair context"),
                                value: new Intl.NumberFormat(language).format(data.logCount),
                            },
                        ]}
                    />
                    {(data.runId || canAskAgent) && (
                        <div className="vq-actions">
                            {data.runId && (
                                <Link
                                    to={`/reports?${new URLSearchParams({
                                        workspaceId,
                                        runId: data.runId,
                                    })}#system-logs`}
                                >
                                    {tx("View system logs")}
                                </Link>
                            )}
                            {canAskAgent && (
                                <Link
                                    to={agentShortcutPath(workspaceId, {
                                        domain: "DEFECT_REPAIR",
                                        defectId: data.defectId,
                                    })}
                                >
                                    {tx("Analyze defect with Agent")}
                                </Link>
                            )}
                            {canAskAgent && canInspectRepository && data.repositoryConfigured && (
                                <Link
                                    to={
                                        agentShortcutPath(workspaceId, {
                                            domain: "DEFECT_REPAIR",
                                            defectId: data.defectId,
                                        }) + "&analysis=repository"
                                    }
                                >
                                    {tx("Analyze repository code with Agent")}
                                </Link>
                            )}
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
                    {!!data.suggestedActions.length && (
                        <ol>
                            {data.suggestedActions.map((action) => (
                                <li key={action}>{tx(`Repair action ${action}`)}</li>
                            ))}
                        </ol>
                    )}
                </>
            )}
        </section>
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
