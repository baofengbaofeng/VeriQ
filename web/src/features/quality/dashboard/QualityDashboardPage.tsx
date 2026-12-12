import { PageLoading } from "../../../components/PageLoading";
import type { PlatformComponents } from "@veriq/contracts";
import { useQuery } from "@tanstack/react-query";
import { useContext, useId, useState, type CSSProperties } from "react";
import { Link, Navigate } from "react-router-dom";
import { ErrorState } from "../../../components/ErrorState";
import type { CollectionPeriod } from "../../../components/collection-periods";
import { AnalyticsChart } from "../../../components/AnalyticsChart";
import { Notice } from "../../../components/ui";
import { useDisplayTimeZone } from "../../../i18n/display-time-zone";
import { tx, useAppLocale } from "../../../i18n/locale";
import { ApiError, request } from "../../../transport/api";
import { useRequestLifetime } from "../../../transport/request-lifetime";
import { Auth } from "../../accounts/auth-context";
import { useWorkspace } from "../../workspaces/WorkspaceContext";
import { useWorkspaceDirectory, WorkspaceStatus } from "../../workspaces/WorkspaceDirectory";
import { hasWorkspacePermission } from "../../workspaces/workspace-access";
import "./quality-dashboard.css";

type Dashboard = PlatformComponents["schemas"]["QualityDashboardEnvelope"]["data"];

export function QualityDashboardPage() {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { signal } = useWorkspace();
    const scope = useRequestLifetime(signal)?.signal;
    if (!user) return <Navigate to="/login" />;
    const authorized = hasWorkspacePermission(workspace, "view");
    return (
        <>
            <WorkspaceStatus />
            {workspace && !authorized && <Notice error="Quality dashboard access denied." />}
            {workspace && authorized && scope && (
                <DashboardWorkspace key={`${user.id}/${workspace.id}`} workspaceId={workspace.id} signal={scope} />
            )}
        </>
    );
}

