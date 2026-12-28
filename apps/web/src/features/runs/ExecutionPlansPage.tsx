import type { Workspace } from "../workspaces/adapters";
import { planAccess } from "./plan-access";
import { PlanStepFiles } from "./PlanStepFiles";
import { usePlanTrigger } from "./usePlanTrigger";
import { ServiceAccounts, type ServiceTab } from "./ServiceAccounts";
import { usePlanList } from "./plan-queries";
import { PlanEditor } from "./PlanEditor";
import { addIcon } from "./PlanChoices";
import icons from "../../styles/admin-icons.svg?no-inline";
import "./execution-plans.css";
import { requirePresent } from "@veriq/contracts/required";
import { ErrorState } from "../../components/ErrorState";
import { modalPageFocusFallback } from "../../components/modal-escape";
import { PageLoading } from "../../components/PageLoading";
import { Spinner } from "../../components/Spinner";
import { StatusTag } from "../../components/StatusTag";
import { RowActions, RowActionSlot, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { useAgentWindow } from "../agent/agent-window";
import { DialogActions } from "@veriq/ui";
import { canExportWorkspaceTable, canPreviewStepFiles } from "../workspaces/workspace-access";
import { tx, useAppLocale } from "../../i18n/locale";
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PlatformComponents } from "@veriq/contracts";
import { Auth } from "../accounts/auth-context";
import { inheritAgentFormSignal, request } from "../../transport/api";
import { IconButton, Button } from "../../components/Button";
import { FormDialog } from "../../components/FormDialog";
import { Sheet } from "../../components/Sheet";
import { DetailTable } from "../../components/DetailTable";
import { SourceEditor } from "../../components/SourceEditor";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { useAction } from "../../components/ui";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { TableFilters } from "../../components/TableFilters";
import { PlanMatrixDialog } from "./PlanMatrixDialog";
import { PlanReference, usePlanNames } from "./PlanReference";

type S = PlatformComponents["schemas"];
type Plan = S["ExecutionPlanDTO"];
const OVERLAP_POLICIES = ["QUEUE", "SKIP", "REJECT"] as const;
/**
 * Execution plans accept only workspaces already authorized in the current directory; the page is keyed by user
 * and space, and a plan ID from the link is valid only for that space.
 */

export function ExecutionPlansPage({ tokenForm = false }: { tokenForm?: boolean } = {}) {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace, requested } = useWorkspaceDirectory();
    const { selected, signal } = useWorkspace();
    const [params] = useSearchParams();
    if (!user) return <Navigate to="/login" />;
    if (tokenForm || (params.get("fromAgentForm") === "1" && params.get("tab") === "accounts")) {
        if (!workspace || !signal) return null;
        if (!planAccess(workspace).canIssueExecution) return null;
        return <PlanTokenForm key={user.id + selected} workspace={workspace} signal={signal} />;
    }
    return (
        <section className="vq-execution-plans">
            <h1 className="vq-visually-hidden" tabIndex={-1}>
                {tx("执行计划")}
            </h1>
            <WorkspaceStatus />
            {workspace && (
                <PlanWorkspace
                    key={user.id + selected}
                    workspace={workspace}
                    requestedPlanId={requested ? (params.get("planId") ?? "") : ""}
                />
            )}
        </section>
    );
}

/**
 * The Agent card reuses the account and token panels with the token purpose fixed to execution.
 */
function PlanTokenForm({ workspace, signal }: { workspace: Workspace; signal: AbortSignal }) {
    const [tab, setTab] = useState<ServiceTab>("accounts");
    const prefix = useId();
    return (
        <div className="vq-plan-workspace">
            <SettingsTabList
                tabs={[
                    { id: "accounts", label: tx("CI service accounts tab"), icon: "account" },
                    { id: "tokens", label: tx("Plan tokens"), icon: "key" },
                ]}
                selected={tab}
                prefix={prefix}
                activate={setTab}
                label={tx("Plan tokens")}
                variant="icons"
            />
            <ServiceAccounts
                workspace={workspace}
                signal={signal}
                tab={tab}
                activate={setTab}
                prefix={prefix}
                canIssueExecution
                executionOnly
            />
        </div>
    );
}

