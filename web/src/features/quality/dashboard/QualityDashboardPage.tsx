import type { PlatformComponents } from "@veriq/contracts";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useContext, useId, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { ErrorState } from "../../../components/ErrorState";
import { Select, SelectItem } from "../../../components/Select";
import { Notice, Panel } from "../../../components/ui";
import { tx, useAppLocale } from "../../../i18n/locale";
import { ApiError, request } from "../../../transport/api";
import { useRequestLifetime } from "../../../transport/request-lifetime";
import { Auth } from "../../accounts/auth-context";
import { useWorkspace } from "../../workspaces/WorkspaceContext";
import { useWorkspaceDirectory, WorkspaceStatus } from "../../workspaces/WorkspaceDirectory";
import { hasWorkspacePermission } from "../../workspaces/workspace-access";
import "./quality-dashboard.css";

type Dashboard = PlatformComponents["schemas"]["QualityDashboardEnvelope"]["data"];
const QualityTrend = lazy(() => import("./QualityTrend"));
const periods = ["7", "30", "90"];

export function QualityDashboardPage() {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { signal } = useWorkspace();
    const scope = useRequestLifetime(signal)?.signal;
    if (!user) return <Navigate to="/login" />;
    const authorized = hasWorkspacePermission(workspace, "view");
    return (
        <Panel title="Quality dashboard">
            <WorkspaceStatus />
            {workspace && !authorized && <Notice error="Quality dashboard access denied." />}
            {workspace && authorized && scope && (
                <DashboardWorkspace key={`${user.id}/${workspace.id}`} workspaceId={workspace.id} signal={scope} />
            )}
        </Panel>
    );
}

function DashboardWorkspace({ workspaceId, signal }: { workspaceId: string; signal: AbortSignal }) {
    const { language } = useAppLocale();
    const [days, setDays] = useState("30");
    const trendId = useId();
    const periodId = useId();
    const dashboard = useQuery({
        queryKey: ["workspace", workspaceId, "quality-dashboard", days],
        queryFn: ({ signal: querySignal }) =>
            request<Dashboard>(
                `/workspaces/${encodeURIComponent(workspaceId)}/quality/dashboard?${new URLSearchParams({ days })}`,
                "GET",
                undefined,
                AbortSignal.any([signal, querySignal]),
            ),
    });
    const data = dashboard.isSuccess && dashboard.isFetchedAfterMount ? dashboard.data : undefined;
    const scoped = (path: string) => `${path}?${new URLSearchParams({ workspaceId })}`;
    const date = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeZone: "UTC" });
    const timestamp = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
    const loading = <p role="status">{tx("Quality dashboard loading.")}</p>;
    return (
        <div className="vq-quality-dashboard">
            <div className="vq-quality-dashboard-toolbar">
                <div className="vq-quality-dashboard-period">
                    <label htmlFor={periodId}>{tx("Reporting period")}</label>
                    <Select value={days} onValueChange={setDays} id={periodId} appearance="default-dropdown">
                        {periods.map((days) => (
                            <SelectItem key={days} value={days}>
                                {tx("Last {{days}} days", { days })}
                            </SelectItem>
                        ))}
                    </Select>
                </div>
                {data && (
                    <p className="vq-quality-dashboard-range">
                        {tx("Dashboard creation range (UTC)")}&nbsp;
                        <time dateTime={data.startDay}>{date.format(new Date(data.startDay))}</time>
                        {" – "}
                        <time dateTime={data.asOf}>{timestamp.format(new Date(data.asOf))}</time>
                    </p>
                )}
            </div>
            {dashboard.error ? (
                dashboard.error instanceof ApiError && [401, 403].includes(dashboard.error.status) ? (
                    <Notice error="Quality dashboard access denied." />
                ) : (
                    <ErrorState error={dashboard.error} retry={() => void dashboard.refetch()} />
                )
            ) : data ? (
                <>
                    <div className="vq-quality-dashboard-cards">
                        <SummaryCard
                            title="Automated runs"
                            total={data.runs.total}
                            counts={[
                                ["Dashboard finished", data.runs.finished],
                                ["Dashboard passed", data.runs.passed],
                                ["Dashboard failed", data.runs.failed],
                                ["Dashboard unstable", data.runs.unstable],
                            ]}
                        />
                        <SummaryCard
                            title="Manual tests"
                            to={scoped("/quality/manual-tests")}
                            total={data.manual.total}
                            counts={[
                                ["Manual test passed", data.manual.passed],
                                ["Manual test failed", data.manual.failed],
                                ["Manual test blocked", data.manual.blocked],
                            ]}
                        />
                        <SummaryCard
                            title="Test defects"
                            to={scoped("/quality/test-defects")}
                            total={data.defects.total}
                            counts={[
                                ["Test defect state OPEN", data.defects.open],
                                ["Test defect state IN_PROGRESS", data.defects.inProgress],
                                ["Test defect state READY_FOR_RETEST", data.defects.readyForRetest],
                                ["Test defect state CLOSED", data.defects.closed],
                            ]}
                        />
                        <SummaryCard
                            title="Requirement documents"
                            to={scoped("/resources/requirements")}
                            total={data.requirements.total}
                            totalLabel="Dashboard latest revisions"
                            counts={[["Dashboard linked revisions", data.requirements.linked]]}
                        />
                    </div>
                    <section className="vq-quality-dashboard-trend" aria-labelledby={trendId}>
                        <header className="vq-card-heading">
                            <h2 id={trendId}>{tx("Automated run trend (UTC)")}</h2>
                            <Link to={scoped("/reports")}>{tx("View reports")}</Link>
                        </header>
                        {data.runs.total ? (
                            <>
                                <p className="vq-quality-dashboard-range">
                                    {tx("Online runs by creation date, excluding debug runs.")}
                                </p>
                                <Suspense fallback={loading}>
                                    <QualityTrend trend={data.trend} />
                                </Suspense>
                            </>
                        ) : (
                            <p>{tx("No online automated runs in this period.")}</p>
                        )}
                    </section>
                </>
            ) : (
                loading
            )}
        </div>
    );
}

function SummaryCard({
    title,
    to,
    total,
    totalLabel = "Dashboard total",
    counts,
}: {
    title: string;
    to?: string;
    total: number;
    totalLabel?: string;
    counts: readonly (readonly [string, number])[];
}) {
    const titleId = useId();
    const { language } = useAppLocale();
    const format = new Intl.NumberFormat(language);
    return (
        <section className="vq-quality-dashboard-card" aria-labelledby={titleId}>
            <h2 id={titleId}>{to ? <Link to={to}>{tx(title)}</Link> : tx(title)}</h2>
            <dl>
                <div className="vq-quality-dashboard-total">
                    <dt>{tx(totalLabel)}</dt>
                    <dd>{format.format(total)}</dd>
                </div>
                {counts.map(([label, value]) => (
                    <div key={label}>
                        <dt>{tx(label)}</dt>
                        <dd>{format.format(value)}</dd>
                    </div>
                ))}
            </dl>
        </section>
    );
}