function DashboardWorkspace({ workspaceId, signal }: { workspaceId: string; signal: AbortSignal }) {
    const { language } = useAppLocale();
    const timeZone = useDisplayTimeZone();
    const [period, setPeriod] = useState<CollectionPeriod>("30D");
    const dashboard = useQuery({
        queryKey: ["workspace", workspaceId, "quality-dashboard", period],
        queryFn: ({ signal: querySignal }) =>
            request<Dashboard>(
                `/workspaces/${encodeURIComponent(workspaceId)}/quality/dashboard?${new URLSearchParams({ period })}`,
                "GET",
                undefined,
                AbortSignal.any([signal, querySignal]),
            ),
    });
    const data = dashboard.isSuccess && dashboard.isFetchedAfterMount ? dashboard.data : undefined;
    const trend = data?.periodTrend ?? data?.trend?.map((row) => ({ ...row, at: row.day + "T00:00:00Z" })) ?? [];
    const unit = !data?.periodTrend
        ? "day"
        : period === "24H"
          ? "hour"
          : period === "12M" || period === "ALL"
            ? "month"
            : "day";
    const scoped = (path: string) => `${path}?${new URLSearchParams({ workspaceId })}`;
    const timestamp = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short", timeZone });
    const series = [
        { field: "runs", label: tx("Dashboard total") },
        { field: "passed", label: tx("Dashboard passed"), color: "var(--vq-quality-chart-passed)" },
        { field: "failed", label: tx("Dashboard failed"), color: "var(--vq-quality-chart-failed)" },
        { field: "unstable", label: tx("Dashboard unstable"), color: "var(--vq-quality-chart-unstable)" },
    ] as const;
    const number = new Intl.NumberFormat(language);
    const totals =
        data &&
        series
            .map(({ field, label }) => {
                const count = data.runs[field === "runs" ? "total" : field];
                return `${label} ${number.format(count)}`;
            })
            .join(" · ");
    return (
        <div className="vq-quality-dashboard">
            <PageLoading pending={!data && !dashboard.error} initialOnly />
            <AnalyticsChart
                title={tx("Automated run trend")}
                description={totals}
                periodLabel={tx("Reporting period")}
                period={period}
                onPeriodChange={setPeriod}
                unit={unit}
                points={trend}
                empty={data?.runs.total === 0}
                series={series}
                emptyMessage={tx(
                    data?.runs.total ? "No trend data for this period." : "No online automated runs in this period.",
                )}
                loading={!data && !dashboard.error}
                error={
                    dashboard.error &&
                    (dashboard.error instanceof ApiError && [401, 403].includes(dashboard.error.status) ? (
                        <Notice error="Quality dashboard access denied." />
                    ) : (
                        <ErrorState error={dashboard.error} retry={() => void dashboard.refetch()} />
                    ))
                }
                footer={
                    data && (
                        <footer className="vq-quality-dashboard-toolbar">
                            <p className="vq-quality-dashboard-range">
                                {data.startAt && (
                                    <>
                                        <time dateTime={data.startAt}>{timestamp.format(new Date(data.startAt))}</time>
                                        {" – "}
                                    </>
                                )}
                                <time dateTime={data.asOf}>{timestamp.format(new Date(data.asOf))}</time>
                            </p>
                            <Link to={scoped("/reports")}>{tx("View reports")}</Link>
                        </footer>
                    )
                }
            />
            {data && (
                <div className="vq-quality-dashboard-cards">
                    <SummaryCard
                        title="Automated runs"
                        total={data.runs.total}
                        extra={["Dashboard finished", data.runs.finished]}
                        counts={[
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
    extra,
}: {
    title: string;
    to?: string;
    total: number;
    totalLabel?: string;
    counts: readonly (readonly [string, number])[];
    extra?: readonly [string, number];
}) {
    const titleId = useId();
    const { language } = useAppLocale();
    const format = new Intl.NumberFormat(language);
    const remaining = Math.max(0, total - counts.reduce((sum, [, value]) => sum + value, 0));
    const percent = new Intl.NumberFormat(language, { style: "percent", maximumFractionDigits: 1 });
    const legend = counts.map(([label, value], index) => ({ label, value, color: `var(--vq-pie-${index + 1})` }));
    if (remaining) legend.push({ label: "Dashboard other", value: remaining, color: "var(--vq-pie-other)" });
    let edge = 0;
    const slices = legend
        .filter(({ value }) => value > 0)
        .map(({ value, color }) => {
            const start = edge;
            edge += (value / total) * 100;
            return `${color} ${start}% ${edge}%`;
        });
    return (
        <section className="vq-quality-dashboard-card" aria-labelledby={titleId}>
            <h2 id={titleId}>{to ? <Link to={to}>{tx(title)}</Link> : tx(title)}</h2>
            <div className="vq-quality-breakdown">
                <div
                    className="vq-quality-pie"
                    aria-hidden="true"
                    style={{ background: slices.length ? `conic-gradient(${slices.join(", ")})` : "var(--vq-border)" }}
                />
                <dl>
                    <div className="vq-quality-total">
                        <dt>{tx(totalLabel)}</dt>
                        <dd>{format.format(total)}</dd>
                    </div>
                    {legend.map(({ label, value, color }) => (
                        <div key={label} className="vq-quality-category" style={{ "--vq-dot": color } as CSSProperties}>
                            <dt>{tx(label)}</dt>
                            <dd>
                                {format.format(value)}
                                <small>{percent.format(total ? value / total : 0)}</small>
                            </dd>
                        </div>
                    ))}
                    {extra && (
                        <div className="vq-quality-subtotal">
                            <dt>{tx(extra[0])}</dt>
                            <dd>{format.format(extra[1])}</dd>
                        </div>
                    )}
                </dl>
            </div>
        </section>
    );
}
