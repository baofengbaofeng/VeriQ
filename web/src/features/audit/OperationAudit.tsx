import { lazy, Suspense, useContext, useId, useState, type ComponentProps } from "react";
import {
    Button as CalendarButton,
    CalendarCell,
    CalendarGrid,
    DateInput,
    DateRangePicker,
    DateSegment,
    Dialog,
    Group,
    Heading,
    I18nProvider,
    Label,
    Popover,
    RangeCalendar,
} from "react-aria-components";
import { Navigate } from "react-router-dom";
import { Auth } from "../accounts/auth-context";
import { useCollectionPage } from "../../components/collection-page";
import { Button, Field, Input } from "../../components";
import { tx, useAppLocale } from "../../i18n/locale";
import {
    getSystemAudit,
    getWorkspaceAudit,
    type GetWorkspaceAuditSource,
    type GetWorkspaceAuditOutcome,
} from "../../generated/control-client";
import { DataTable } from "../../components/table-view";
import { Notice, Panel } from "../../components/ui";
import { ChoiceFilter } from "../workspaces/ChoiceFilter";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import "./operation-audit.css";

const AuditTrend = lazy(() => import("./AuditTrend"));
const sources = [
    ["domain", "Business operation"],
    ["cookie", "Web session"],
    ["oauth", "OAuth client"],
    ["device", "Runtime device"],
    ["service", "Service account"],
    ["mcp", "MCP"],
    ["anonymous", "Unauthenticated"],
    ["desktop", "Desktop local"],
    ["ui", "Browser interface"],
    ["cli", "CLI"],
] as const;
const outcomes = [
    ["success", "Succeeded"],
    ["failure", "Failed"],
    ["denied", "Denied"],
    ["aborted", "Aborted"],
] as const;
type DateRange = Parameters<NonNullable<ComponentProps<typeof DateRangePicker>["onChange"]>>[0];

const display = (options: readonly (readonly [string, string])[], value: string) =>
    tx(options.find(([key]) => key === value)?.[1] ?? value);

export function OperationAuditPage({ system = false }: { system?: boolean }) {
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { signal } = useWorkspace();
    if (!user) return <Navigate to="/login" />;
    if (system) {
        if (!user.systemAdmin)
            return (
                <Panel title={tx("Access restricted")}>
                    <p role="alert">{tx("System administrator permission is required.")}</p>
                </Panel>
            );
        return (
            <Panel title={tx("Operation audit")}>
                <OperationAudit key={user.id} identity={user.id} />
            </Panel>
        );
    }
    return (
        <Panel title={tx("Operation audit")}>
            <WorkspaceStatus />
            {workspace && (
                <OperationAudit
                    key={`${user.id}/${workspace.id}`}
                    identity={user.id}
                    workspaceId={workspace.id}
                    signal={signal}
                />
            )}
        </Panel>
    );
}

/**
 * The current identity and workspace determine the audit query scope; filtering and pagination are handled by
 * the server, and the trend uses per-day summaries within the authorized range.
 */