/**
 * The plan management form sends only explicit selections, and run triggering keeps one operation's idempotency
 * key for network retries; server conflicts are displayed verbatim with user input preserved, queries and polling
 * are cancelled on page unmount, and old-space results never update the new space's state.
 */
function PlanWorkspace({ workspace, requestedPlanId }: { workspace: Workspace; requestedPlanId: string }) {
    const agentWindow = useAgentWindow();
    useAppLocale();
    const base = `/workspaces/${workspace.id}`,
        cache = useQueryClient();
    const { busy, error, submit: act } = useAction();
    const { signal: workspaceSignal } = useWorkspace();
    const controller = useMemo(() => new AbortController(), []);
    useEffect(() => () => controller.abort(), [controller]);
    const signal = useMemo(
        () =>
            inheritAgentFormSignal(
                workspaceSignal ? AbortSignal.any([controller.signal, workspaceSignal]) : controller.signal,
                workspaceSignal,
            ),
        [controller, workspaceSignal],
    );
    const { canEdit, canExecute, canManageAccounts, canIssueExecution } = planAccess(workspace);
    const [tab, setTab] = useState<"plans" | ServiceTab>("plans");
    const [planOpen, setPlanOpen] = useState(false);
    const [previewPlan, setPreviewPlan] = useState<Plan | null>(null);
    const [selectedPlan, setSelectedPlan] = useState<Plan | null>(null);
    const [closedRequestedPlanId, setClosedRequestedPlanId] = useState("");
    const [receiptOpen, setReceiptOpen] = useState(false);
    const reportLink = useRef<HTMLAnchorElement>(null);
    useEffect(() => {
        if (!canEdit) setPlanOpen(false);
        if (!canExecute) setPreviewPlan(null);
        if (!canManageAccounts) setTab("plans");
    }, [canEdit, canExecute, canManageAccounts]);
    const [planStatus, setPlanStatus] = useState("");
    const [planOverlap, setPlanOverlap] = useState("");
    const createPlanTrigger = useRef<HTMLButtonElement>(null);
    const planSection = useRef<HTMLElement>(null);
    const [editing, setEditing] = useState<Plan | null>(null);
    const [receipt, setReceipt] = useState<S["TriggerReceipt"] | null>(null);
    const { pending, trigger, selection, closeSelection } = usePlanTrigger(
        workspace.id,
        signal,
        canExecute,
        act,
        (result) => {
            setReceipt(result);
            closePlanDetail();
            setReceiptOpen(true);
        },
    );
    const plans = usePlanList(workspace.id, signal, {
        archived: planStatus ? planStatus === "archived" : undefined,
        overlapPolicy: planOverlap || undefined,
    });
    const status = useQuery({
        queryKey: ["workspace", workspace.id, "plan-status", receipt?.runId],
        queryFn: ({ signal: q }) =>
            request<S["RunDTO"]>(
                base + "/runs/" + requirePresent(receipt).runId,
                "GET",
                undefined,
                AbortSignal.any([signal, q]),
            ),
        enabled: !!receipt && receiptOpen,
        refetchInterval: (query) => (query.state.data?.state === "FINISHED" ? false : 2000),
    });
    const requested = useQuery({
        queryKey: ["workspace", workspace.id, "requested-plan", requestedPlanId],
        queryFn: ({ signal: querySignal }) =>
            request<Plan>(
                base + "/execution-plans/" + encodeURIComponent(requestedPlanId),
                "GET",
                undefined,
                AbortSignal.any([signal, querySignal]),
            ),
        enabled: !!requestedPlanId,
    });
    const rows = plans.isSuccess ? plans.data.items : [];
    const planView = { ...plans.view, rows };
    const detailPlan = selectedPlan ?? (requestedPlanId === closedRequestedPlanId ? undefined : requested.data);
    const detailNames = usePlanNames(
        workspace.id,
        detailPlan ? [detailPlan.suiteVersionId, detailPlan.environmentVersionId] : [],
        detailPlan?.runtimeIds ?? [],
        signal,
    );
    const closePlanDetail = () => {
        setSelectedPlan(null);
        setClosedRequestedPlanId(requestedPlanId);
    };
    const refreshPlans = async () => {
        const queryKey = ["workspace", workspace.id, "plans"];
        try {
            await cache.invalidateQueries({ queryKey });
        } catch {
            // HTTP failures already render in the table. If invalidation itself failed to start, discard
            // the pre-write rows and let only active queries reread their current filters.
            if (!signal.aborted) await cache.resetQueries({ queryKey });
        }
    };
    const refresh = () =>
        Promise.all([
            refreshPlans(),
            cache.invalidateQueries({ queryKey: ["workspace", workspace.id, "requested-plan", requestedPlanId] }),
        ]);
    const edit = (p: Plan | null) => {
        setPlanOpen(true);
        setEditing(p);
    };
    const archive = (plan: Plan, waitingFrom: HTMLElement) =>
        act(
            async (complete) => {
                await request(base + "/execution-plans/" + plan.id, "DELETE", { revision: plan.revision }, signal);
                complete("Execution plan archived.", () => {
                    const active = document.activeElement;
                    if (active === waitingFrom || active === document.body || active === modalPageFocusFallback())
                        planSection.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
                });
                await refresh();
            },
            { waitingFrom, signal },
        );
    const archiveAction = (plan: Plan) => (
        <ConfirmDialog
            title="Archive execution plan?"
            trigger={
                <IconButton
                    tone="danger"
                    aria-label={tx("归档 / Archive")}
                    tooltip={tx("归档 / Archive")}
                    disabled={busy}
                >
                    <svg aria-hidden="true" width="16" height="16">
                        <use href={`${icons}#archive`} />
                    </svg>
                </IconButton>
            }
            confirmClassName="vq-btn-danger"
            confirmAfterClose
            onConfirm={(button) => {
                if (button) {
                    void archive(plan, button);
                    closePlanDetail();
                }
            }}
        >
            {tx("Archived execution plans can no longer be triggered.")}
        </ConfirmDialog>
    );
    const discussPlan = (plan: Plan) => {
        closePlanDetail();
        const overlap = tx(`Overlap: ${plan.overlapPolicy}`);
        const state = tx(plan.archived ? "归档 / Archived" : "Active plan");
        const details = [
            [tx("Plan ID"), plan.id],
            [tx("Revision"), String(plan.revision)],
            [tx("Status"), state],
            [tx("Overlap policy"), overlap],
        ] as const;
        const fields = [
            [tx("Plan name"), plan.name],
            ...details,
            [tx("Suite version"), plan.suiteVersionId],
            [tx("Environment version"), plan.environmentVersionId],
            [tx("Plan roles"), plan.roleKeys.join(", ")],
            [tx("浏览器 / Browsers"), plan.browsers.join(", ")],
            [tx("执行设备 / Runtimes"), plan.runtimeIds.slice(0, 20).join(", ")],
            [tx("整用例重试 / Case retries"), plan.maxCaseRetries],
            [
                tx("Plan variable keys"),
                Object.keys(plan.variables)
                    .slice(0, 20)
                    .map((key) => Array.from(key).slice(0, 80).join(""))
                    .join(", "),
            ],
        ];
        agentWindow?.open({
            kind: "draft",
            workspaceId: workspace.id,
            title: `${tx("执行计划")} · ${plan.name}`,
            context: {},
            summary: { title: tx("执行计划"), subtitle: plan.name, details },
            prompt: [
                tx(
                    "Review this execution plan and suggest suitable changes. Flag anything " +
                        "that needs more information.",
                ),
                ...fields.map(([label, value]) => `${label}: ${value}`),
            ].join("\n"),
            attachments: [],
        });
    };
    const planActions = (p: Plan, reserveSlots = false) => (
        <>
            {canEdit && (
                <>
                    <RowActionSlot reserve={reserveSlots}>
                        {!p.archived && (
                            <IconButton
                                tone="secondary"
                                aria-label={tx("编辑 / Edit")}
                                tooltip={tx("编辑 / Edit")}
                                disabled={busy}
                                onClick={() => {
                                    closePlanDetail();
                                    edit(p);
                                }}
                            >
                                <svg aria-hidden="true" width="16" height="16">
                                    <use href={`${icons}#edit`} />
                                </svg>
                            </IconButton>
                        )}
                    </RowActionSlot>
                    <RowActionSlot reserve={reserveSlots}>{!p.archived && archiveAction(p)}</RowActionSlot>
                    {agentWindow && (
                        <RowActionSlot reserve={reserveSlots}>
                            {!p.archived && (
                                <IconButton
                                    onClick={() => discussPlan(p)}
                                    aria-label={tx("Discuss with Agent")}
                                    tooltip={tx("Discuss with Agent")}
                                >
                                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
                                        <use href={`${icons}#robot`} />
                                    </svg>
                                </IconButton>
                            )}
                        </RowActionSlot>
                    )}
                </>
            )}
            {canExecute && (
                <>
                    <RowActionSlot reserve={reserveSlots}>
                        {!p.archived && (
                            <IconButton
                                tone="secondary"
                                aria-label={tx("Preview execution matrix")}
                                tooltip={tx("Preview execution matrix")}
                                disabled={busy}
                                onClick={() => {
                                    closePlanDetail();
                                    setPreviewPlan(p);
                                }}
                            >
                                <svg aria-hidden="true" width="16" height="16">
                                    <use href={`${icons}#table`} />
                                </svg>
                            </IconButton>
                        )}
                    </RowActionSlot>
                    <RowActionSlot reserve={reserveSlots}>
                        {!p.archived &&
                            p.enabled !== false &&
                            (pending(p) ? (
                                <ConfirmDialog
                                    title="Retry this trigger?"
                                    trigger={
                                        <IconButton
                                            aria-label={tx("Retry this trigger")}
                                            tooltip={tx("Retry this trigger")}
                                            disabled={busy}
                                        >
                                            <svg aria-hidden="true" width="16" height="16">
                                                <use href={`${icons}#execution`} />
                                            </svg>
                                        </IconButton>
                                    }
                                    confirmAfterClose
                                    onConfirm={(button) => {
                                        if (button) void trigger(p, button);
                                    }}
                                >
                                    {tx(
                                        pending(p)?.revision === p.revision
                                            ? "The last result is unknown. Retry with the original request ID."
                                            : "This plan has changed. Review its current revision before retrying " +
                                                  "with the original request ID.",
                                    )}
                                </ConfirmDialog>
                            ) : (
                                <IconButton
                                    aria-label={tx("触发 / Trigger")}
                                    tooltip={tx("触发 / Trigger")}
                                    disabled={busy}
                                    onClick={(event) => void trigger(p, event.currentTarget)}
                                >
                                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
                                        <use href={`${icons}#execution`} />
                                    </svg>
                                </IconButton>
                            ))}
                    </RowActionSlot>
                </>
            )}
        </>
    );
    const listActions = (canEdit || receipt) && (
        <div className="vq-plan-identity-actions">
            {receipt && (
                <Button tone="secondary" disabled={busy} onClick={() => setReceiptOpen(true)}>
                    {tx("Trigger status")}
                </Button>
            )}
            {canEdit && (
                <Button ref={createPlanTrigger} disabled={busy} onClick={() => edit(null)}>
                    {addIcon}
                    {tx("创建计划 / Create plan")}
                </Button>
            )}
        </div>
    );
    return (
        <div className="vq-plan-workspace">
            <PageLoading pending={plans.isPending || (!!requestedPlanId && requested.isPending)} initialOnly />
            <SettingsTabList
                tabs={[
                    { id: "plans" as const, label: tx("Plan list"), icon: "nav-calendar" },
                    ...(canManageAccounts
                        ? [
                              { id: "accounts" as const, label: tx("Service accounts"), icon: "account" },
                              { id: "tokens" as const, label: tx("Service tokens"), icon: "key" },
                          ]
                        : []),
                ]}
                selected={tab}
                prefix="execution-management"
                activate={setTab}
                label={tx("执行计划")}
                variant="icons"
            />
            <SettingsPanel tab="plans" selected={tab} prefix="execution-management">
                <section ref={planSection} className="vq-plan-section" aria-label={tx("Plan list")}>
                    {error && <p role="alert">{tx(error)}</p>}
                    {!plans.isPending && requestedPlanId && requested.isPending && (
                        <Spinner label={tx("加载计划 / Loading plans…")} size="compact" />
                    )}
                    {requested.error && <p role="alert">{tx(requested.error.message)}</p>}
                    {!canEdit && !canExecute && (
                        <p>{tx("Your role or the archived Workspace allows read-only plan access.")}</p>
                    )}
                    <DataTable
                        actions={listActions}
                        label={tx("Plan list")}
                        view={planView}
                        searchLabel={tx("Search execution plans")}
                        busy={busy || plans.isFetching || plans.isError}
                        exportAllowed={canExportWorkspaceTable(workspace)}
                        beforeDownload={
                            <TableFilters
                                filters={[
                                    {
                                        label: tx("Status"),
                                        value: planStatus,
                                        choices: [
                                            ["", tx("Table show all")],
                                            ["active", tx("Active plan")],
                                            ["archived", tx("归档 / Archived")],
                                        ],
                                        onChange: setPlanStatus,
                                    },
                                    {
                                        label: tx("Overlap policy"),
                                        value: planOverlap,
                                        choices: [
                                            ["", tx("Table show all")],
                                            ...OVERLAP_POLICIES.map(
                                                (value) => [value, tx(`Overlap: ${value}`)] as const,
                                            ),
                                        ],
                                        onChange: setPlanOverlap,
                                    },
                                ]}
                                onReset={() => {
                                    setPlanStatus("");
                                    setPlanOverlap("");
                                    planView.setSearch("");
                                }}
                            />
                        }
                        exportColumns={[
                            { label: tx("Plan name"), value: ({ name }) => name },
                            {
                                label: tx("Overlap policy"),
                                value: ({ overlapPolicy }) => tx(`Overlap: ${overlapPolicy}`),
                            },
                            { label: tx("Revision"), value: ({ revision }) => revision },
                            {
                                label: tx("Status"),
                                value: ({ archived }) => tx(archived ? "归档 / Archived" : "Active plan"),
                            },
                        ]}
                    >
                        <TableViewport as="section" aria-label={tx("Plan list")} tabIndex={0}>
                            <Table className="vq-plan-table" aria-label={tx("Plan list")}>
                                <colgroup>
                                    <col />
                                    <col />
                                    <col />
                                    <col />
                                    <col className="vq-plan-actions-column" />
                                </colgroup>
                                <thead>
                                    <tr>
                                        <th scope="col">{tx("Plan name")}</th>
                                        <th scope="col" className="vq-table-compact">
                                            {tx("Overlap policy")}
                                        </th>
                                        <th scope="col" className="vq-table-center vq-plan-numeric vq-table-compact">
                                            {tx("Revision")}
                                        </th>
                                        <th scope="col" className="vq-table-center vq-table-compact">
                                            {tx("Status")}
                                        </th>
                                        <TableActionHeader scope="col" />
                                    </tr>
                                </thead>
                                <TableBody
                                    columns={5}
                                    loading={plans.isFetching && !rows.length}
                                    loadingLabel={tx("加载计划 / Loading plans…")}
                                >
                                    {!planView.rows.length && (
                                        <tr>
                                            <TableStateCell colSpan={5}>
                                                {plans.error ? (
                                                    <ErrorState
                                                        error={plans.error}
                                                        retry={() => void plans.refetch()}
                                                    />
                                                ) : (
                                                    tx(
                                                        planView.search || planStatus || planOverlap
                                                            ? "No matching execution plans."
                                                            : "No execution plans yet.",
                                                    )
                                                )}
                                            </TableStateCell>
                                        </tr>
                                    )}
                                    {planView.rows.map((p) => (
                                        <tr key={p.id}>
                                            <th scope="row">{p.name}</th>
                                            <td>{tx(`Overlap: ${p.overlapPolicy}`)}</td>
                                            <td className="vq-plan-numeric">{p.revision}</td>
                                            <td>
                                                <StatusTag tone={p.archived ? "neutral" : "success"}>
                                                    {tx(p.archived ? "归档 / Archived" : "Active plan")}
                                                </StatusTag>
                                            </td>
                                            <TableActionCell>
                                                <RowActions>
                                                    <IconButton
                                                        aria-label={tx("View plan")}
                                                        tooltip={tx("View plan")}
                                                        onClick={() => setSelectedPlan(p)}
                                                    >
                                                        <svg aria-hidden="true" width="16" height="16">
                                                            <use href={`${icons}#view`} />
                                                        </svg>
                                                    </IconButton>
                                                    {planActions(p, true)}
                                                </RowActions>
                                            </TableActionCell>
                                        </tr>
                                    ))}
                                </TableBody>
                            </Table>
                        </TableViewport>
                    </DataTable>
                </section>
                <Sheet
                    open={!!detailPlan}
                    onOpenChange={(open) => !open && closePlanDetail()}
                    title={detailPlan?.name ?? tx("View plan")}
                    description={tx("Review the resources and execution settings used by this plan.")}
                    resizable
                >
                    {detailPlan && (
                        <div className="vq-plan-section">
                            <DetailTable
                                label={tx("View plan")}
                                fields={[
                                    {
                                        label: tx("Status"),
                                        value: (
                                            <StatusTag tone={detailPlan.archived ? "neutral" : "success"}>
                                                {tx(detailPlan.archived ? "归档 / Archived" : "Active plan")}
                                            </StatusTag>
                                        ),
                                    },
                                    {
                                        label: tx("Plan name"),
                                        value: <PlanReference id={detailPlan.id} name={detailPlan.name} />,
                                    },
                                    { label: tx("Revision"), value: detailPlan.revision },
                                    {
                                        label: tx("Suite version"),
                                        value: (
                                            <PlanReference
                                                id={detailPlan.suiteVersionId}
                                                name={
                                                    detailNames.versions.get(detailPlan.suiteVersionId) ??
                                                    tx("Version unavailable")
                                                }
                                            />
                                        ),
                                    },
                                    {
                                        label: tx("Environment version"),
                                        value: (
                                            <PlanReference
                                                id={detailPlan.environmentVersionId}
                                                name={
                                                    detailNames.versions.get(detailPlan.environmentVersionId) ??
                                                    tx("Version unavailable")
                                                }
                                            />
                                        ),
                                    },
                                    { label: tx("Plan roles"), value: detailPlan.roleKeys.join(", ") },
                                    { label: tx("浏览器 / Browsers"), value: detailPlan.browsers.join(", ") },
                                    {
                                        label: tx("执行设备 / Runtimes"),
                                        value: (
                                            <div className="vq-plan-device-ids">
                                                {detailPlan.runtimeIds.map((id) => (
                                                    <PlanReference
                                                        key={id}
                                                        id={id}
                                                        name={detailNames.runtimes.get(id) ?? tx("Device unavailable")}
                                                    />
                                                ))}
                                            </div>
                                        ),
                                    },
                                    { label: tx("Overlap policy"), value: tx(`Overlap: ${detailPlan.overlapPolicy}`) },
                                    { label: tx("整用例重试 / Case retries"), value: detailPlan.maxCaseRetries },
                                ]}
                            />
                            <SourceEditor
                                label={tx("Plan variables")}
                                value={JSON.stringify(detailPlan.variables, null, 2)}
                                readOnly
                                compact
                                automaticTabNavigation
                            />
                            {!detailPlan.archived && (canEdit || canExecute) && (
                                <DialogActions>
                                    <RowActions>{planActions(detailPlan)}</RowActions>
                                </DialogActions>
                            )}
                        </div>
                    )}
                </Sheet>
                {selection && canExecute && (
                    <PlanStepFiles
                        key={canEdit ? "editable" : "defaults"}
                        canPreview={canPreviewStepFiles(workspace)}
                        returnFocus={selection.trigger}
                        workspaceId={workspace.id}
                        signal={signal}
                        files={selection.files}
                        canEdit={canEdit}
                        busy={busy}
                        close={closeSelection}
                        submit={(from, files) => void trigger(selection.plan, from, files)}
                    />
                )}
                <PlanMatrixDialog
                    workspaceId={workspace.id}
                    plan={canExecute ? previewPlan : null}
                    signal={signal}
                    close={() => setPreviewPlan(null)}
                />
                {receipt && (
                    <FormDialog
                        open={receiptOpen}
                        onOpenChange={setReceiptOpen}
                        title={tx("Trigger status")}
                        description={tx("Check the result of this plan trigger.")}
                        busy={busy}
                        size="large"
                    >
                        {status.isPending && <Spinner label={tx("Trigger status")} />}
                        {status.error && <p role="alert">{tx(status.error.message)}</p>}
                        <DetailTable
                            label={tx("Trigger status")}
                            fields={[
                                {
                                    label: tx("Run ID"),
                                    identifier: true,
                                    value: <code>{receipt.runId}</code>,
                                },
                                { label: tx("Status"), value: tx(`Decision: ${receipt.decision}`) },
                                ...(status.data
                                    ? [
                                          { label: tx("Run state"), value: tx(`Run state: ${status.data.state}`) },
                                          ...(status.data.outcome
                                              ? [
                                                    {
                                                        label: tx("Result"),
                                                        value: tx(`Run outcome: ${status.data.outcome}`),
                                                    },
                                                ]
                                              : []),
                                          { label: tx("Source"), value: tx(`Run source: ${status.data.source}`) },
                                          ...(status.data.reasonCode
                                              ? [
                                                    {
                                                        label: tx("Reason code"),
                                                        value: <code>{status.data.reasonCode}</code>,
                                                    },
                                                ]
                                              : []),
                                      ]
                                    : []),
                            ]}
                        />
                        <DialogActions>
                            {canExecute && status.data && status.data.state !== "FINISHED" && (
                                <ConfirmDialog
                                    title="Cancel this run?"
                                    trigger={
                                        <Button tone="danger" disabled={busy}>
                                            {tx("取消运行 / Cancel Run")}
                                        </Button>
                                    }
                                    confirmClassName="vq-btn-danger"
                                    confirmAfterClose
                                    onConfirm={(button) =>
                                        button &&
                                        void act(
                                            async (complete) => {
                                                await request(
                                                    base + "/runs/" + receipt.runId + "/cancel",
                                                    "POST",
                                                    { reason: "Cancelled from execution plans" },
                                                    signal,
                                                );
                                                // The refreshed run may no longer have a cancel button.
                                                complete("Run cancellation requested.", () => {
                                                    reportLink.current?.focus({ preventScroll: true });
                                                });
                                                await status.refetch();
                                            },
                                            { waitingFrom: button, signal },
                                        )
                                    }
                                >
                                    {tx("A running test will stop when the execution device processes the request.")}
                                </ConfirmDialog>
                            )}
                            <Link
                                ref={reportLink}
                                className="vq-btn vq-btn-secondary"
                                to={`/reports?runId=${receipt.runId}&workspaceId=${workspace.id}`}
                            >
                                {tx("运行报告 / Run report")}
                            </Link>
                        </DialogActions>
                    </FormDialog>
                )}
                {canEdit && (
                    <Sheet
                        open={planOpen}
                        resizable
                        fallbackFocus={createPlanTrigger}
                        onOpenChange={(open) => !busy && setPlanOpen(open)}
                        title={editing ? tx("编辑计划 / Edit plan") : tx("创建计划 / Create plan")}
                    >
                        {planOpen && (
                            <PlanEditor
                                key={editing?.id}
                                editing={editing}
                                workspace={workspace}
                                signal={signal}
                                busy={busy}
                                act={act}
                                refresh={refresh}
                                close={() => setPlanOpen(false)}
                            />
                        )}
                    </Sheet>
                )}
            </SettingsPanel>
            {canManageAccounts && (
                <ServiceAccounts
                    key={String(canIssueExecution)}
                    canIssueExecution={canIssueExecution}
                    workspace={workspace}
                    signal={signal}
                    tab={tab}
                    activate={setTab}
                    prefix="execution-management"
                />
            )}
        </div>
    );
}
