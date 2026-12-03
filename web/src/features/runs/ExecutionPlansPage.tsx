import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspaces/workspace-access";
import { pageQueryString, type Page } from "../../lib/page-query";
import { useCollectionPage, useSelectedOptions, CollectionControls } from "../../components/collection-page";
/**
 * The execution plans page manages published asset selections and restricted automation identities for the lifetime
 * of the current employee and space; switching identity or space unmounts every form and one-time token, and the
 * query cache stores only secret-free plan and token metadata.
 */
import { tx, useAppLocale } from "../../i18n/locale";
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PlatformComponents } from "@veriq/contracts";
import { Auth } from "../accounts/auth-context";
import { ApiError, inheritAgentFormSignal, request } from "../../transport/api";
import { runtimeApi } from "../runtimes/adapters";
import { type Workspace } from "../workspaces/adapters";
import { Button } from "../../components/Button";
import { FormDialog } from "../../components/FormDialog";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { Field } from "../../components/Field";
import { Select, SelectItem } from "../../components/Select";
import { DataTable } from "../../components/table-view";
import { Panel, useAction } from "../../components/ui";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { CloudResourceAdapter } from "../resources/adapters";
import "./execution-plans.css";
type S = PlatformComponents["schemas"];
type Plan = S["ExecutionPlanDTO"];
type Write = S["ExecutionPlanWrite"];

// The trigger API's receipt says how this submission was handled; the result wording does not misreport enqueue,
// reuse, or skip as actual execution completion.
const TRIGGER_MESSAGES = {
    ENQUEUED: "Run enqueued.",
    REUSED: "Existing run reused.",
    SKIPPED: "Run trigger skipped.",
} satisfies Record<S["TriggerReceipt"]["decision"], string>;

const TOKEN_PURPOSES = ["EXECUTION", "MAINTENANCE", "RUNTIME_ENROLLMENT"] as const;
const UNSELECTED = "unselected";

/**
 * Execution plans accept only workspaces already authorized in the current directory; the page is keyed by user
 * and space, and a plan ID from the link is valid only for that space.
 */
const planAgentHref = (workspaceId: string, planId: string) => `/agent?workspaceId=${workspaceId}&planId=${planId}`;

export function ExecutionPlansPage({ tokenForm = false }: { tokenForm?: boolean } = {}) {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace, requested } = useWorkspaceDirectory();
    const { selected, signal } = useWorkspace();
    const [params] = useSearchParams();
    if (!user) return <Navigate to="/login" />;
    if (tokenForm) {
        if (!workspace || !signal) return null;
        if (workspace.archived || !hasWorkspacePermission(workspace, "manage_workspace")) return null;
        return <PlanTokenForm key={user.id + selected} workspaceId={workspace.id} signal={signal} />;
    }
    return (
        <Panel title={tx("执行计划")}>
            <WorkspaceStatus />
            {workspace && (
                <PlanWorkspace
                    key={user.id + selected}
                    workspace={workspace}
                    requestedPlanId={requested ? (params.get("planId") ?? "") : ""}
                />
            )}
        </Panel>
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
    onChange,
    signal,
}: {
    workspace: string;
    kind: "SUITE" | "ENVIRONMENT";
    value: string;
    onChange: (value: string) => void;
    signal: AbortSignal;
}) {
    useAppLocale();
    const adapter = useMemo(() => new CloudResourceAdapter(workspace), [workspace]);
    const [resource, setResource] = useState("");
    const resources = useCollectionPage({
        queryKey: ["workspace", workspace, "plan-resources", kind],
        queryFn: ({ pageParam, signal: q }) =>
            adapter.list({ ...pageParam, kind, excludeStatus: "ARCHIVED" }, AbortSignal.any([signal, q])),
    });
    const versions = useCollectionPage({
        queryKey: ["workspace", workspace, "plan-versions", resource],
        queryFn: ({ pageParam, signal: q }) => adapter.versions(resource, pageParam, AbortSignal.any([signal, q])),
        enabled: !!resource,
    });
    const resourceOptions = useSelectedOptions(
        ["workspace", workspace, "plan-resource"],
        [resource],
        resources.data?.items ?? [],
        (row) => row.id,
        (id, qs) => adapter.resource(id, AbortSignal.any([qs, signal])),
    );
    const listed = useSelectedOptions(
        ["workspace", workspace, "pinned-version"],
        [value],
        (versions.data?.items ?? []).map((row) => ({ id: row.id, versionNo: row.versionNo })),
        (row) => row.id,
        (id, qs) => adapter.versionOption(id, AbortSignal.any([qs, signal])),
    );
    const isSuite = kind === "SUITE";
    const resourceId = `plan-${kind.toLowerCase()}-resource`;
    const versionId = `plan-${kind.toLowerCase()}-version`;
    const resourcePrompt = tx("选择资源 / Select resource");
    const versionPrompt = tx("选择已发布版本 / Select published version");
    return (
        <fieldset>
            <legend>{tx(isSuite ? "套件 / Suite" : "环境 / Environment")}</legend>
            {resources.isPending && <p role="status">{tx("Loading resources…")}</p>}
            {resources.isSuccess && !resources.data.items.length && <p>{tx("No resources available.")}</p>}
            {resource && versions.isPending && <p role="status">{tx("Loading versions…")}</p>}
            {resource && versions.isSuccess && !listed.length && <p>{tx("No published versions available.")}</p>}
            <Field
                label={tx(isSuite ? "Suite resource" : "Environment resource")}
                hint={tx("Choose a resource to see its versions.")}
                htmlFor={resourceId}
            >
                <Select
                    id={resourceId}
                    appearance="default-dropdown"
                    escapeClosesSelectOnly
                    value={resource}
                    placeholder={resourcePrompt}
                    onValueChange={(next) => {
                        setResource(next === UNSELECTED ? "" : next);
                        onChange("");
                    }}
                >
                    <SelectItem value={UNSELECTED}>{resourcePrompt}</SelectItem>
                    {resourceOptions.map((r) => (
                        <SelectItem key={r.id} value={r.id}>
                            {r.name}
                        </SelectItem>
                    ))}
                </Select>
            </Field>
            <CollectionControls
                label={tx("更多资源 / More resources")}
                view={resources.view}
                busy={resources.isFetching}
            />
            <Field
                label={tx(isSuite ? "Suite version" : "Environment version")}
                hint={tx("Use a published version.")}
                htmlFor={versionId}
                required
            >
                <Select
                    id={versionId}
                    appearance="default-dropdown"
                    escapeClosesSelectOnly
                    required
                    value={value}
                    placeholder={versionPrompt}
                    onValueChange={(next) => onChange(next === UNSELECTED ? "" : next)}
                >
                    <SelectItem value={UNSELECTED}>{versionPrompt}</SelectItem>
                    {value && !listed.some((v) => v.id === value) && <SelectItem value={value}>{value}</SelectItem>}
                    {listed.map((v) => (
                        <SelectItem key={v.id} value={v.id}>
                            {v.versionNo} — {v.id}
                        </SelectItem>
                    ))}
                </Select>
            </Field>
            <CollectionControls
                label={tx("更多版本 / More versions")}
                view={versions.view}
                busy={versions.isFetching}
            />
            {(resources.error || versions.error) && (
                <p role="alert">{resources.error?.message ?? versions.error?.message}</p>
            )}
        </fieldset>
    );
}