export function OperationAudit({
    identity,
    workspaceId,
    signal,
}: {
    identity: string;
    workspaceId?: string;
    signal?: AbortSignal;
}) {
    const { language } = useAppLocale();
    const filterId = useId();
    const [source, setSource] = useState<GetWorkspaceAuditSource | "">("");
    const [outcome, setOutcome] = useState<GetWorkspaceAuditOutcome | "">("");
    const [actorId, setActorId] = useState("");
    const [workspaceFilter, setWorkspaceFilter] = useState("");
    const [filters, setFilters] = useState({ actorId: "", workspaceId: "" });
    const [range, setRange] = useState<DateRange>(null);
    const [trend, setTrend] = useState(false);
    const from = range?.start.toString();
    const to = range?.end.add({ days: 1 }).toString();
    const query = useCollectionPage({
        queryKey: ["workspace", "operation-audit", identity, workspaceId, source, outcome, filters, from, to],
        queryFn: ({ pageParam, signal: requestSignal }) => {
            const params = {
                ...pageParam,
                source: source || undefined,
                outcome: outcome || undefined,
                actorId: filters.actorId || undefined,
                from,
                to,
            };
            const options = { signal: signal ? AbortSignal.any([signal, requestSignal]) : requestSignal };
            return workspaceId
                ? getWorkspaceAudit(encodeURIComponent(workspaceId), params, options)
                : getSystemAudit({ ...params, workspaceId: filters.workspaceId || undefined }, options);
        },
    });
    const shown = !query.error && query.isFetchedAfterMount ? query.data : undefined;
    const rows = shown?.items ?? [];
    const title = tx("Operation audit");
    const displayedTime = (value: string) => new Date(value).toLocaleString(language, { timeZone: "UTC" });
    const choices = (options: readonly (readonly [string, string])[]) =>
        [["", tx("All")], ...options.map(([code, label]) => [code, tx(label)] as const)] as const;
    return (
        <div className="vq-operation-audit">
            <DataTable
                label={title}
                view={{ ...query.view, rows, filteredCount: shown?.total ?? 0 }}
                busy={query.isFetching}
                searchLabel={tx("Search audit operations")}
                filters={
                    <div className="vq-audit-filters">
                        <ChoiceFilter
                            label={tx("Source")}
                            choices={choices(sources)}
                            value={source}
                            onChange={(value) => setSource(value as typeof source)}
                        />
                        <ChoiceFilter
                            label={tx("Outcome")}
                            choices={choices(outcomes)}
                            value={outcome}
                            onChange={(value) => setOutcome(value as typeof outcome)}
                        />
                        <AuditDates range={range} onChange={setRange} />
                        <form
                            onSubmit={(event) => {
                                event.preventDefault();
                                setFilters({ actorId: actorId.trim(), workspaceId: workspaceFilter.trim() });
                            }}
                        >
                            <Field label={tx("Actor ID")} htmlFor={filterId + "-actor"}>
                                <Input
                                    id={filterId + "-actor"}
                                    value={actorId}
                                    onChange={(event) => setActorId(event.target.value)}
                                />
                            </Field>
                            {!workspaceId && (
                                <Field label={tx("Workspace ID")} htmlFor={filterId + "-workspace"}>
                                    <Input
                                        id={filterId + "-workspace"}
                                        value={workspaceFilter}
                                        onChange={(event) => setWorkspaceFilter(event.target.value)}
                                    />
                                </Field>
                            )}
                            <Button type="submit" tone="secondary" size="compact">
                                {tx("Apply filters")}
                            </Button>
                        </form>
                    </div>
                }
            >
                {query.error && (
                    <div>
                        <Notice error={query.error.message} />
                        <Button tone="secondary" size="compact" onClick={() => void query.refetch()}>
                            {tx("Retry")}
                        </Button>
                    </div>
                )}
                {query.isPending && <p role="status">{tx("Loading VeriQ…")}</p>}
                {shown && (
                    <div className="table-scroll">
                        <table aria-label={title}>
                            <thead>
                                <tr>
                                    {["Time (UTC)", "Operation", "Actor ID", "Target ID", "Source", "Outcome"].map(
                                        (caption) => (
                                            <th key={caption} scope="col">
                                                {tx(caption)}
                                            </th>
                                        ),
                                    )}
                                    {!workspaceId && <th scope="col">{tx("Workspace ID")}</th>}
                                </tr>
                            </thead>
                            <tbody>
                                {rows.length === 0 && (
                                    <tr>
                                        <td colSpan={workspaceId ? 6 : 7} className="vq-table-empty">
                                            {tx("No matching audit entries.")}
                                        </td>
                                    </tr>
                                )}
                                {rows.map((entry) => (
                                    <tr key={entry.id}>
                                        <td>
                                            <time dateTime={entry.createdAt}>{displayedTime(entry.createdAt)}</time>
                                        </td>
                                        <td>{entry.action}</td>
                                        <td>{entry.actorId ?? "—"}</td>
                                        <td>{entry.targetId ?? "—"}</td>
                                        <td>{display(sources, entry.source)}</td>
                                        <td>{display(outcomes, entry.outcome)}</td>
                                        {!workspaceId && <td>{entry.workspaceId ?? "—"}</td>}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </DataTable>
            {shown?.daily && shown.daily.length > 0 && (
                <details open={trend} onToggle={(event) => setTrend(event.currentTarget.open)}>
                    <summary>{tx("Audit activity by day")}</summary>
                    {trend && (
                        <Suspense fallback={<p role="status">{tx("Loading VeriQ…")}</p>}>
                            <AuditTrend daily={shown.daily} />
                        </Suspense>
                    )}
                </details>
            )}
        </div>
    );
}

function AuditDates({ range, onChange }: { range: DateRange; onChange: (range: DateRange) => void }) {
    const { language } = useAppLocale();
    return (
        <I18nProvider locale={language === "zh" ? "zh-CN" : "en-US"}>
            <DateRangePicker className="vq-audit-dates" value={range} onChange={onChange} granularity="day">
                <Label>{tx("Audit date range (UTC)")}</Label>
                <Group className="vq-audit-date-inputs">
                    <DateInput slot="start">{(segment) => <DateSegment segment={segment} />}</DateInput>
                    <span aria-hidden="true">–</span>
                    <DateInput slot="end">{(segment) => <DateSegment segment={segment} />}</DateInput>
                    <CalendarButton className="vq-btn vq-btn-compact vq-btn-secondary">{tx("Calendar")}</CalendarButton>
                    {range && (
                        <Button tone="secondary" size="compact" onClick={() => onChange(null)}>
                            {tx("Clear dates")}
                        </Button>
                    )}
                </Group>
                <Popover className="vq-audit-calendar">
                    <Dialog>
                        <RangeCalendar>
                            <header>
                                <CalendarButton slot="previous" aria-label={tx("Previous month")}>
                                    ‹
                                </CalendarButton>
                                <Heading />
                                <CalendarButton slot="next" aria-label={tx("Next month")}>
                                    ›
                                </CalendarButton>
                            </header>
                            <CalendarGrid>{(date) => <CalendarCell date={date} />}</CalendarGrid>
                        </RangeCalendar>
                    </Dialog>
                </Popover>
            </DateRangePicker>
        </I18nProvider>
    );
}
