import { useLocalSort } from "../../components/table-sort";
import { UuidText } from "@veriq/ui";
import { PageLoading } from "../../components/PageLoading";
import { Spinner } from "../../components/Spinner";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { StatusTag } from "../../components/StatusTag";
import { RowActions, RowActionSlot, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { useAgentWindow } from "../agent/agent-window";
import { Checkbox, DialogActions } from "@veriq/ui";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspaces/workspace-access";
import { pageQueryString, type Page, type PageQuery } from "../../lib/page-query";
import { useCollectionPage, useSelectedOptions } from "../../components/collection-page";
/**
 * The execution plans page manages published asset selections and restricted automation identities for the lifetime
 * of the current employee and space; switching identity or space unmounts every form and one-time token, and the
 * query cache stores only secret-free plan and token metadata.
 */
import { tx, useAppLocale } from "../../i18n/locale";
import { useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { validateSchema, type PlatformComponents } from "@veriq/contracts";
import { Auth } from "../accounts/auth-context";
import { inheritAgentFormSignal, request } from "../../transport/api";
import { runtimeApi, type Runtime } from "../runtimes/adapters";
import { type Workspace } from "../workspaces/adapters";
import { IconButton, Button } from "../../components/Button";
import { FormDialog } from "../../components/FormDialog";
import { Sheet } from "../../components/Sheet";
import { OneTimeTokenField } from "../../components/OneTimeTokenField";
import { DetailTable } from "../../components/DetailTable";
import { SourceEditor } from "../../components/SourceEditor";
import { PagedSearchCombobox, usePagedOptions } from "../../components/PagedSearchCombobox";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { Field } from "../../components/Field";
import { FilterMultiSelect } from "../../components/CollectionFilterFields";
import { nonBlankTextPattern, parseInputJson } from "../../components/inline-form-validation";
import { Select, SelectItem } from "../../components/Select";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { useAction } from "../../components/ui";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { TableFilters } from "../../components/TableFilters";
import { Tooltip } from "../../components/Tooltip";
import { CloudResourceAdapter } from "../resources/adapters";
import { PlanMatrixDialog } from "./PlanMatrixDialog";
import icons from "../../styles/admin-icons.svg?no-inline";
import "./execution-plans.css";
type S = PlatformComponents["schemas"];
type Plan = S["ExecutionPlanDTO"];
type Write = S["ExecutionPlanWrite"];
type ServiceTab = "accounts" | "tokens";

// The trigger API's receipt says how this submission was handled; the result wording does not misreport enqueue,
// reuse, or skip as actual execution completion.
const TRIGGER_MESSAGES = {
    ENQUEUED: "Run enqueued.",
    REUSED: "Existing run reused.",
    SKIPPED: "Run trigger skipped.",
} satisfies Record<S["TriggerReceipt"]["decision"], string>;

const TOKEN_PURPOSES = ["EXECUTION", "MAINTENANCE", "RUNTIME_ENROLLMENT"] as const;
const TOKEN_STATUSES = ["ISSUED", "CONSUMED", "REVOKED"] as const;
const OVERLAP_POLICIES = ["QUEUE", "SKIP", "REJECT"] as const;
const PLAN_BROWSERS = [
    ["chromium", "chromium"],
    ["firefox", "firefox"],
    ["webkit", "webkit"],
] as const;
const maxPlanDevices = 20;
const maxTokenPlans = 50;
const addIcon = (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
        <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
);
const emptyPlanErrors = {
    suite: false,
    environment: false,
    roles: false,
    variables: false,
    browsers: false,
    runtimes: false,
};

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
        if (workspace.archived || !hasWorkspacePermission(workspace, "manage_workspace")) return null;
        return <PlanTokenForm key={user.id + selected} workspaceId={workspace.id} signal={signal} />;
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
 * The resource version selector pages resources and published versions separately; when the selected resource
 * changes it clears the version immediately, and only immutable versions returned by the server can be written to
 * the form. When editing an old plan, it keeps the explicit version ID instead of silently substituting the latest.
 */
function VersionSelector({
    workspace,
    kind,
    value,
    invalid,
    onChange,
    signal,
}: {
    workspace: string;
    kind: "SUITE" | "ENVIRONMENT";
    value: string;
    invalid: boolean;
    onChange: (value: string) => void;
    signal: AbortSignal;
}) {
    useAppLocale();
    const row = useRef<HTMLDivElement>(null);
    const adapter = useMemo(() => new CloudResourceAdapter(workspace), [workspace]);
    const [resourceChoice, setResourceChoice] = useState<string>();
    const pinned = useQuery({
        queryKey: ["workspace", workspace, "pinned-version", value],
        queryFn: ({ signal: q }) => adapter.versionOption(value, AbortSignal.any([signal, q])),
        enabled: !!value,
    });
    const selectedVersion = pinned.data?.kind === kind ? pinned.data : undefined;
    const resource = resourceChoice ?? selectedVersion?.resourceId ?? "";
    const isSuite = kind === "SUITE";
    const resourceId = `plan-${kind.toLowerCase()}-resource`;
    const versionId = `plan-${kind.toLowerCase()}-version`;
    const resourceLabel = tx(isSuite ? "套件 / Suite" : "环境 / Environment");
    const versionLabel = tx(isSuite ? "Suite version" : "Environment version");
    const resourcePrompt = tx("选择资源 / Select resource");
    const versionPrompt = tx("选择已发布版本 / Select published version");
    const versionInvalid = invalid && !value;
    return (
        <div className="vq-plan-version-row" ref={row}>
            <Field
                label={resourceLabel}
                hint={tx("Choose a resource to see its versions.")}
                htmlFor={resourceId}
                invalid={versionInvalid && !resource}
                required
            >
                <PagedSearchCombobox
                    id={resourceId}
                    portal
                    required
                    queryKey={["workspace", workspace, "plan-resources", kind]}
                    read={(params, q) => adapter.list({ ...params, kind, excludeStatus: "ARCHIVED" }, q)}
                    readSelected={adapter.resource}
                    signal={signal}
                    value={resource}
                    rowId={(row) => row.id}
                    rowLabel={(row) => row.name}
                    rowTooltip={(row) => `${row.name} · ${row.key}`}
                    placeholder={resourcePrompt}
                    fallbackLabel={resource || resourcePrompt}
                    toggleLabel={resourceLabel}
                    loadingLabel={tx("Loading resources…")}
                    emptyLabel={tx("No resources available.")}
                    emptyOption={resource ? { label: resourcePrompt, when: "unfiltered-with-results" } : undefined}
                    onChange={(id) => {
                        if (id === resource) return;
                        setResourceChoice(id);
                        onChange("");
                    }}
                />
            </Field>
            <Field
                label={versionLabel}
                hint={tx("Use a published version.")}
                htmlFor={versionId}
                invalid={versionInvalid}
                required
            >
                <PagedSearchCombobox<S["ResourceVersionOptionDTO"]>
                    key={resource}
                    id={versionId}
                    portal
                    minPopupWidth={360}
                    popupBoundary={row}
                    singleLineOptions
                    queryKey={["workspace", workspace, "plan-versions", resource]}
                    read={(params, q) => adapter.versionOptions({ ...params, kind, resourceId: resource }, q)}
                    signal={signal}
                    value={value}
                    disabled={!resource}
                    enabled={!!resource}
                    required
                    rowId={(row) => row.id}
                    rowLabel={(row) => `v${row.versionNo}`}
                    rowColumns={(row) => [`v${row.versionNo}`, row.id]}
                    rowTooltip={(row) => `v${row.versionNo} · ${row.id}`}
                    placeholder={versionPrompt}
                    toggleLabel={versionLabel}
                    loadingLabel={tx("Loading versions…")}
                    fallbackLabel={selectedVersion ? `v${selectedVersion.versionNo}` : value || versionPrompt}
                    emptyLabel={tx("No published versions available.")}
                    emptyOption={value ? { label: versionPrompt, when: "unfiltered-with-results" } : undefined}
                    onChange={(id) => {
                        setResourceChoice(resource);
                        onChange(id);
                    }}
                />
            </Field>
            {pinned.error && <p role="alert">{pinned.error.message}</p>}
        </div>
    );
}

function readPlanPage(
    workspaceId: string,
    params: PageQuery & { archived?: boolean; overlapPolicy?: string },
    signal: AbortSignal,
) {
    return request<Page<Plan>>(
        `/workspaces/${workspaceId}/execution-plans${pageQueryString(params)}`,
        "GET",
        undefined,
        signal,
    );
}

async function* readPlanPages(workspaceId: string, signal: AbortSignal, archived?: boolean) {
    let page = 1;
    let totalPages: number;
    do {
        const result = await readPlanPage(workspaceId, { page, size: 100, archived }, signal);
        yield result.items;
        totalPages = result.totalPages;
        page += 1;
    } while (page <= totalPages);
}

function usePlanList(
    workspaceId: string,
    signal: AbortSignal,
    { archived, overlapPolicy, enabled = true }: { archived?: boolean; overlapPolicy?: string; enabled?: boolean } = {},
) {
    return useCollectionPage({
        sorting: {
            table: "plans",
            fields: {
                revision: tx("Revision"),
                archived: tx("Status"),
                policy: tx("Overlap policy"),
                createdAt: tx("Created"),
            },
        },
        queryKey: ["workspace", workspaceId, "plans", archived, overlapPolicy],
        queryFn: ({ pageParam, signal: qs }) =>
            readPlanPage(workspaceId, { ...pageParam, archived, overlapPolicy }, AbortSignal.any([signal, qs])),
        enabled,
    });
}

/**
 * Present a required choice group and associate its hint and validation.
 */
function RequiredChoices({
    label,
    hint,
    invalid,
    clearError,
    disabled,
    children,
}: {
    label: string;
    hint: string;
    invalid: boolean;
    clearError: () => void;
    disabled?: boolean;
    children: ReactNode;
}) {
    const hintId = useId();
    return (
        <fieldset
            className="vq-plan-required-choices"
            aria-describedby={hintId}
            aria-invalid={invalid || undefined}
            onFocus={clearError}
            disabled={disabled}
        >
            <legend>
                <span className="vq-field-label">
                    <span className="vq-field-required" aria-hidden="true">
                        *
                    </span>
                    {label}
                </span>
            </legend>
            {children}
            <small id={hintId} className="vq-field-hint">
                {hint}
            </small>
        </fieldset>
    );
}

function PlanDeviceTable({
    devices,
    selected,
    onChange,
    loading,
    disabled,
    error,
}: {
    devices: readonly Runtime[];
    selected: readonly string[];
    onChange: (ids: string[]) => void;
    loading: boolean;
    disabled: boolean;
    error?: string;
}) {
    const label = tx("执行设备 / Runtimes");
    const rows = new Map(devices.map((device) => [device.id, device]));
    const missing = selected.filter((id) => !rows.has(id));
    const ids = [...rows.keys(), ...missing];
    const local = useLocalSort("planDevices", ids, { trust: (id) => rows.get(id)?.trustStatus });
    const allSelected = ids.length > 0 && ids.length === selected.length;
    const selectionTooLarge = !allSelected && ids.length > maxPlanDevices;
    const limitHintId = useId();

    return (
        <>
            <DataTable label={label}>
                <TableViewport as="section" aria-label={label} tabIndex={0} pinEdges={false}>
                    <Table aria-label={label} numberRows={false}>
                        <thead>
                            <tr>
                                <th scope="col" className="vq-plan-choice-selection">
                                    <Checkbox
                                        ref={(input) => {
                                            if (input) input.indeterminate = selected.length > 0 && !allSelected;
                                        }}
                                        aria-label={tx("Select all execution devices")}
                                        aria-describedby={selectionTooLarge ? limitHintId : undefined}
                                        checked={allSelected}
                                        disabled={disabled || loading || !!error || !ids.length || selectionTooLarge}
                                        onChange={(event) => onChange(event.target.checked ? ids : [])}
                                    />
                                </th>
                                <th scope="col">{tx("Execution device name")}</th>
                                <th scope="col">{tx("Execution device description")}</th>
                                {local.header("trust", tx("Device trust"))}
                            </tr>
                        </thead>
                        <TableBody columns={4} loading={loading} loadingLabel={label}>
                            {error && (
                                <tr>
                                    <TableStateCell colSpan={4}>
                                        <span role="alert">{error}</span>
                                    </TableStateCell>
                                </tr>
                            )}
                            {!ids.length && !error && (
                                <tr>
                                    <TableStateCell colSpan={4}>
                                        {tx("No registered Runtimes in this Workspace.")}
                                    </TableStateCell>
                                </tr>
                            )}
                            {local.ordered.map((id) => {
                                const device = rows.get(id);
                                const [name, ...description] = (device?.name ?? id).split(/\s*·\s*/);
                                const checked = selected.includes(id);
                                return (
                                    <tr key={id}>
                                        <td className="vq-plan-choice-selection">
                                            <Checkbox
                                                aria-label={tx("Select execution device {{name}}", {
                                                    name: device?.name ?? id,
                                                })}
                                                checked={checked}
                                                disabled={disabled || (!checked && selected.length >= maxPlanDevices)}
                                                onChange={(event) =>
                                                    onChange(
                                                        event.target.checked
                                                            ? [...selected, id]
                                                            : selected.filter((value) => value !== id),
                                                    )
                                                }
                                            />
                                        </td>
                                        <td data-vq-identifier={!device?.name || undefined}>
                                            {device?.name ? name : <UuidText>{id}</UuidText>}
                                        </td>
                                        <td>{description.join(" · ")}</td>
                                        <td>{device && tx(`Trust: ${device.trustStatus}`)}</td>
                                    </tr>
                                );
                            })}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {selectionTooLarge && (
                <small className="vq-field-hint" id={limitHintId}>
                    {tx("A plan can include up to {{count}} execution devices.", { count: maxPlanDevices })}
                </small>
            )}
        </>
    );
}

function AuthorizedPlanTable({
    plans,
    selected,
    onChange,
    loading,
    disabled,
    error,
}: {
    plans: readonly Plan[];
    selected: readonly string[];
    onChange: (ids: string[]) => void;
    loading: boolean;
    disabled: boolean;
    error?: string;
}) {
    const label = tx("授权计划 / Allowed plans");
    const allChecked = plans.length > 0 && plans.length === selected.length;
    const overLimit = plans.length > maxTokenPlans;
    const limitHintId = useId();
    return (
        <>
            <DataTable label={label}>
                <TableViewport as="section" aria-label={label} tabIndex={0} pinEdges={false}>
                    <Table aria-label={label} numberRows={false}>
                        <thead>
                            <tr>
                                <th scope="col" className="vq-plan-choice-selection">
                                    <Checkbox
                                        ref={(input) => {
                                            if (input) input.indeterminate = selected.length > 0 && !allChecked;
                                        }}
                                        aria-label={tx("Select all execution plans")}
                                        aria-describedby={overLimit ? limitHintId : undefined}
                                        checked={allChecked}
                                        disabled={disabled || loading || !!error || !plans.length || overLimit}
                                        onChange={(event) =>
                                            onChange(event.target.checked ? plans.map(({ id }) => id) : [])
                                        }
                                    />
                                </th>
                                <th scope="col">{tx("Plan name")}</th>
                            </tr>
                        </thead>
                        <TableBody columns={2} loading={loading} loadingLabel={label}>
                            {error && (
                                <tr>
                                    <TableStateCell colSpan={2}>
                                        <span role="alert">{error}</span>
                                    </TableStateCell>
                                </tr>
                            )}
                            {!plans.length && !error && (
                                <tr>
                                    <TableStateCell colSpan={2}>{tx("No active execution plans.")}</TableStateCell>
                                </tr>
                            )}
                            {plans.map(({ id, name }) => {
                                const checked = selected.includes(id);
                                return (
                                    <tr key={id}>
                                        <td className="vq-plan-choice-selection">
                                            <Checkbox
                                                aria-label={name}
                                                checked={checked}
                                                disabled={disabled || (!checked && selected.length >= maxTokenPlans)}
                                                onChange={(event) =>
                                                    onChange(
                                                        event.target.checked
                                                            ? [...selected, id]
                                                            : selected.filter((value) => value !== id),
                                                    )
                                                }
                                            />
                                        </td>
                                        <td>{name}</td>
                                    </tr>
                                );
                            })}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {overLimit && (
                <small className="vq-field-hint" id={limitHintId}>
                    {tx("A token can include up to {{count}} execution plans.", { count: maxTokenPlans })}
                </small>
            )}
        </>
    );
}

/**
 * The Agent card reuses the account and token panels with the token purpose fixed to execution.
 */
function PlanTokenForm({ workspaceId, signal }: { workspaceId: string; signal: AbortSignal }) {
    const [tab, setTab] = useState<ServiceTab>("accounts");
    const prefix = useId();
    return (
        <div className="vq-plan-workspace">
            <SettingsTabList
                tabs={[
                    { id: "accounts", label: tx("CI service accounts tab") },
                    { id: "tokens", label: tx("Plan tokens") },
                ]}
                selected={tab}
                prefix={prefix}
                activate={setTab}
                label={tx("Plan tokens")}
                className="vq-settings-tabs"
            />
            <ServiceAccounts
                workspace={workspaceId}
                signal={signal}
                tab={tab}
                activate={setTab}
                prefix={prefix}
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
    const canEdit = !workspace.archived && hasWorkspacePermission(workspace, "edit");
    const canExecute = !workspace.archived && hasWorkspacePermission(workspace, "execute");
    const [tab, setTab] = useState<"plans" | ServiceTab>("plans");
    const [planOpen, setPlanOpen] = useState(false);
    const [previewPlan, setPreviewPlan] = useState<Plan | null>(null);
    const [selectedPlan, setSelectedPlan] = useState<Plan | null>(null);
    const [closedRequestedPlanId, setClosedRequestedPlanId] = useState("");
    const [receiptOpen, setReceiptOpen] = useState(false);
    const [planErrors, setPlanErrors] = useState(emptyPlanErrors);
    const [planStatus, setPlanStatus] = useState("");
    const [planOverlap, setPlanOverlap] = useState("");
    const createPlanTrigger = useRef<HTMLButtonElement>(null);
    const clearPlanError = (key: keyof typeof emptyPlanErrors) =>
        setPlanErrors((current) => (current[key] ? { ...current, [key]: false } : current));
    const canManageAccounts = !workspace.archived && hasWorkspacePermission(workspace, "manage_workspace");
    const [editing, setEditing] = useState<Plan | null>(null),
        [name, setName] = useState(""),
        [suite, setSuite] = useState(""),
        [environment, setEnvironment] = useState(""),
        [roles, setRoles] = useState("reader"),
        [variables, setVariables] = useState("{}"),
        [browsers, setBrowsers] = useState<string[]>(["chromium"]),
        [runtimeIds, setRuntimeIds] = useState<string[]>([]),
        [policy, setPolicy] = useState<Write["overlapPolicy"]>("QUEUE"),
        [retries, setRetries] = useState("0"),
        [receipt, setReceipt] = useState<S["TriggerReceipt"] | null>(null);
    const missingVersions = { suite: !suite, environment: !environment };
    const triggerKey = useRef<{ plan: string; key: string }>();
    const plans = usePlanList(workspace.id, signal, {
        archived: planStatus ? planStatus === "archived" : undefined,
        overlapPolicy: planOverlap || undefined,
    });
    const runtimes = useQuery({
        queryKey: ["workspace", workspace.id, "plan-runtimes"],
        queryFn: ({ signal: querySignal }) => runtimeApi.listAll(workspace.id, AbortSignal.any([signal, querySignal])),
        enabled: planOpen,
    });
    const status = useQuery({
        queryKey: ["workspace", workspace.id, "plan-status", receipt?.runId],
        queryFn: ({ signal: q }) =>
            request<S["RunDTO"]>(base + "/runs/" + receipt!.runId, "GET", undefined, AbortSignal.any([signal, q])),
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
    const rows = plans.data?.items ?? [];
    const planView = { ...plans.view, rows };
    const detailPlan = selectedPlan ?? (requestedPlanId === closedRequestedPlanId ? undefined : requested.data);
    const closePlanDetail = () => {
        setSelectedPlan(null);
        setClosedRequestedPlanId(requestedPlanId);
    };
    const refresh = () =>
        Promise.all([
            cache.invalidateQueries({ queryKey: ["workspace", workspace.id, "plans"] }),
            cache.invalidateQueries({ queryKey: ["workspace", workspace.id, "requested-plan", requestedPlanId] }),
        ]);
    const edit = (p: Plan | null) => {
        setPlanOpen(true);
        setPlanErrors(emptyPlanErrors);
        setEditing(p);
        setName(p?.name ?? "");
        setSuite(p?.suiteVersionId ?? "");
        setEnvironment(p?.environmentVersionId ?? "");
        setRoles(p?.roleKeys.join(", ") ?? "reader");
        setVariables(JSON.stringify(p?.variables ?? {}, null, 4));
        setBrowsers(p?.browsers ?? ["chromium"]);
        setRuntimeIds(p?.runtimeIds ?? []);
        setPolicy(p?.overlapPolicy ?? "QUEUE");
        setRetries(String(p?.maxCaseRetries ?? 0));
    };
    const archive = (plan: Plan, waitingFrom: HTMLElement) =>
        act(
            async (complete) => {
                await request(base + "/execution-plans/" + plan.id, "DELETE", { revision: plan.revision }, signal);
                complete("Execution plan archived.");
                await refresh();
            },
            { waitingFrom, signal },
        );
    const trigger = (plan: Plan, waitingFrom: HTMLElement) =>
        act(
            async (complete) => {
                // Requests for the same plan keep using the original idempotency key after a network failure;
                // the key for this operation is cleared only when the control service returns a valid receipt.
                if (triggerKey.current?.plan !== plan.id)
                    triggerKey.current = { plan: plan.id, key: crypto.randomUUID() };
                const result = await request<S["TriggerReceipt"]>(
                    base + "/execution-plans/" + plan.id + "/trigger",
                    "POST",
                    {},
                    signal,
                    { "Idempotency-Key": triggerKey.current.key },
                );
                if (!signal.aborted) {
                    setReceipt(result);
                    triggerKey.current = undefined;
                    complete(TRIGGER_MESSAGES[result.decision], () => {
                        closePlanDetail();
                        setReceiptOpen(true);
                    });
                }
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
                    "Review this execution plan and suggest suitable changes. Flag anything that needs more information.",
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
                        {!p.archived && (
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
                        )}
                    </RowActionSlot>
                </>
            )}
        </>
    );
    return (
        <div className="vq-plan-workspace">
            <PageLoading pending={plans.isPending || (!!requestedPlanId && requested.isPending)} initialOnly />
            <SettingsTabList
                tabs={[
                    { id: "plans" as const, label: tx("Plan list") },
                    ...(canManageAccounts
                        ? [
                              { id: "accounts" as const, label: tx("Service accounts") },
                              { id: "tokens" as const, label: tx("Service tokens") },
                          ]
                        : []),
                ]}
                selected={tab}
                prefix="execution-management"
                activate={setTab}
                label={tx("执行计划")}
                className="vq-settings-tabs"
            />
            <SettingsPanel tab="plans" selected={tab} prefix="execution-management">
                <section className="vq-plan-section" aria-label={tx("Plan list")}>
                    {(canEdit || receipt) && (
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
                    )}
                    {(error || plans.error) && <p role="alert">{tx(error || plans.error?.message || "")}</p>}
                    {!plans.isPending && requestedPlanId && requested.isPending && (
                        <Spinner label={tx("加载计划 / Loading plans…")} size="compact" />
                    )}
                    {requested.error && <p role="alert">{tx(requested.error.message)}</p>}
                    {!canEdit && <p>{tx("Your role or the archived Workspace allows read-only plan access.")}</p>}
                    {!plans.isError && (
                        <DataTable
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
                            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard scroll entry. */}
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
                                            <th scope="col" className="vq-plan-numeric vq-table-compact">
                                                {tx("Revision")}
                                            </th>
                                            <th scope="col" className="vq-table-compact">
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
                                                    {tx(
                                                        planView.search || planStatus || planOverlap
                                                            ? "No matching execution plans."
                                                            : "No execution plans yet.",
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
                    )}
                </section>
                <FormDialog
                    open={!!detailPlan}
                    onOpenChange={(open) => !open && closePlanDetail()}
                    title={detailPlan?.name ?? tx("View plan")}
                    description={tx("Review the resources and execution settings used by this plan.")}
                    size="large"
                >
                    {detailPlan && (
                        <>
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
                                        label: tx("Plan ID"),
                                        identifier: true,
                                        value: <code>{detailPlan.id}</code>,
                                    },
                                    { label: tx("Revision"), value: detailPlan.revision },
                                    {
                                        label: tx("Suite version"),
                                        identifier: true,
                                        value: <code>{detailPlan.suiteVersionId}</code>,
                                    },
                                    {
                                        label: tx("Environment version"),
                                        identifier: true,
                                        value: <code>{detailPlan.environmentVersionId}</code>,
                                    },
                                    { label: tx("Plan roles"), value: detailPlan.roleKeys.join(", ") },
                                    { label: tx("浏览器 / Browsers"), value: detailPlan.browsers.join(", ") },
                                    {
                                        label: tx("执行设备 / Runtimes"),
                                        value: (
                                            <div className="vq-plan-device-ids">
                                                {detailPlan.runtimeIds.map((id) => (
                                                    <UuidText key={id}>{id}</UuidText>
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
                        </>
                    )}
                </FormDialog>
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
                                                complete("Run cancellation requested.");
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
                        size="narrow"
                        resizable
                        fallbackFocus={createPlanTrigger}
                        onOpenChange={(open) => !busy && setPlanOpen(open)}
                        title={editing ? tx("编辑计划 / Edit plan") : tx("创建计划 / Create plan")}
                    >
                        <form
                            className="vq-plan-section vq-plan-editor"
                            aria-label={tx("Execution plan form")}
                            onInvalid={() => setPlanErrors((current) => ({ ...current, ...missingVersions }))}
                            onSubmit={(e) => {
                                e.preventDefault();
                                const roleKeys = roles
                                    .split(",")
                                    .map((role) => role.trim())
                                    .filter(Boolean);
                                const parsedVariables = parseInputJson(variables);
                                const invalid = {
                                    ...missingVersions,
                                    roles:
                                        roleKeys.length < 1 ||
                                        roleKeys.length > 32 ||
                                        new Set(roleKeys).size !== roleKeys.length ||
                                        roleKeys.some((role) => Array.from(role).length > 80),
                                    variables: validateSchema("JsonObject", parsedVariables).length > 0,
                                    browsers: browsers.length === 0,
                                    runtimes: runtimeIds.length === 0,
                                };
                                setPlanErrors(invalid);
                                if (Object.values(invalid).some(Boolean)) return;
                                void act(
                                    async (complete) => {
                                        const body: Write = {
                                            name,
                                            suiteVersionId: suite,
                                            environmentVersionId: environment,
                                            roleKeys,
                                            browsers: browsers as Write["browsers"],
                                            runtimeIds,
                                            overlapPolicy: policy,
                                            maxCaseRetries: Number(retries),
                                            variables: parsedVariables as Write["variables"],
                                            ...(editing ? { revision: editing.revision } : {}),
                                        };
                                        await request(
                                            base + "/execution-plans" + (editing ? "/" + editing.id : ""),
                                            editing ? "PUT" : "POST",
                                            body,
                                            signal,
                                        );
                                        complete(
                                            editing ? "Execution plan updated." : "Execution plan created.",
                                            () => {
                                                if (!signal.aborted) setPlanOpen(false);
                                            },
                                        );
                                        await refresh();
                                    },
                                    {
                                        waitingFrom: (e.nativeEvent as SubmitEvent).submitter,
                                        signal,
                                        dismissible: false,
                                    },
                                );
                            }}
                        >
                            <Field
                                label={tx("Plan name")}
                                hint={tx("Use a name that identifies the run configuration.")}
                                required
                            >
                                <input
                                    required
                                    pattern={nonBlankTextPattern(160)}
                                    value={name}
                                    onChange={(e) => setName(e.target.value)}
                                />
                            </Field>
                            <VersionSelector
                                workspace={workspace.id}
                                kind="SUITE"
                                value={suite}
                                invalid={planErrors.suite}
                                onChange={(version) => {
                                    setSuite(version);
                                    if (version) clearPlanError("suite");
                                }}
                                signal={signal}
                            />
                            <VersionSelector
                                workspace={workspace.id}
                                kind="ENVIRONMENT"
                                value={environment}
                                invalid={planErrors.environment}
                                onChange={(version) => {
                                    setEnvironment(version);
                                    if (version) clearPlanError("environment");
                                }}
                                signal={signal}
                            />
                            <Field
                                label={tx("Plan roles")}
                                hint={tx("Separate environment role keys with commas.")}
                                invalid={planErrors.roles}
                                required
                            >
                                <input
                                    required
                                    value={roles}
                                    onFocus={() => clearPlanError("roles")}
                                    onChange={(e) => setRoles(e.target.value)}
                                />
                            </Field>
                            <Field
                                label={tx("Plan variables")}
                                hint={tx("Enter a JSON object with values to use at the start of each run.")}
                                invalid={planErrors.variables}
                                htmlFor="plan-variables"
                                required
                            >
                                <SourceEditor
                                    id="plan-variables"
                                    label="Plan variables"
                                    value={variables}
                                    readOnly={busy}
                                    automaticTabNavigation
                                    onFocus={() => clearPlanError("variables")}
                                    onChange={setVariables}
                                />
                            </Field>
                            <div className="vq-plan-spaced-field">
                                <Field
                                    label={tx("浏览器 / Browsers")}
                                    hint={tx("Select one or more browsers.")}
                                    htmlFor="plan-browsers"
                                    invalid={planErrors.browsers}
                                    required
                                >
                                    <FilterMultiSelect
                                        id="plan-browsers"
                                        label={tx("浏览器 / Browsers")}
                                        placeholder={tx("Select browsers")}
                                        value={browsers}
                                        choices={PLAN_BROWSERS}
                                        onChange={setBrowsers}
                                        onFocus={() => clearPlanError("browsers")}
                                        disabled={busy}
                                        portal
                                        required
                                    />
                                </Field>
                            </div>
                            <RequiredChoices
                                label={tx("执行设备 / Runtimes")}
                                hint={tx("Select one or more devices.")}
                                invalid={planErrors.runtimes}
                                clearError={() => clearPlanError("runtimes")}
                            >
                                <PlanDeviceTable
                                    devices={runtimes.data ?? []}
                                    selected={runtimeIds}
                                    onChange={setRuntimeIds}
                                    loading={runtimes.isPending}
                                    disabled={busy}
                                    error={runtimes.error && !runtimes.data ? tx(runtimes.error.message) : undefined}
                                />
                            </RequiredChoices>
                            <div className="vq-plan-spaced-field">
                                <Field
                                    label={tx("Overlap policy")}
                                    hint={tx("Choose what happens when a prior run is still active.")}
                                    htmlFor="plan-overlap"
                                    required
                                >
                                    <Select
                                        id="plan-overlap"
                                        appearance="default-dropdown"
                                        escapeClosesSelectOnly
                                        required
                                        disabled={busy}
                                        value={policy}
                                        onValueChange={(next) => setPolicy(next as Write["overlapPolicy"])}
                                    >
                                        {OVERLAP_POLICIES.map((value) => (
                                            <SelectItem key={value} value={value}>
                                                {tx(`Overlap: ${value}`)}
                                            </SelectItem>
                                        ))}
                                    </Select>
                                </Field>
                            </div>
                            <Field
                                label={tx("整用例重试 / Case retries")}
                                hint={tx("Enter 0 for no retry or 1 to allow one retry for an eligible case.")}
                                htmlFor="plan-case-retries"
                                required
                            >
                                <input
                                    id="plan-case-retries"
                                    type="number"
                                    inputMode="numeric"
                                    min={0}
                                    max={1}
                                    step={1}
                                    required
                                    readOnly={busy}
                                    value={retries}
                                    onChange={(event) => setRetries(event.target.value)}
                                />
                            </Field>
                            <DialogActions>
                                <Button
                                    size="regular"
                                    tone="secondary"
                                    disabled={busy}
                                    onClick={() => setPlanOpen(false)}
                                >
                                    {tx("Cancel")}
                                </Button>
                                <Button size="regular" type="submit" disabled={busy}>
                                    {tx("保存计划 / Save plan")}
                                </Button>
                            </DialogActions>
                        </form>
                    </Sheet>
                )}
            </SettingsPanel>
            {canManageAccounts && (
                <ServiceAccounts
                    workspace={workspace.id}
                    signal={signal}
                    tab={tab}
                    activate={setTab}
                    prefix="execution-management"
                />
            )}
        </div>
    );
}

function useTokenPlanNames(
    workspaceId: string,
    tokens: readonly S["ServiceTokenMetadata"][] | undefined,
    signal: AbortSignal,
    enabled: boolean,
) {
    const ids = useMemo(() => [...new Set(tokens?.flatMap((token) => token.planIds))].sort(), [tokens]);
    return useQuery({
        queryKey: ["workspace", workspaceId, "plans", "token-plan-names", ids],
        enabled: enabled && ids.length > 0,
        queryFn: async ({ signal: querySignal }) => {
            const remaining = new Set(ids);
            const names = new Map<string, string>();
            const active = AbortSignal.any([signal, querySignal]);
            for await (const rows of readPlanPages(workspaceId, active)) {
                for (const row of rows) {
                    if (remaining.delete(row.id)) names.set(row.id, row.name);
                }
                if (!remaining.size) break;
            }
            return names;
        },
        retry: false,
    }).data;
}

function TokenReference({ id, label }: { id: string; label: string }) {
    return (
        <Tooltip content={<code>{id}</code>}>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the full identifier is available on focus. */}
            <span tabIndex={0}>
                <UuidText withTooltip={false}>{label}</UuidText>
            </span>
        </Tooltip>
    );
}

/**
 * Service identity management keeps one-time issued values only in this component's memory; dismissing the display,
 * switching accounts, or unmounting clears them, and the pagination cache holds only account and token metadata.
 * Issuance purposes separately limit maintenance operations, execution plans, or short-lived device enrollment,
 * preventing mixed use of purposes.
 */
function ServiceAccounts({
    workspace,
    signal,
    executionOnly = false,
    tab,
    activate,
    prefix,
}: {
    workspace: string;
    signal: AbortSignal;
    executionOnly?: boolean;
    tab: "plans" | ServiceTab;
    activate: (tab: "tokens") => void;
    prefix: string;
}) {
    const formatDate = useTableTimestamp();
    const { language } = useAppLocale();
    const base = `/workspaces/${workspace}/service-accounts`,
        cache = useQueryClient();
    const { busy, error, submit } = useAction();
    const [createOpen, setCreateOpen] = useState(false);
    const [issueOpen, setIssueOpen] = useState(false);
    const issueTokenTrigger = useRef<HTMLButtonElement>(null);
    const [tokenFilter, setTokenFilter] = useState("");
    const [tokenStatusFilter, setTokenStatusFilter] = useState("");
    const [accountStatus, setAccountStatus] = useState("");
    const [issueErrors, setIssueErrors] = useState({ operations: false, plans: false });
    const clearIssueError = (key: keyof typeof issueErrors) =>
        setIssueErrors((current) => (current[key] ? { ...current, [key]: false } : current));
    const [selectedAccount, setAccount] = useState(""),
        [name, setName] = useState(""),
        [delivery, setDelivery] = useState<{ id: string; secret: string; visible: boolean }>(),
        [purpose, setPurpose] = useState<S["ServiceTokenDTO"]["purpose"]>("EXECUTION"),
        [scopes, setScopes] = useState<string[]>(["trigger", "read", "cancel"]),
        [planIds, setPlanIds] = useState<string[]>([]);
    const planChoices = useQuery({
        queryKey: ["workspace", workspace, "plans", "token-choices"],
        enabled: issueOpen && tab === "tokens" && purpose === "EXECUTION",
        queryFn: async ({ signal: querySignal }) => {
            const active = AbortSignal.any([signal, querySignal]);
            const plans = new Map<string, Plan>();
            for await (const rows of readPlanPages(workspace, active, false)) {
                for (const row of rows) plans.set(row.id, row);
            }
            return [...plans.values()];
        },
    });
    const plans = planChoices.data ?? [];
    const availablePlanIds = new Set(plans.map(({ id }) => id));
    const selectedPlanIds = planIds.filter((id) => availablePlanIds.has(id));
    const disabled = accountStatus ? accountStatus === "disabled" : undefined;
    const accounts = useCollectionPage({
        sorting: {
            table: "serviceAccounts",
            fields: { disabled: tx("Status"), createdAt: tx("Service account created at") },
        },
        queryKey: ["workspace", workspace, "service-accounts", disabled],
        queryFn: ({ pageParam, signal: q }) =>
            runtimeApi.accounts(workspace, { ...pageParam, disabled }, AbortSignal.any([signal, q])),
        enabled: tab === "accounts",
    });
    const tokenAccounts = usePagedOptions({
        queryKey: ["workspace", workspace, "token-account-options", executionOnly],
        read: (params, q) =>
            runtimeApi.accounts(workspace, { ...params, disabled: executionOnly ? false : undefined }, q),
        rowId: (row) => row.id,
        signal,
        enabled: tab === "tokens",
    });
    const account = selectedAccount || tokenAccounts.rows[0]?.id || "";
    const accountRead = async (id: string, q: AbortSignal) =>
        (await runtimeApi.accounts(workspace, { id, size: 1 }, q)).items[0];
    const accountOptions = useSelectedOptions(
        ["workspace", workspace, "account"],
        [account],
        [...tokenAccounts.rows, ...(accounts.data?.items ?? [])],
        (row) => row.id,
        (id, q) => accountRead(id, AbortSignal.any([signal, q])),
    );
    const tokenQueryPurpose = executionOnly ? "EXECUTION" : tokenFilter;
    const accountsLabel = tx(executionOnly ? "CI service accounts tab" : "Service accounts");
    const tokensLabel = tx(executionOnly ? "Plan tokens" : "Service tokens");
    const currentAccount = accountOptions.find((row) => row.id === account);
    const canManageSelected = !!currentAccount && !currentAccount.disabled;
    const tokenAccountPrefix = `${prefix}-token-account`;
    const tokenAccountRows =
        currentAccount && !tokenAccounts.rows.some((row) => row.id === account)
            ? [...tokenAccounts.rows, currentAccount]
            : tokenAccounts.rows;
    const tokens = useCollectionPage({
        sorting: {
            table: "serviceTokens",
            fields: { purpose: tx("Token purpose"), expiresAt: tx("Token expiry"), createdAt: tx("Created") },
        },
        queryKey: ["workspace", workspace, "service-tokens", account, tokenQueryPurpose, tokenStatusFilter],
        queryFn: ({ pageParam, signal: qs }) =>
            request<S["ServiceTokenPage"]>(
                base +
                    "/" +
                    account +
                    "/tokens" +
                    pageQueryString({ ...pageParam, purpose: tokenQueryPurpose, status: tokenStatusFilter }),
                "GET",
                undefined,
                AbortSignal.any([signal, qs]),
            ),
        enabled: !!account && tab === "tokens",
    });
    const formatCount = new Intl.NumberFormat(language);
    const addedColumns = [
        {
            label: tx("Active token count"),
            className: "vq-plan-numeric",
            value: (row: S["ServiceAccountDTO"]) =>
                row.activeTokenCount === undefined ? undefined : formatCount.format(row.activeTokenCount),
        },
        {
            label: tx("Owned registered device count"),
            className: "vq-plan-numeric",
            value: (row: S["ServiceAccountDTO"]) =>
                row.registeredDeviceCount === undefined ? undefined : formatCount.format(row.registeredDeviceCount),
        },
        {
            label: tx("Service account creator"),
            value: (row: S["ServiceAccountDTO"]) =>
                row.createdBy?.kind === "SYSTEM" ? tx("Service account created by system") : row.createdBy?.displayName,
        },
        {
            label: tx("Service account created at"),
            value: (row: S["ServiceAccountDTO"]) => row.createdAt && formatDate(row.createdAt),
            dateTime: (row: S["ServiceAccountDTO"]) => row.createdAt,
        },
        {
            label: tx("Last token issued at"),
            value: (row: S["ServiceAccountDTO"]) => row.lastIssuedAt && formatDate(row.lastIssuedAt),
            dateTime: (row: S["ServiceAccountDTO"]) => row.lastIssuedAt,
        },
    ];
    const accountColumns = [
        { label: tx("Service account name"), value: (row: S["ServiceAccountDTO"]) => row.name },
        ...(executionOnly ? [] : addedColumns),
        { label: tx("Status"), value: (row: S["ServiceAccountDTO"]) => tx(row.disabled ? "Disabled" : "Enabled") },
    ];
    // Search and download share the token metadata projection already displayed by the UI; the secret delivered
    // once at issuance never enters the table data.
    const tokenPurpose = ({ purpose }: S["ServiceTokenMetadata"]) => tx(`Token purpose: ${purpose}`);
    const tokenOperations = ({ purpose, operations }: S["ServiceTokenMetadata"]) =>
        operations
            .map((operation) => (purpose === "EXECUTION" ? tx(`Token scope: ${operation}`) : operation))
            .join(", ");
    const tokenStatus = ({ revoked, consumed }: S["ServiceTokenMetadata"]) =>
        [
            revoked && tx("Token state: revoked"),
            consumed && tx("Token state: consumed"),
            !revoked && !consumed && tx("Token state: issued"),
        ]
            .filter(Boolean)
            .join(" · ");
    const visibleTokens = tokens.data?.items;
    const tokenPlanNames = useTokenPlanNames(workspace, visibleTokens, signal, tab === "tokens");
    const tokenView = { ...tokens.view, rows: visibleTokens ?? [] };
    const tokenActions = canManageSelected && (
        <>
            <Button
                ref={issueTokenTrigger}
                size="regular"
                disabled={busy}
                onClick={() => {
                    setIssueErrors({ operations: false, plans: false });
                    setIssueOpen(true);
                }}
            >
                {addIcon}
                {tx("签发令牌 / Issue token")}
            </Button>
            <ConfirmDialog
                title="Disable this service account?"
                trigger={
                    <Button tone="danger" disabled={busy}>
                        {tx("禁用账号 / Disable account")}
                    </Button>
                }
                confirmClassName="vq-btn-danger"
                confirmAfterClose
                onConfirm={(button) =>
                    button &&
                    void act(
                        async (complete) => {
                            await request(base + "/" + account + "/disable", "POST", {}, signal);
                            if (!signal.aborted) {
                                setAccount("");
                                complete("Service account disabled; its devices can no longer authenticate.");
                            }
                            await Promise.all([
                                cache.invalidateQueries({
                                    queryKey: ["workspace", workspace, "service-accounts"],
                                }),
                                cache.invalidateQueries({
                                    queryKey: ["workspace", workspace, "token-account-options"],
                                }),
                                cache.invalidateQueries({
                                    queryKey: ["workspace", workspace, "account"],
                                }),
                            ]);
                        },
                        { waitingFrom: button, signal },
                    )
                }
            >
                {tx("Devices under this account will no longer authenticate.")}
            </ConfirmDialog>
        </>
    );
    const act = (action: Parameters<typeof submit>[0], options?: Parameters<typeof submit>[1]) => {
        setDelivery(undefined);
        return submit(action, options);
    };
    const revokeToken = (id: string, waitingFrom: HTMLElement) =>
        act(
            async (complete) => {
                await request(`${base}/${account}/tokens/${id}/revoke`, "POST", {}, signal);
                complete("Service token revoked.");
                await tokens.refetch();
            },
            { waitingFrom, signal },
        );
    const operationValues =
        purpose === "EXECUTION"
            ? ["trigger", "read", "cancel"]
            : [
                  "expired-leases/reap",
                  "fixture-cleanups/reconcile",
                  "capacity/reconcile",
                  "artifacts/expire",
                  "lifecycle/expire",
              ];
    const operationChoices = operationValues.map(
        (operation) => [operation, purpose === "EXECUTION" ? tx(`Token scope: ${operation}`) : operation] as const,
    );
    const expiryHint =
        purpose === "RUNTIME_ENROLLMENT"
            ? tx("10 分钟内一次登记 / One enrollment within 10 minutes")
            : tx("有效期 24 小时，可立即吊销 / Expires in 24 hours; revocable");
    const purposeHint =
        purpose === "RUNTIME_ENROLLMENT"
            ? `${tx("Select the permitted use before issuing a token.")} ${expiryHint}`
            : tx("Token purpose and validity hint");
    return (
        <section className="vq-plan-section vq-plan-identities" aria-label={accountsLabel} hidden={tab === "plans"}>
            {(error || accounts.error || tokens.error) && (
                <p role="alert">{tx(error || accounts.error?.message || tokens.error?.message || "")}</p>
            )}
            <FormDialog
                open={createOpen}
                onOpenChange={setCreateOpen}
                title={tx("创建账号 / Create account")}
                description={tx("Create a service account for issuing execution plan tokens.")}
                busy={busy}
            >
                <form
                    className="vq-plan-section"
                    onSubmit={(e) => {
                        e.preventDefault();
                        void act(
                            async (complete) => {
                                const created = await request<S["ServiceAccountDTO"]>(base, "POST", { name }, signal);
                                if (!signal.aborted) {
                                    setAccount(created.id);
                                    setName("");
                                    complete("Service account created.", () => {
                                        if (!signal.aborted) setCreateOpen(false);
                                    });
                                }
                                await cache.invalidateQueries({
                                    queryKey: ["workspace", workspace, "service-accounts"],
                                });
                            },
                            { waitingFrom: (e.nativeEvent as SubmitEvent).submitter, signal, dismissible: false },
                        );
                    }}
                >
                    <Field
                        label={tx("Service account name")}
                        hint={tx("Name the service that will use this account.")}
                        required
                    >
                        <input
                            required
                            pattern={nonBlankTextPattern(160)}
                            maxLength={160}
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                        />
                    </Field>
                    <DialogActions>
                        <Button size="regular" tone="secondary" disabled={busy} onClick={() => setCreateOpen(false)}>
                            {tx("Cancel")}
                        </Button>
                        <Button size="regular" type="submit" disabled={busy}>
                            {tx("创建账号 / Create account")}
                        </Button>
                    </DialogActions>
                </form>
            </FormDialog>
            <SettingsPanel tab="accounts" selected={tab} prefix={prefix}>
                <div className="vq-plan-identity-actions">
                    <Button size="regular" disabled={busy} onClick={() => setCreateOpen(true)}>
                        {addIcon}
                        {tx("创建账号 / Create account")}
                    </Button>
                </div>
                {!accounts.isError && (
                    <DataTable
                        label={accountsLabel}
                        view={{ ...accounts.view, rows: accounts.data?.items ?? [] }}
                        searchLabel={tx("Search service accounts")}
                        busy={busy || accounts.isFetching}
                        exportAllowed={canExportWorkspaceTable("ADMIN")}
                        beforeDownload={
                            <TableFilters
                                filters={[
                                    {
                                        label: tx("Status"),
                                        value: accountStatus,
                                        onChange: setAccountStatus,
                                        choices: [
                                            ["", tx("Table show all")],
                                            ["enabled", tx("Enabled")],
                                            ["disabled", tx("Disabled")],
                                        ],
                                    },
                                ]}
                                onReset={() => {
                                    setAccountStatus("");
                                    accounts.view.setSearch("");
                                }}
                            />
                        }
                        exportColumns={accountColumns}
                    >
                        <TableViewport>
                            <Table className="vq-service-account-table" aria-label={accountsLabel}>
                                <thead>
                                    <tr>
                                        {accountColumns.map(({ label, className }) => (
                                            <th scope="col" key={label} className={className}>
                                                {label}
                                            </th>
                                        ))}
                                        <TableActionHeader scope="col" />
                                    </tr>
                                </thead>
                                <TableBody
                                    columns={accountColumns.length + 1}
                                    loading={accounts.isFetching && !accounts.data?.items.length}
                                    loadingLabel={tx("Loading service accounts…")}
                                >
                                    {!accounts.data?.items.length && (
                                        <tr>
                                            <TableStateCell colSpan={accountColumns.length + 1}>
                                                {tx(
                                                    accounts.view.search || accountStatus
                                                        ? "No matching service accounts."
                                                        : "No service accounts yet.",
                                                )}
                                            </TableStateCell>
                                        </tr>
                                    )}
                                    {accounts.data?.items.map((row) => (
                                        <tr key={row.id}>
                                            <th scope="row">{row.name}</th>
                                            {!executionOnly &&
                                                addedColumns.map(({ label, value, dateTime, className }) => {
                                                    const instant = dateTime?.(row);
                                                    return (
                                                        <td key={label} className={className}>
                                                            {instant ? (
                                                                <time dateTime={instant}>{value(row)}</time>
                                                            ) : (
                                                                value(row)
                                                            )}
                                                        </td>
                                                    );
                                                })}
                                            <td>
                                                <StatusTag tone={row.disabled ? "neutral" : "success"}>
                                                    {tx(row.disabled ? "Disabled" : "Enabled")}
                                                </StatusTag>
                                            </td>
                                            <TableActionCell>
                                                <IconButton
                                                    tone="secondary"
                                                    aria-label={tx(
                                                        executionOnly ? "Manage plan tokens" : "Manage service tokens",
                                                    )}
                                                    tooltip={tx(
                                                        executionOnly ? "Manage plan tokens" : "Manage service tokens",
                                                    )}
                                                    disabled={busy || (executionOnly && row.disabled)}
                                                    onClick={() => {
                                                        setAccount(row.id);
                                                        setDelivery(undefined);
                                                        activate("tokens");
                                                        requestAnimationFrame(() => {
                                                            if (!signal.aborted)
                                                                document
                                                                    .getElementById(
                                                                        `${tokenAccountPrefix}-${row.id}-tab`,
                                                                    )
                                                                    ?.focus({ preventScroll: true });
                                                        });
                                                    }}
                                                >
                                                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
                                                        <use href={`${icons}#settings`} />
                                                    </svg>
                                                </IconButton>
                                            </TableActionCell>
                                        </tr>
                                    ))}
                                </TableBody>
                            </Table>
                        </TableViewport>
                    </DataTable>
                )}
            </SettingsPanel>
            <SettingsPanel tab="tokens" selected={tab} prefix={prefix} className="vq-plan-token-layout">
                <div className="vq-plan-account-nav">
                    {tokenAccounts.error && (
                        <div role="alert">
                            <p>{tx(tokenAccounts.error.message)}</p>
                            <Button tone="secondary" onClick={tokenAccounts.retry}>
                                {tx("Retry")}
                            </Button>
                        </div>
                    )}
                    {!tokenAccountRows.length &&
                        !tokenAccounts.error &&
                        (tokenAccounts.busy ? (
                            <Spinner label={tx("Loading service accounts…")} size="compact" />
                        ) : (
                            <p>{tx("No service accounts yet.")}</p>
                        ))}
                    {!!tokenAccountRows.length && (
                        <>
                            <SettingsTabList
                                tabs={tokenAccountRows.map((row) => {
                                    const label = row.name + (row.disabled ? tx(" (disabled)") : "");
                                    return {
                                        id: row.id,
                                        icon: "key",
                                        label: (
                                            <Tooltip content={label}>
                                                <span className="vq-plan-account-tab-label">{label}</span>
                                            </Tooltip>
                                        ),
                                    };
                                })}
                                selected={account}
                                activate={(id) => {
                                    if (busy || id === account) return;
                                    setAccount(id);
                                    setDelivery(undefined);
                                }}
                                prefix={tokenAccountPrefix}
                                label={accountsLabel}
                                className="vq-plan-account-tabs"
                            />
                            {tokenAccounts.more && (
                                <Button tone="secondary" disabled={tokenAccounts.busy} onClick={tokenAccounts.loadMore}>
                                    {tx("Load more")}
                                </Button>
                            )}
                        </>
                    )}
                </div>
                {tokenAccountRows
                    .filter((row) => row.id !== account)
                    .map((row) => (
                        <SettingsPanel key={row.id} tab={row.id} selected={account} prefix={tokenAccountPrefix}>
                            {null}
                        </SettingsPanel>
                    ))}
                {currentAccount && (
                    <SettingsPanel tab={account} selected={account} prefix={tokenAccountPrefix}>
                        {tokenActions && <div className="vq-plan-actions">{tokenActions}</div>}
                        <Sheet
                            title={tx("签发令牌 / Issue token")}
                            open={issueOpen}
                            size="narrow"
                            resizable
                            fallbackFocus={issueTokenTrigger}
                            onOpenChange={(open) => !busy && setIssueOpen(open)}
                            onAfterClose={() =>
                                setDelivery((current) => (current ? { ...current, visible: true } : current))
                            }
                        >
                            <form
                                className="vq-plan-section vq-plan-editor"
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    const invalid = {
                                        operations: purpose !== "RUNTIME_ENROLLMENT" && !scopes.length,
                                        plans: purpose === "EXECUTION" && !selectedPlanIds.length,
                                    };
                                    setIssueErrors(invalid);
                                    if (invalid.operations || invalid.plans) return;
                                    void act(
                                        async (complete) => {
                                            const { id, token } = await request<S["ServiceTokenDTO"]>(
                                                base + "/" + account + "/tokens",
                                                "POST",
                                                {
                                                    purpose,
                                                    ...(purpose !== "RUNTIME_ENROLLMENT" ? { operations: scopes } : {}),
                                                    ...(purpose === "EXECUTION" ? { planIds: selectedPlanIds } : {}),
                                                },
                                                signal,
                                            );
                                            if (signal.aborted) return;
                                            // The shared receipt is associated only with the token ID; the secret
                                            // delivered for the first time is held in local delivery state. After
                                            // confirmation, expose the stored one-time value by the current token ID.
                                            setDelivery({ id, secret: token, visible: false });
                                            complete("Service token issued.", () => {
                                                if (signal.aborted) return;
                                                setIssueOpen(false);
                                            });
                                            await tokens.refetch();
                                        },
                                        {
                                            waitingFrom: (e.nativeEvent as SubmitEvent).submitter,
                                            signal,
                                            dismissible: false,
                                        },
                                    );
                                }}
                            >
                                {!executionOnly && (
                                    <Field
                                        label={tx("Token purpose")}
                                        hint={purposeHint}
                                        htmlFor="plan-token-purpose"
                                        required
                                    >
                                        <Select
                                            id="plan-token-purpose"
                                            appearance="default-dropdown"
                                            escapeClosesSelectOnly
                                            required
                                            disabled={busy}
                                            value={purpose}
                                            onValueChange={(next) => {
                                                setPurpose(next as S["ServiceTokenDTO"]["purpose"]);
                                                setScopes([]);
                                                setIssueErrors({ operations: false, plans: false });
                                                setDelivery(undefined);
                                            }}
                                        >
                                            {TOKEN_PURPOSES.map((value) => (
                                                <SelectItem key={value} value={value}>
                                                    {tx(`Token purpose: ${value}`)}
                                                </SelectItem>
                                            ))}
                                        </Select>
                                    </Field>
                                )}
                                {executionOnly && <small className="vq-field-hint">{expiryHint}</small>}
                                {purpose !== "RUNTIME_ENROLLMENT" && (
                                    <Field
                                        label={tx("操作 / Operations")}
                                        hint={tx("Select one or more permitted operations.")}
                                        htmlFor="plan-token-operations"
                                        invalid={issueErrors.operations}
                                        required
                                    >
                                        <FilterMultiSelect
                                            id="plan-token-operations"
                                            label={tx("操作 / Operations")}
                                            placeholder={tx("Select token operations")}
                                            choices={operationChoices}
                                            value={scopes}
                                            onChange={setScopes}
                                            onFocus={() => clearIssueError("operations")}
                                            disabled={busy}
                                            portal
                                            required
                                        />
                                    </Field>
                                )}
                                {purpose === "EXECUTION" && (
                                    <RequiredChoices
                                        label={tx("授权计划 / Allowed plans")}
                                        hint={tx("Select one or more execution plans.")}
                                        invalid={issueErrors.plans}
                                        clearError={() => clearIssueError("plans")}
                                        disabled={busy}
                                    >
                                        <small className="vq-field-hint">
                                            {tx(
                                                "服务仅能使用自己拥有或所有者共享到空间的设备。 / " +
                                                    "Service-owned or explicitly Workspace-shared Runtimes only.",
                                            )}
                                        </small>
                                        <AuthorizedPlanTable
                                            plans={plans}
                                            selected={selectedPlanIds}
                                            onChange={setPlanIds}
                                            loading={planChoices.isPending}
                                            disabled={busy}
                                            error={planChoices.error ? tx(planChoices.error.message) : undefined}
                                        />
                                    </RequiredChoices>
                                )}
                                <DialogActions>
                                    <Button
                                        size="regular"
                                        tone="secondary"
                                        disabled={busy}
                                        onClick={() => setIssueOpen(false)}
                                    >
                                        {tx("Cancel")}
                                    </Button>
                                    <Button
                                        size="regular"
                                        type="submit"
                                        disabled={busy || (purpose === "EXECUTION" && !planChoices.isSuccess)}
                                    >
                                        {tx("签发令牌 / Issue token")}
                                    </Button>
                                </DialogActions>
                            </form>
                        </Sheet>
                        {delivery?.visible && (
                            <FormDialog
                                open={true}
                                onOpenChange={(open) => {
                                    if (!open) setDelivery(undefined);
                                }}
                                title={tx("One-time token")}
                                description={tx("仅显示一次，请保存到 CI 秘密变量。 / Shown once; save in CI secrets.")}
                            >
                                <section className="vq-token-delivery" aria-label={tx("One-time token")}>
                                    <OneTimeTokenField
                                        token={delivery.secret}
                                        label={tx("One-time token")}
                                        hideLabel
                                        copyLabel={tx("Copy service token")}
                                        copiedLabel={tx("Service token copied")}
                                        copyError={tx("Could not copy the service token.")}
                                    />
                                    <DialogActions>
                                        <Button tone="secondary" onClick={() => setDelivery(undefined)}>
                                            {tx("关闭令牌 / Dismiss token")}
                                        </Button>
                                    </DialogActions>
                                </section>
                            </FormDialog>
                        )}
                        {!tokens.isError && (
                            <DataTable
                                label={tokensLabel}
                                view={tokenView}
                                searchLabel={tx("Search service tokens")}
                                busy={busy || tokens.isFetching || tokens.isError}
                                beforeDownload={
                                    <TableFilters
                                        filters={[
                                            ...(!executionOnly
                                                ? [
                                                      {
                                                          label: tx("Token purpose"),
                                                          value: tokenFilter,
                                                          choices: [
                                                              ["", tx("Table show all")] as const,
                                                              ...TOKEN_PURPOSES.map(
                                                                  (value) =>
                                                                      [value, tx(`Token purpose: ${value}`)] as const,
                                                              ),
                                                          ],
                                                          onChange: setTokenFilter,
                                                      },
                                                  ]
                                                : []),
                                            {
                                                label: tx("Status"),
                                                value: tokenStatusFilter,
                                                choices: [
                                                    ["", tx("Table show all")],
                                                    ...TOKEN_STATUSES.map(
                                                        (value) =>
                                                            [value, tx(`Token state: ${value.toLowerCase()}`)] as const,
                                                    ),
                                                ],
                                                onChange: setTokenStatusFilter,
                                            },
                                        ]}
                                        onReset={() => {
                                            setTokenFilter("");
                                            setTokenStatusFilter("");
                                            tokenView.setSearch("");
                                        }}
                                    />
                                }
                                exportColumns={[
                                    { label: tx("Token ID"), value: ({ id }) => id },
                                    { label: tx("Token purpose"), value: tokenPurpose },
                                    { label: tx("Token expiry"), value: ({ expiresAt }) => formatDate(expiresAt) },
                                    { label: tx("操作 / Operations"), value: tokenOperations },
                                    {
                                        label: tx("授权计划 / Allowed plans"),
                                        value: ({ planIds }) => planIds.join(", "),
                                    },
                                    { label: tx("Status"), value: tokenStatus },
                                ]}
                            >
                                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard scroll entry. */}
                                <TableViewport as="section" aria-label={tokensLabel} tabIndex={0}>
                                    <Table className="vq-plan-table vq-token-table" aria-label={tokensLabel}>
                                        <thead>
                                            <tr>
                                                <th scope="col">{tx("Token ID")}</th>
                                                <th scope="col" className="vq-table-compact">
                                                    {tx("Token purpose")}
                                                </th>
                                                <th scope="col" className="vq-table-compact">
                                                    {tx("Token expiry")}
                                                </th>
                                                <th scope="col">{tx("操作 / Operations")}</th>
                                                <th scope="col">{tx("授权计划 / Allowed plans")}</th>
                                                <th scope="col" className="vq-table-compact">
                                                    {tx("Status")}
                                                </th>
                                                <TableActionHeader scope="col" />
                                            </tr>
                                        </thead>
                                        <TableBody
                                            columns={7}
                                            loading={tokens.isFetching && !tokenView.rows.length}
                                            loadingLabel={tx("Loading tokens…")}
                                        >
                                            {!tokenView.rows.length && (
                                                <tr>
                                                    <TableStateCell colSpan={7}>
                                                        {tx(
                                                            tokenView.search || tokenFilter || tokenStatusFilter
                                                                ? "No matching service tokens."
                                                                : "No tokens issued for this account.",
                                                        )}
                                                    </TableStateCell>
                                                </tr>
                                            )}
                                            {tokenView.rows.map((token) => (
                                                <tr key={token.id}>
                                                    <th scope="row" data-vq-identifier>
                                                        <TokenReference
                                                            id={token.id}
                                                            label={tx("Token reference", {
                                                                reference: token.id,
                                                            })}
                                                        />
                                                    </th>
                                                    <td>{tokenPurpose(token)}</td>
                                                    <td>
                                                        <time dateTime={token.expiresAt}>
                                                            {formatDate(token.expiresAt)}
                                                        </time>
                                                    </td>
                                                    <td>{tokenOperations(token)}</td>
                                                    <td>
                                                        {token.planIds.map((id) => (
                                                            <div key={id}>
                                                                <TokenReference
                                                                    id={id}
                                                                    label={
                                                                        tokenPlanNames?.get(id) ??
                                                                        tx("Plan reference", {
                                                                            reference: id,
                                                                        })
                                                                    }
                                                                />
                                                            </div>
                                                        ))}
                                                    </td>
                                                    <td>
                                                        <StatusTag
                                                            tone={
                                                                token.revoked
                                                                    ? "danger"
                                                                    : token.consumed
                                                                      ? "neutral"
                                                                      : "success"
                                                            }
                                                        >
                                                            {tokenStatus(token)}
                                                        </StatusTag>
                                                    </td>
                                                    <TableActionCell>
                                                        {!token.revoked && (
                                                            <ConfirmDialog
                                                                title="Revoke this service token?"
                                                                confirmClassName="vq-btn-danger"
                                                                confirmAfterClose
                                                                onConfirm={(button) =>
                                                                    button && void revokeToken(token.id, button)
                                                                }
                                                                trigger={
                                                                    <IconButton
                                                                        tone="danger"
                                                                        aria-label={tx("吊销 / Revoke")}
                                                                        tooltip={tx("吊销 / Revoke")}
                                                                        disabled={busy}
                                                                    >
                                                                        <svg aria-hidden="true" width="16" height="16">
                                                                            <use href={`${icons}#revoke`} />
                                                                        </svg>
                                                                    </IconButton>
                                                                }
                                                            >
                                                                {tx("New requests using this token will be rejected.")}
                                                            </ConfirmDialog>
                                                        )}
                                                    </TableActionCell>
                                                </tr>
                                            ))}
                                        </TableBody>
                                    </Table>
                                </TableViewport>
                            </DataTable>
                        )}
                    </SettingsPanel>
                )}
            </SettingsPanel>
        </section>
    );
}