function usePlanList(workspaceId: string, signal: AbortSignal, archived?: boolean) {
    return useCollectionPage({
        queryKey: ["workspace", workspaceId, "plans", archived],
        queryFn: ({ pageParam, signal: qs }) =>
            request<Page<Plan>>(
                "/workspaces/" + workspaceId + "/execution-plans" + pageQueryString({ ...pageParam, archived }),
                "GET",
                undefined,
                AbortSignal.any([signal, qs]),
            ),
    });
}

/**
 * The plan token card leads only to the service accounts panel. At issuance, selectable plans come directly from
 * the current space's plan list, avoiding requests for run or resource-editing data.
 */
function PlanTokenForm({ workspaceId, signal }: { workspaceId: string; signal: AbortSignal }) {
    return <ServiceAccounts workspace={workspaceId} signal={signal} executionOnly />;
}

/**
 * The plan management form sends only explicit selections, and run triggering keeps one operation's idempotency
 * key for network retries; server conflicts are displayed verbatim with user input preserved, queries and polling
 * are cancelled on page unmount, and old-space results never update the new space's state.
 */
function PlanWorkspace({ workspace, requestedPlanId }: { workspace: Workspace; requestedPlanId: string }) {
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
    const [tab, setTab] = useState<"plans" | "accounts" | "tokens">("plans");
    const [planOpen, setPlanOpen] = useState(false);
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
        [retries, setRetries] = useState(0),
        [receipt, setReceipt] = useState<S["TriggerReceipt"] | null>(null);
    const triggerKey = useRef<{ plan: string; key: string }>();
    const plans = usePlanList(workspace.id, signal);
    const runtimes = useCollectionPage({
        queryKey: ["workspace", workspace.id, "plan-runtimes"],
        queryFn: ({ pageParam, signal: q }) => runtimeApi.list(workspace.id, pageParam, AbortSignal.any([signal, q])),
    });
    const runtimeOptions = useSelectedOptions(
        ["workspace", workspace.id, "runtime"],
        runtimeIds,
        runtimes.data?.items ?? [],
        (row) => row.id,
        (id, qs) => runtimeApi.detail(workspace.id, id, AbortSignal.any([qs, signal])),
    );
    const status = useQuery({
        queryKey: ["workspace", workspace.id, "plan-status", receipt?.runId],
        queryFn: ({ signal: q }) =>
            request<S["RunDTO"]>(base + "/runs/" + receipt!.runId, "GET", undefined, AbortSignal.any([signal, q])),
        enabled: !!receipt,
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
    const refresh = () => cache.invalidateQueries({ queryKey: ["workspace", workspace.id, "plans"] });
    const edit = (p: Plan | null) => {
        setPlanOpen(true);
        setEditing(p);
        setName(p?.name ?? "");
        setSuite(p?.suiteVersionId ?? "");
        setEnvironment(p?.environmentVersionId ?? "");
        setRoles(p?.roleKeys.join(", ") ?? "reader");
        setVariables(JSON.stringify(p?.variables ?? {}, null, 4));
        setBrowsers(p?.browsers ?? ["chromium"]);
        setRuntimeIds(p?.runtimeIds ?? []);
        setPolicy(p?.overlapPolicy ?? "QUEUE");
        setRetries(p?.maxCaseRetries ?? 0);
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
                    complete(TRIGGER_MESSAGES[result.decision]);
                }
            },
            { waitingFrom, signal },
        );
    return (
        <div className="vq-plan-workspace">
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
                <section className="vq-plan-section" aria-labelledby="execution-plan-list">
                    <div className="vq-plan-toolbar">
                        <h2 id="execution-plan-list">{tx("Plan list")}</h2>
                        <div className="vq-plan-actions">
                            <Link to="/runtimes" className="vq-plan-link">
                                {tx("设备登记、共享与凭证投递 / Runtime enrollment and permissions")}
                            </Link>
                            {canEdit && (
                                <Button size="regular" disabled={busy} onClick={() => edit(null)}>
                                    {tx("创建计划 / Create plan")}
                                </Button>
                            )}
                        </div>
                    </div>
                    <p>{tx("计划只保存执行选择；定时由外部调度器调用 HTTP。 / Scheduling is external.")}</p>
                    {(error || plans.error || runtimes.error) && (
                        <p role="alert">{tx(error || plans.error?.message || runtimes.error?.message || "")}</p>
                    )}
                    {requested.data && !rows.some((row) => row.id === requested.data.id) && (
                        <section aria-label={tx("执行计划")}>
                            <strong>{requested.data.name}</strong>
                            {canEdit && <Button onClick={() => edit(requested.data)}>{tx("Edit")}</Button>}
                            {canExecute && !requested.data.archived && (
                                <Button onClick={(event) => void trigger(requested.data, event.currentTarget)}>
                                    {tx("触发 / Trigger")}
                                </Button>
                            )}
                        </section>
                    )}
                    {(plans.isPending || (requestedPlanId && requested.isPending)) && (
                        <p role="status">{tx("加载计划 / Loading plans…")}</p>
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
                            <section className="table-scroll" aria-label={tx("Plan list")} tabIndex={0}>
                                <table className="vq-plan-table" aria-label={tx("Plan list")}>
                                    <colgroup>
                                        <col className="vq-plan-name-column" />
                                        <col className="vq-plan-policy-column" />
                                        <col className="vq-plan-revision-column" />
                                        <col className="vq-plan-status-column" />
                                        <col className="vq-plan-actions-column" />
                                    </colgroup>
                                    <thead>
                                        <tr>
                                            <th scope="col">{tx("Plan name")}</th>
                                            <th scope="col">{tx("Overlap policy")}</th>
                                            <th scope="col">{tx("Revision")}</th>
                                            <th scope="col">{tx("Status")}</th>
                                            <th scope="col">{tx("Actions")}</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {planView.filteredCount === 0 && (
                                            <tr>
                                                <td className="vq-table-empty" colSpan={5}>
                                                    {tx(
                                                        planView.search
                                                            ? "No matching execution plans."
                                                            : "No execution plans yet.",
                                                    )}
                                                </td>
                                            </tr>
                                        )}
                                        {planView.rows.map((p) => (
                                            <tr key={p.id}>
                                                <th scope="row">{p.name}</th>
                                                <td>{tx(`Overlap: ${p.overlapPolicy}`)}</td>
                                                <td>{p.revision}</td>
                                                <td>{tx(p.archived ? "归档 / Archived" : "Active plan")}</td>
                                                <td>
                                                    <div className="vq-plan-actions">
                                                        {canEdit && !p.archived && (
                                                            <>
                                                                <Button
                                                                    size="compact"
                                                                    tone="secondary"
                                                                    disabled={busy}
                                                                    onClick={() => edit(p)}
                                                                >
                                                                    {tx("编辑 / Edit")}
                                                                </Button>
                                                                <Button
                                                                    size="compact"
                                                                    tone="danger"
                                                                    disabled={busy}
                                                                    onClick={(event) =>
                                                                        void archive(p, event.currentTarget)
                                                                    }
                                                                >
                                                                    {tx("归档 / Archive")}
                                                                </Button>
                                                                <Link to={planAgentHref(workspace.id, p.id)}>
                                                                    {tx("Discuss with Test Agent")}
                                                                </Link>
                                                            </>
                                                        )}
                                                        {canExecute && !p.archived && (
                                                            <Button
                                                                size="compact"
                                                                disabled={busy}
                                                                onClick={(event) =>
                                                                    void trigger(p, event.currentTarget)
                                                                }
                                                            >
                                                                {tx("触发 / Trigger")}
                                                            </Button>
                                                        )}
                                                    </div>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </section>
                        </DataTable>
                    )}
                </section>
                {receipt && (
                    <section className="vq-plan-section" aria-label={tx("Trigger status")}>
                        <h2>{tx("Trigger status")}</h2>
                        <p role="status">
                            {[
                                tx(`Decision: ${receipt.decision}`),
                                status.data && tx(`Run state: ${status.data.state}`),
                                status.data?.outcome && tx(`Run outcome: ${status.data.outcome}`),
                                status.data?.source && tx(`Run source: ${status.data.source}`),
                                status.data?.reasonCode,
                            ]
                                .filter(Boolean)
                                .join(" · ")}
                        </p>
                        {status.error && <p role="alert">{tx(status.error.message)}</p>}
                        <div className="vq-plan-actions">
                            <Link to={`/reports?runId=${receipt.runId}&workspaceId=${workspace.id}`}>
                                {tx("运行报告 / Run report")}
                            </Link>
                            {canExecute && status.data?.state !== "FINISHED" && (
                                <Button
                                    size="compact"
                                    tone="danger"
                                    disabled={busy}
                                    onClick={(event) =>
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
                                            { waitingFrom: event.currentTarget, signal },
                                        )
                                    }
                                >
                                    {tx("取消运行 / Cancel Run")}
                                </Button>
                            )}
                        </div>
                    </section>
                )}
                {canEdit && (
                    <FormDialog
                        open={planOpen}
                        onOpenChange={setPlanOpen}
                        title={editing ? tx("编辑计划 / Edit plan") : tx("创建计划 / Create plan")}
                        busy={busy}
                    >
                        <form
                            className="vq-plan-section"
                            aria-label={tx("Execution plan form")}
                            onSubmit={(e) => {
                                e.preventDefault();
                                void act(
                                    async (complete) => {
                                        let parsedVariables: Write["variables"];
                                        try {
                                            parsedVariables = JSON.parse(variables);
                                        } catch {
                                            throw new ApiError(
                                                "INVALID_JSON",
                                                "Plan variables must be valid JSON.",
                                                400,
                                                "",
                                            );
                                        }
                                        const body: Write = {
                                            name,
                                            suiteVersionId: suite,
                                            environmentVersionId: environment,
                                            roleKeys: roles
                                                .split(",")
                                                .map((r) => r.trim())
                                                .filter(Boolean),
                                            browsers: browsers as Write["browsers"],
                                            runtimeIds,
                                            overlapPolicy: policy,
                                            maxCaseRetries: retries,
                                            variables: parsedVariables,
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
                                    maxLength={160}
                                    value={name}
                                    onChange={(e) => setName(e.target.value)}
                                />
                            </Field>
                            <div className="vq-plan-fields">
                                <VersionSelector
                                    workspace={workspace.id}
                                    kind="SUITE"
                                    value={suite}
                                    onChange={setSuite}
                                    signal={signal}
                                />
                                <VersionSelector
                                    workspace={workspace.id}
                                    kind="ENVIRONMENT"
                                    value={environment}
                                    onChange={setEnvironment}
                                    signal={signal}
                                />
                            </div>
                            <div className="vq-plan-fields">
                                <Field
                                    label={tx("Plan roles")}
                                    hint={tx("Separate environment role keys with commas.")}
                                    required
                                >
                                    <input required value={roles} onChange={(e) => setRoles(e.target.value)} />
                                </Field>
                                <Field
                                    label={tx("Plan variables")}
                                    longHint={tx("Enter a JSON object with values to use at the start of each run.")}
                                    htmlFor="plan-variables"
                                    required
                                >
                                    <textarea
                                        id="plan-variables"
                                        aria-required="true"
                                        rows={3}
                                        value={variables}
                                        onChange={(e) => setVariables(e.target.value)}
                                    />
                                </Field>
                            </div>
                            <div className="vq-plan-fields">
                                <fieldset aria-describedby="plan-browser-help">
                                    <legend>
                                        <span className="vq-field-label">
                                            <span className="vq-field-required" aria-hidden="true">
                                                *
                                            </span>
                                            {tx("浏览器 / Browsers")}
                                        </span>
                                    </legend>
                                    <div className="vq-plan-choices">
                                        {["chromium", "firefox", "webkit"].map((b) => (
                                            <label key={b} className="check">
                                                <input
                                                    type="checkbox"
                                                    checked={browsers.includes(b)}
                                                    onChange={(e) =>
                                                        setBrowsers(
                                                            e.target.checked
                                                                ? [...browsers, b]
                                                                : browsers.filter((v) => v !== b),
                                                        )
                                                    }
                                                />
                                                {b}
                                            </label>
                                        ))}
                                    </div>
                                    <small id="plan-browser-help" className="vq-field-hint">
                                        {tx("Select one or more browsers.")}
                                    </small>
                                </fieldset>
                                <fieldset aria-describedby="plan-runtimes-help">
                                    <legend>
                                        <span className="vq-field-label">
                                            <span className="vq-field-required" aria-hidden="true">
                                                *
                                            </span>
                                            {tx("执行设备 / Runtimes")}
                                        </span>
                                    </legend>
                                    <div className="vq-plan-choices">
                                        {runtimeOptions.map((r) => (
                                            <label key={r.id} className="check">
                                                <input
                                                    type="checkbox"
                                                    checked={runtimeIds.includes(r.id)}
                                                    onChange={(e) =>
                                                        setRuntimeIds(
                                                            e.target.checked
                                                                ? [...runtimeIds, r.id]
                                                                : runtimeIds.filter((v) => v !== r.id),
                                                        )
                                                    }
                                                />
                                                {r.name} · {tx(`Trust: ${r.trustStatus}`)}
                                            </label>
                                        ))}
                                        {runtimeIds
                                            .filter((id) => !runtimeOptions.some((r) => r.id === id))
                                            .map((id) => (
                                                <label key={id} className="check">
                                                    <input
                                                        type="checkbox"
                                                        checked
                                                        onChange={() =>
                                                            setRuntimeIds(runtimeIds.filter((v) => v !== id))
                                                        }
                                                    />
                                                    {id}
                                                </label>
                                            ))}
                                    </div>
                                    <CollectionControls
                                        label={tx("更多设备 / More Runtimes")}
                                        view={runtimes.view}
                                        busy={runtimes.isFetching}
                                    />
                                    <small id="plan-runtimes-help" className="vq-field-hint">
                                        {tx("Select one or more devices.")}
                                    </small>
                                </fieldset>
                            </div>
                            <div className="vq-plan-fields">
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
                                        value={policy}
                                        onValueChange={(next) => setPolicy(next as Write["overlapPolicy"])}
                                    >
                                        {(["QUEUE", "SKIP", "REJECT"] as const).map((value) => (
                                            <SelectItem key={value} value={value}>
                                                {tx(`Overlap: ${value}`)}
                                            </SelectItem>
                                        ))}
                                    </Select>
                                </Field>
                                <Field
                                    label={tx("整用例重试 / Case retries")}
                                    hint={tx("Maximum retries for an eligible case.")}
                                    htmlFor="plan-case-retries"
                                    required
                                >
                                    <Select
                                        id="plan-case-retries"
                                        appearance="default-dropdown"
                                        escapeClosesSelectOnly
                                        required
                                        value={String(retries)}
                                        onValueChange={(next) => setRetries(Number(next))}
                                    >
                                        <SelectItem value="0">0</SelectItem>
                                        <SelectItem value="1">1</SelectItem>
                                    </Select>
                                </Field>
                            </div>
                            <div className="vq-plan-actions">
                                <Button
                                    size="regular"
                                    type="submit"
                                    disabled={busy || !suite || !environment || !runtimeIds.length || !browsers.length}
                                >
                                    {tx("保存计划 / Save plan")}
                                </Button>
                                {editing && (
                                    <Button size="regular" tone="secondary" onClick={() => edit(null)}>
                                        {tx("新建 / New plan")}
                                    </Button>
                                )}
                            </div>
                        </form>
                    </FormDialog>
                )}
            </SettingsPanel>
            {canManageAccounts && (
                <ServiceAccounts workspace={workspace.id} signal={signal} tab={tab} activate={setTab} />
            )}
        </div>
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
    tab = "tokens",
    activate,
}: {
    workspace: string;
    signal: AbortSignal;
    executionOnly?: boolean;
    tab?: "plans" | "accounts" | "tokens";
    activate?: (tab: "plans" | "accounts" | "tokens") => void;
}) {
    const { language } = useAppLocale();
    const base = `/workspaces/${workspace}/service-accounts`,
        cache = useQueryClient();
    const { busy, error, submit } = useAction();
    const [createOpen, setCreateOpen] = useState(false);
    const [issueOpen, setIssueOpen] = useState(false);
    const [account, setAccount] = useState(""),
        [name, setName] = useState(""),
        [delivery, setDelivery] = useState<{ id: string; secret: string; visible: boolean }>(),
        [purpose, setPurpose] = useState<S["ServiceTokenDTO"]["purpose"]>("EXECUTION"),
        [scopes, setScopes] = useState<string[]>(["trigger", "read", "cancel"]),
        [planIds, setPlanIds] = useState<string[]>([]);
    const planChoices = usePlanList(workspace, signal, false);
    const plans = useSelectedOptions(
        ["workspace", workspace, "token-plan"],
        planIds,
        planChoices.data?.items ?? [],
        (row) => row.id,
        (id, qs) =>
            request<Plan>(
                "/workspaces/" + workspace + "/execution-plans/" + encodeURIComponent(id),
                "GET",
                undefined,
                AbortSignal.any([qs, signal]),
            ),
    );
    const accounts = useCollectionPage({
        queryKey: ["workspace", workspace, "service-accounts"],
        queryFn: ({ pageParam, signal: q }) =>
            request<Page<S["ServiceAccountDTO"]>>(
                base + pageQueryString(pageParam),
                "GET",
                undefined,
                AbortSignal.any([signal, q]),
            ),
    });
    const accountOptions = useSelectedOptions(
        ["workspace", workspace, "account"],
        [account],
        accounts.data?.items ?? [],
        (row) => row.id,
        async (id, qs) =>
            (
                await request<Page<S["ServiceAccountDTO"]>>(
                    base + pageQueryString({ id, size: 1 }),
                    "GET",
                    undefined,
                    AbortSignal.any([qs, signal]),
                )
            ).items[0],
    );
    const tokens = useCollectionPage({
        queryKey: ["workspace", workspace, "service-tokens", account, executionOnly],
        queryFn: ({ pageParam, signal: qs }) =>
            request<S["ServiceTokenPage"]>(
                base +
                    "/" +
                    account +
                    "/tokens" +
                    pageQueryString({ ...pageParam, purpose: executionOnly ? "EXECUTION" : undefined }),
                "GET",
                undefined,
                AbortSignal.any([signal, qs]),
            ),
        enabled: !!account,
    });
    const formatDate = (value: string) => new Date(value).toLocaleString(language, { timeZone: "Asia/Shanghai" });
    // Search and download share the token metadata projection already displayed by the UI; the secret delivered
    // once at issuance never enters the table data.
    const tokenPurpose = ({ purpose }: S["ServiceTokenMetadata"]) => tx(`Token purpose: ${purpose}`);
    const tokenOperations = ({ purpose, operations }: S["ServiceTokenMetadata"]) =>
        operations
            .map((operation) => (purpose === "EXECUTION" ? tx(`Token scope: ${operation}`) : operation))
            .join(", ") || "—";
    const tokenStatus = ({ revoked, consumed }: S["ServiceTokenMetadata"]) =>
        [
            revoked && tx("Token state: revoked"),
            consumed && tx("Token state: consumed"),
            !revoked && !consumed && tx("Token state: issued"),
        ]
            .filter(Boolean)
            .join(" · ");
    const visibleTokens = tokens.data?.items;
    const tokenView = { ...tokens.view, rows: visibleTokens ?? [] };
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
    const choices =
        purpose === "EXECUTION"
            ? ["trigger", "read", "cancel"]
            : [
                  "expired-leases/reap",
                  "fixture-cleanups/reconcile",
                  "capacity/reconcile",
                  "artifacts/expire",
                  "lifecycle/expire",
              ];
    return (
        <section
            className="vq-plan-section vq-plan-identities"
            aria-label={tx("Service accounts")}
            hidden={tab === "plans"}
        >
            <div className="vq-plan-toolbar">
                <h2>{tx(tab === "accounts" ? "Service accounts" : "Service tokens")}</h2>
                {!executionOnly && (
                    <Button size="regular" disabled={busy} onClick={() => setCreateOpen(true)}>
                        {tx("创建账号 / Create account")}
                    </Button>
                )}
            </div>
            {accounts.isPending && <p role="status">{tx("Loading service accounts…")}</p>}
            {accounts.isSuccess && !accounts.data.items.length && <p>{tx("No service accounts yet.")}</p>}
            {(error || accounts.error || tokens.error) && (
                <p role="alert">{tx(error || accounts.error?.message || tokens.error?.message || "")}</p>
            )}
            <ServiceFormContainer
                direct={executionOnly}
                open={createOpen}
                onOpenChange={setCreateOpen}
                title={tx("创建账号 / Create account")}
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
                        <input required maxLength={160} value={name} onChange={(e) => setName(e.target.value)} />
                    </Field>
                    <Button size="regular" type="submit" disabled={busy}>
                        {tx("创建账号 / Create account")}
                    </Button>
                </form>
            </ServiceFormContainer>
            {!executionOnly && (
                <SettingsPanel tab="accounts" selected={tab} prefix="execution-management">
                    {!accounts.isError && (
                        <DataTable
                            label={tx("Service accounts")}
                            view={{ ...accounts.view, rows: accounts.data?.items ?? [] }}
                            searchLabel={tx("Search service accounts")}
                            busy={busy || accounts.isFetching}
                            exportAllowed={canExportWorkspaceTable("ADMIN")}
                            exportColumns={[
                                { label: tx("Service account name"), value: (row) => row.name },
                                { label: tx("Status"), value: (row) => tx(row.disabled ? "Disabled" : "Enabled") },
                            ]}
                        >
                            <div className="table-scroll">
                                <table aria-label={tx("Service accounts")}>
                                    <thead>
                                        <tr>
                                            <th scope="col">{tx("Service account name")}</th>
                                            <th scope="col">{tx("Status")}</th>
                                            <th scope="col">{tx("Actions")}</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {!accounts.data?.items.length && (
                                            <tr>
                                                <td colSpan={3} className="vq-table-empty">
                                                    {tx(
                                                        accounts.view.search
                                                            ? "No matching service accounts."
                                                            : "No service accounts yet.",
                                                    )}
                                                </td>
                                            </tr>
                                        )}
                                        {accounts.data?.items.map((row) => (
                                            <tr key={row.id}>
                                                <th scope="row">{row.name}</th>
                                                <td>{tx(row.disabled ? "Disabled" : "Enabled")}</td>
                                                <td>
                                                    <Button
                                                        size="compact"
                                                        tone="secondary"
                                                        disabled={busy}
                                                        onClick={() => {
                                                            setAccount(row.id);
                                                            setDelivery(undefined);
                                                            activate?.("tokens");
                                                        }}
                                                    >
                                                        {tx("Manage service tokens")}
                                                    </Button>
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </DataTable>
                    )}
                </SettingsPanel>
            )}
            <ServiceTokenPanel direct={executionOnly} selected={tab}>
                <div className="vq-plan-toolbar">
                    <Field
                        label={tx("Service account")}
                        hint={tx("Choose an account to manage its tokens.")}
                        htmlFor="plan-service-account"
                    >
                        <Select
                            id="plan-service-account"
                            appearance="default-dropdown"
                            disabled={busy}
                            value={account}
                            placeholder={tx("选择账号 / Select account")}
                            onValueChange={(next) => {
                                setAccount(next === UNSELECTED ? "" : next);
                                setDelivery(undefined);
                            }}
                        >
                            <SelectItem value={UNSELECTED}>{tx("选择账号 / Select account")}</SelectItem>
                            {accountOptions.map((a) => (
                                <SelectItem key={a.id} value={a.id} disabled={executionOnly && a.disabled}>
                                    {a.name}
                                    {a.disabled ? tx(" (disabled)") : ""}
                                </SelectItem>
                            ))}
                        </Select>
                    </Field>
                    <div className="vq-plan-actions">
                        <CollectionControls
                            label={tx("更多账号 / More accounts")}
                            view={accounts.view}
                            busy={accounts.isFetching}
                        />
                        {account && accountOptions.some((row) => row.id === account && !row.disabled) && (
                            <Button
                                size="compact"
                                tone="danger"
                                disabled={busy}
                                onClick={(event) =>
                                    void act(
                                        async (complete) => {
                                            await request(base + "/" + account + "/disable", "POST", {}, signal);
                                            if (!signal.aborted) {
                                                setAccount("");
                                                complete(
                                                    "Service account disabled; its devices can no longer authenticate.",
                                                );
                                            }
                                            await accounts.refetch();
                                        },
                                        { waitingFrom: event.currentTarget, signal },
                                    )
                                }
                            >
                                {tx("禁用账号 / Disable account")}
                            </Button>
                        )}
                    </div>
                </div>
                {account && (
                    <>
                        {accountOptions.some((row) => row.id === account && !row.disabled) && !executionOnly && (
                            <Button size="regular" disabled={busy} onClick={() => setIssueOpen(true)}>
                                {tx("签发令牌 / Issue token")}
                            </Button>
                        )}
                        <ServiceFormContainer
                            title={tx("签发令牌 / Issue token")}
                            direct={executionOnly}
                            open={issueOpen}
                            onOpenChange={setIssueOpen}
                            busy={busy}
                            onAfterClose={() =>
                                setDelivery((current) => (current ? { ...current, visible: true } : current))
                            }
                        >
                            <form
                                className="vq-plan-section"
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    void act(
                                        async (complete) => {
                                            const { id, token } = await request<S["ServiceTokenDTO"]>(
                                                base + "/" + account + "/tokens",
                                                "POST",
                                                {
                                                    purpose,
                                                    ...(purpose !== "RUNTIME_ENROLLMENT" ? { operations: scopes } : {}),
                                                    ...(purpose === "EXECUTION" ? { planIds } : {}),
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
                                                if (executionOnly)
                                                    setDelivery((current) =>
                                                        current?.id === id ? { ...current, visible: true } : current,
                                                    );
                                                else setIssueOpen(false);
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
                                        hint={tx("Select the permitted use before issuing a token.")}
                                        htmlFor="plan-token-purpose"
                                        required
                                    >
                                        <Select
                                            id="plan-token-purpose"
                                            appearance="default-dropdown"
                                            required
                                            disabled={busy}
                                            value={purpose}
                                            onValueChange={(next) => {
                                                setPurpose(next as S["ServiceTokenDTO"]["purpose"]);
                                                setScopes([]);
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
                                <p>
                                    {purpose === "RUNTIME_ENROLLMENT"
                                        ? tx("10 分钟内一次登记 / One enrollment within 10 minutes")
                                        : tx("有效期 24 小时，可立即吊销 / Expires in 24 hours; revocable")}
                                </p>
                                {purpose !== "RUNTIME_ENROLLMENT" && (
                                    <fieldset disabled={busy}>
                                        <legend>{tx("操作 / Operations")}</legend>
                                        <div className="vq-plan-choices">
                                            {choices.map((operation) => (
                                                <label key={operation} className="check">
                                                    <input
                                                        type="checkbox"
                                                        checked={scopes.includes(operation)}
                                                        onChange={(e) =>
                                                            setScopes(
                                                                e.target.checked
                                                                    ? [...scopes, operation]
                                                                    : scopes.filter((s) => s !== operation),
                                                            )
                                                        }
                                                    />
                                                    {purpose === "EXECUTION"
                                                        ? tx(`Token scope: ${operation}`)
                                                        : operation}
                                                </label>
                                            ))}
                                        </div>
                                    </fieldset>
                                )}
                                {purpose === "EXECUTION" && (
                                    <fieldset disabled={busy}>
                                        <legend>{tx("授权计划 / Allowed plans")}</legend>
                                        <small>
                                            {tx(
                                                "服务仅能使用自己拥有或所有者共享到空间的设备。 / Service-owned or " +
                                                    "explicitly Workspace-shared Runt" +
                                                    "imes only.",
                                            )}
                                        </small>
                                        <div className="vq-plan-choices">
                                            <CollectionControls label={tx("执行计划")} view={planChoices.view} />
                                            {plans.map((p) => (
                                                <label key={p.id} className="check">
                                                    <input
                                                        type="checkbox"
                                                        checked={planIds.includes(p.id)}
                                                        onChange={(e) =>
                                                            setPlanIds(
                                                                e.target.checked
                                                                    ? [...planIds, p.id]
                                                                    : planIds.filter((id) => id !== p.id),
                                                            )
                                                        }
                                                    />
                                                    {p.name}
                                                </label>
                                            ))}
                                        </div>
                                    </fieldset>
                                )}
                                <Button
                                    size="regular"
                                    type="submit"
                                    disabled={
                                        busy ||
                                        (purpose !== "RUNTIME_ENROLLMENT" && !scopes.length) ||
                                        (purpose === "EXECUTION" && !planIds.length)
                                    }
                                >
                                    {tx("签发令牌 / Issue token")}
                                </Button>
                            </form>
                        </ServiceFormContainer>
                        {delivery?.visible && (
                            <FormDialog
                                open={true}
                                onOpenChange={(open) => {
                                    if (!open) setDelivery(undefined);
                                }}
                                title={tx("One-time token")}
                            >
                                <section className="vq-token-delivery" aria-label={tx("One-time token")}>
                                    <p>{tx("仅显示一次，请保存到 CI 秘密变量。 / Shown once; save in CI secrets.")}</p>
                                    <output>{delivery.secret}</output>
                                    <Button size="compact" tone="secondary" onClick={() => setDelivery(undefined)}>
                                        {tx("关闭令牌 / Dismiss token")}
                                    </Button>
                                </section>
                            </FormDialog>
                        )}
                        {tokens.isPending && <p role="status">{tx("Loading tokens…")}</p>}
                        {!tokens.isError && (
                            <DataTable
                                label={tx("Service tokens")}
                                view={tokenView}
                                searchLabel={tx("Search service tokens")}
                                busy={busy || tokens.isFetching || tokens.isError}
                                exportColumns={[
                                    { label: tx("Token ID"), value: ({ id }) => id },
                                    { label: tx("Token purpose"), value: tokenPurpose },
                                    { label: tx("Token expiry"), value: ({ expiresAt }) => formatDate(expiresAt) },
                                    { label: tx("操作 / Operations"), value: tokenOperations },
                                    {
                                        label: tx("授权计划 / Allowed plans"),
                                        value: ({ planIds }) => planIds.join(", ") || "—",
                                    },
                                    { label: tx("Status"), value: tokenStatus },
                                ]}
                            >
                                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard scroll entry. */}
                                <section className="table-scroll" aria-label={tx("Service tokens")} tabIndex={0}>
                                    <table className="vq-plan-table vq-token-table" aria-label={tx("Service tokens")}>
                                        <thead>
                                            <tr>
                                                <th scope="col">{tx("Token ID")}</th>
                                                <th scope="col">{tx("Token purpose")}</th>
                                                <th scope="col">{tx("Token expiry")}</th>
                                                <th scope="col">{tx("操作 / Operations")}</th>
                                                <th scope="col">{tx("授权计划 / Allowed plans")}</th>
                                                <th scope="col">{tx("Status")}</th>
                                                <th scope="col">{tx("Actions")}</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {tokenView.filteredCount === 0 && (
                                                <tr>
                                                    <td className="vq-table-empty" colSpan={7}>
                                                        {tx(
                                                            tokenView.search
                                                                ? "No matching service tokens."
                                                                : "No tokens issued for this account.",
                                                        )}
                                                    </td>
                                                </tr>
                                            )}
                                            {tokenView.rows.map((token) => (
                                                <tr key={token.id}>
                                                    <th scope="row">{token.id}</th>
                                                    <td>{tokenPurpose(token)}</td>
                                                    <td>
                                                        <time dateTime={token.expiresAt}>
                                                            {formatDate(token.expiresAt)}
                                                        </time>
                                                    </td>
                                                    <td>{tokenOperations(token)}</td>
                                                    <td>{token.planIds.join(", ") || "—"}</td>
                                                    <td>{tokenStatus(token)}</td>
                                                    <td>
                                                        {!token.revoked && (
                                                            <Button
                                                                size="compact"
                                                                tone="danger"
                                                                disabled={busy}
                                                                onClick={(event) =>
                                                                    void revokeToken(token.id, event.currentTarget)
                                                                }
                                                            >
                                                                {tx("吊销 / Revoke")}
                                                            </Button>
                                                        )}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </section>
                            </DataTable>
                        )}
                    </>
                )}
            </ServiceTokenPanel>
        </section>
    );
}

/**
 * The Agent execution-capability entry renders the form directly, while the console wraps the same form in a
 * controlled dialog and passes through the close callback needed for token delivery.
 */
function ServiceFormContainer({
    title,
    direct,
    open,
    onOpenChange,
    busy,
    onAfterClose,
    children,
}: {
    title: string;
    direct: boolean;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    busy: boolean;
    onAfterClose?: () => void;
    children: ReactNode;
}) {
    return direct ? (
        children
    ) : (
        <FormDialog open={open} onOpenChange={onOpenChange} title={title} busy={busy} onAfterClose={onAfterClose}>
            {children}
        </FormDialog>
    );
}

function ServiceTokenPanel({ direct, selected, children }: { direct: boolean; selected: string; children: ReactNode }) {
    return direct ? (
        children
    ) : (
        <SettingsPanel tab="tokens" selected={selected} prefix="execution-management">
            {children}
        </SettingsPanel>
    );
}
