import { Checkbox } from "@veriq/ui";
import { StatusTag } from "../../components/StatusTag";
import { TableActionCell, TableActionHeader } from "../../components/TableActions";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspaces/workspace-access";
import { useCollectionPage, useSelectedOptions } from "../../components/collection-page";
/**
 * Workspace settings and the full AI page share the same model directory and management form; the configuration
 * entry queries only providers, while call history and generation inputs are owned by the original page.
 */
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PlatformComponents } from "@veriq/contracts";
import { ApiError } from "../../transport/api";
import { useRequestLifetime } from "../../transport/request-lifetime";
import type { Workspace } from "../workspaces/adapters";
import icons from "../../styles/admin-icons.svg?no-inline";
import { Button, IconButton } from "../../components/Button";
import { FormDialog } from "../../components/FormDialog";
import { modalPageFocusFallback } from "../../components/modal-escape";
import { retryTable } from "../../components/ErrorState";
import { Field } from "../../components/Field";
import { nonBlankTextPattern } from "../../components/inline-form-validation";
import { Select, SelectItem } from "../../components/Select";
import { tx, useAppLocale } from "../../i18n/locale";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { TableFilters } from "../../components/TableFilters";
import { useOperationFeedback } from "../../components/operation-feedback";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { CloudAiAdapter, type AiAdapter, type Generation, type Provider } from "./adapters";
import { aiI18n, connectionFailure } from "./i18n";
import "./ai.css";

type S = PlatformComponents["schemas"];
const defaultOutputTokens = 128_000;
const budgetFields = [
    { name: "monthlyBudgetUsd", label: "monthly", hint: "monthlyHint", minimum: 0, maximum: 10000, step: "any" },
    { name: "inputUsdPerMillion", label: "inputRate", hint: "inputRateHint", minimum: 0, maximum: 1000, step: "any" },
    {
        name: "outputUsdPerMillion",
        label: "outputRate",
        hint: "outputRateHint",
        minimum: 0,
        maximum: 1000,
        step: "any",
    },
    {
        name: "maxOutputTokens",
        label: "outputLimit",
        hint: "outputLimitHint",
        minimum: 32,
        maximum: defaultOutputTokens,
        step: 1,
    },
    { name: "maxRequestUsd", label: "requestLimit", hint: "requestLimitHint", minimum: 0, maximum: 5, step: "any" },
] as const;
type BudgetField = (typeof budgetFields)[number]["name"];
type ProviderForm = Omit<S["ProviderWrite"], BudgetField | "apiKey"> & Record<BudgetField, string>;

const defaults: ProviderForm = {
    name: "",
    adapter: "OPENAI_COMPATIBLE",
    baseURL: "https://api.openai.com/v1",
    model: "",
    enabled: false,
    supportsImages: false,
    monthlyBudgetUsd: "1",
    inputUsdPerMillion: "1",
    outputUsdPerMillion: "2",
    maxOutputTokens: String(defaultOutputTokens),
    maxRequestUsd: "0.5",
};
const namePattern = nonBlankTextPattern(160);
const endpointPattern =
    String.raw`(?=.{1,2048}$)[Hh][Tt][Tt][Pp][Ss]?://(?:\[[0-9A-Fa-f:.]+\]|[^:@%\/\s?#\\\[\]]+)` +
    String.raw`(?::[0-9]+)?(?:/(?:%[0-9A-Fa-f]{2}|[^%\s?#\\])*)?`;
const keyPattern = nonBlankTextPattern(4096);
/**
 * The directory and writes share the workspace cancellation signal; leaving the settings tab or unmounting the
 * desktop view also terminates the model requests owned by this mount.
 */
export function useProviderDirectory(
    workspace: Workspace,
    adapter: AiAdapter,
    signal: AbortSignal,
    filters: { adapter?: Provider["adapter"]; enabled?: boolean } = {},
) {
    const { t } = useTranslation("ai", { i18n: aiI18n });
    const { showPending, showFailure } = useOperationFeedback();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const providers = useCollectionPage({
        sorting: { table: "providers", fields: { enabled: t("status"), createdAt: tx("Created") } },
        queryKey: ["workspace", workspace.id, "ai", "providers", filters],
        queryFn: ({ pageParam, signal: request }) =>
            adapter.providers({ ...pageParam, ...filters }, AbortSignal.any([signal, request])),
    });
    // Reads keep inline failure and retry entries, while writes report uniformly after the server completes;
    // calls that judge the business result themselves pass an empty result to avoid duplicate notices.
    const action = async <T,>(
        fn: () => Promise<T>,
        result?: string | null,
        onSuccess?: (value: T) => void,
        onDismiss?: () => void,
    ) => {
        if (busy || signal.aborted) return;
        const trigger = document.activeElement;
        const feedback =
            !!result && trigger instanceof HTMLElement
                ? showPending(tx("Working…"), { trigger, onClose: () => {}, dismissible: false })
                : undefined;
        const dismiss = () => feedback?.dismiss();
        signal.addEventListener("abort", dismiss, { once: true });
        setBusy(true);
        setError("");
        try {
            const value = await fn();
            if (!signal.aborted) {
                if (result) feedback?.complete("success", result, undefined, onDismiss);
                else feedback?.dismiss();
                onSuccess?.(value);
            }
        } catch (e) {
            if (!signal.aborted) {
                const message = e instanceof Error ? e.message : t("failed");
                if (result === undefined) setError(message);
                else if (feedback) feedback.complete("failure", message);
                else showFailure(message);
            }
        } finally {
            signal.removeEventListener("abort", dismiss);
            if (!signal.aborted) setBusy(false);
        }
    };
    // A failed retry must not expose the cached directory from before the last access denial.
    const [deniedAt, setDeniedAt] = useState(0);
    const denied = providers.error instanceof ApiError && [401, 403, 404].includes(providers.error.status);
    const accessDenied = denied || (deniedAt > 0 && providers.dataUpdatedAt <= deniedAt);
    useLayoutEffect(() => {
        if (denied) setDeniedAt(providers.errorUpdatedAt);
    }, [denied, providers.errorUpdatedAt]);
    const rows = accessDenied ? [] : (providers.data?.items ?? []);
    const refreshProviders = async () => {
        const result = await providers.refetch();
        return result.data?.items ?? [];
    };
    const manage = !accessDenied && hasWorkspacePermission(workspace, "manage_workspace") && !workspace.archived;
    return { adapter, signal, providers, rows, refreshProviders, manage, accessDenied, busy, error, setError, action };
}

/**
 * Only an idempotent replay can return a test that is still running; use its generation ID to read the terminal
 * state, and after the bounded wait keep a dismissible in-progress state.
 */
export async function trackAiGeneration(
    adapter: AiAdapter,
    response: Generation,
    signal: AbortSignal,
): Promise<Generation> {
    if (response.status !== "RUNNING") return response;
    const limit = AbortSignal.timeout(40_000);
    const tracking = AbortSignal.any([signal, limit]);
    let result = response;
    try {
        while (result.status === "RUNNING") {
            tracking.throwIfAborted();
            await new Promise<void>((resolve, reject) => {
                const timer = window.setTimeout(() => {
                    tracking.removeEventListener("abort", abort);
                    resolve();
                }, 1000);
                function abort() {
                    window.clearTimeout(timer);
                    reject(tracking.reason);
                }
                tracking.addEventListener("abort", abort, { once: true });
            });
            result = await adapter.get(response.id, tracking);
        }
    } catch (error) {
        if (!limit.aborted || signal.aborted) throw error;
    }
    return result;
}

/**
 * The settings tab creates only the cloud provider adapter. Add/edit uses a central dialog, with connection and
 * budget each in their own group; the main page lists saved Providers in a table with name search and adapter and
 * status filters. A connection test shows the real status of this call, and switching spaces or leaving the tab
 * clears unsubmitted keys.
 */
export function WorkspaceAiProviders({ workspace }: { workspace: Workspace }) {
    const lifetime = useRequestLifetime(useWorkspace().signal);
    return lifetime ? (
        <ProviderDirectory key={workspace.id} workspace={workspace} parentSignal={lifetime.signal} />
    ) : null;
}

function ProviderDirectory({ workspace, parentSignal }: { workspace: Workspace; parentSignal: AbortSignal }) {
    useAppLocale();
    const adapterId = useId();
    const enabledHintId = useId();
    const imageHintId = useId();
    const { showPending } = useOperationFeedback();
    const { t } = useTranslation("ai", { i18n: aiI18n });
    const adapter = useMemo(() => new CloudAiAdapter(workspace.id), [workspace.id]);
    const [adapterFilter, setAdapterFilter] = useState("");
    const [statusFilter, setStatusFilter] = useState("");
    const directory = useProviderDirectory(workspace, adapter, parentSignal, {
        adapter: (adapterFilter || undefined) as Provider["adapter"] | undefined,
        enabled: statusFilter ? statusFilter === "true" : undefined,
    });
    const { providers, rows, refreshProviders, manage, accessDenied, busy, error, action, signal } = directory;
    const [form, setForm] = useState<ProviderForm>(defaults);
    const [editing, setEditing] = useState("");
    const [apiKey, setKey] = useState("");
    const [formOpen, setFormOpen] = useState(false);
    const createButton = useRef<HTMLButtonElement>(null);
    const nameField = useRef<HTMLInputElement>(null);
    const testing = useRef<AbortController>();

    const options = useSelectedOptions(
        ["workspace", workspace.id, "ai-provider"],
        manage && formOpen ? [editing] : [],
        rows,
        (row) => row.id,
        (id, qs) => adapter.provider(id, AbortSignal.any([qs, signal])),
    );
    const editingProvider = options.find((item) => item.id === editing);
    // A saved endpoint can be redacted by the server. Keep the existing disable-only path available.
    const redactedEndpoint =
        !form.enabled && !apiKey && form.baseURL === "[REDACTED]" && editingProvider?.baseURL === form.baseURL;

    /**
     * A synchronous latch prevents the same provider from being replayed before React updates the button; closing
     * the waiting dialog only abandons frontend observation and does not claim the remote side was cancelled.
     */
    const testConnection = (trigger: HTMLButtonElement) => {
        if (busy || signal.aborted || testing.current || !editingProvider?.enabled) return;
        const controller = new AbortController();
        testing.current = controller;
        const requestSignal = AbortSignal.any([signal, controller.signal]);
        const feedback = showPending(t("testing"), { trigger, onClose: () => controller.abort() });
        function release() {
            requestSignal.removeEventListener("abort", abort);
            if (testing.current === controller) testing.current = undefined;
        }
        function abort() {
            feedback.dismiss();
            release();
        }
        requestSignal.addEventListener("abort", abort, { once: true });
        void action(async () => {
            let unresolved = false;
            try {
                const response = await adapter.test(editingProvider.id, crypto.randomUUID(), requestSignal);
                const generation = await trackAiGeneration(adapter, response, requestSignal);
                requestSignal.throwIfAborted();
                unresolved = generation.status === "RUNNING";
                if (unresolved) return;
                if (generation.status === "SUCCEEDED") feedback.complete("success", t("connectionSucceeded"));
                else feedback.complete("failure", connectionFailure(generation.errorCode));
                void refreshProviders();
            } catch (error) {
                if (!requestSignal.aborted) {
                    feedback.complete(
                        "failure",
                        error instanceof ApiError ? connectionFailure(error.code) : t("connectionNetwork"),
                    );
                }
            } finally {
                if (!unresolved) release();
            }
        }, null);
    };

    const applyProvider = (provider: Provider) =>
        setForm({
            name: provider.name,
            adapter: provider.adapter,
            baseURL: provider.baseURL,
            model: provider.model,
            enabled: provider.enabled,
            supportsImages: provider.supportsImages,
            monthlyBudgetUsd: String(provider.monthlyBudgetUsd),
            inputUsdPerMillion: String(provider.inputUsdPerMillion),
            outputUsdPerMillion: String(provider.outputUsdPerMillion),
            maxOutputTokens: String(provider.maxOutputTokens),
            maxRequestUsd: String(provider.maxRequestUsd),
        });

    const selectProvider = (provider: Provider) => {
        setEditing(provider.id);
        applyProvider(provider);
        setKey("");
        setFormOpen(true);
    };

    const resetForm = useCallback(() => {
        setEditing("");
        setForm(defaults);
        setKey("");
    }, []);
    useLayoutEffect(() => {
        if (manage) return;
        setFormOpen(false);
        resetForm();
    }, [manage, resetForm]);

    // Deleting a provider removes both its delete button and the edit trigger in the table.
    const focusAfterRemoval = (control: HTMLElement | null) => {
        if (!control?.isConnected) return;
        const active = document.activeElement;
        // Result dismissal can park focus on the still-open form. Leave any field the user chose alone.
        const formFallback = control === nameField.current && active === control.closest('[role="dialog"]');
        if (active === document.body || active === modalPageFocusFallback() || formFallback)
            control.focus({ preventScroll: true });
    };
    const view = {
        ...providers.view,
        rows: providers.isError ? [] : rows,
        ...(accessDenied && { page: 1, pageCount: 1, filteredCount: 0 }),
    };

    /**
     * The budget column and downloaded file use the same summary, listing the estimated used amount and the
     * available amount in the same order, labeled in the current language.
     */
    const providerBudget = (provider: Provider) =>
        `${t("used")} ${provider.budget.estimatedUsedUsd} · ${t("available")} ${provider.budget.availableUsd}`;

    return (
        <div className="vq-ai">
            {!manage && !accessDenied && <p>{tx("Provider configuration is read-only.")}</p>}
            {manage && (
                <FormDialog
                    open={formOpen}
                    size="wide"
                    onAfterClose={() => focusAfterRemoval(createButton.current)}
                    onOpenChange={(open) => {
                        setFormOpen(open);
                        if (!open) setKey("");
                    }}
                    title={
                        editing && editingProvider ? `${t("editProvider")} · ${editingProvider.name}` : t("newProvider")
                    }
                    description={tx("Configure the model connection, pricing and spending limits.")}
                    busy={busy}
                >
                    <div className="vq-ai vq-ai-provider-dialog">
                        <form
                            className="vq-ai-form"
                            onSubmit={(event) => {
                                event.preventDefault();
                                event.stopPropagation();
                                void action(async () => {
                                    const provider = await adapter.save(
                                        {
                                            ...form,
                                            monthlyBudgetUsd: Number(form.monthlyBudgetUsd),
                                            inputUsdPerMillion: Number(form.inputUsdPerMillion),
                                            outputUsdPerMillion: Number(form.outputUsdPerMillion),
                                            maxOutputTokens: Number(form.maxOutputTokens),
                                            maxRequestUsd: Number(form.maxRequestUsd),
                                            ...(apiKey ? { apiKey } : {}),
                                        },
                                        editing || undefined,
                                        signal,
                                    );
                                    if (signal.aborted) return;
                                    setKey("");
                                    setEditing(provider.id);
                                    applyProvider(provider);
                                    await refreshProviders();
                                }, t("providerSaved"));
                            }}
                        >
                            <fieldset className="vq-ai-form-row" disabled={busy}>
                                <h4>{t("connection")}</h4>
                                <Field label={t("name")} hint={t("providerNameHint")} required>
                                    <input
                                        ref={nameField}
                                        required
                                        pattern={namePattern}
                                        value={form.name}
                                        onChange={(e) => setForm({ ...form, name: e.target.value })}
                                    />
                                </Field>
                                <Field label={t("adapter")} htmlFor={adapterId} hint={t("adapterHint")} required>
                                    <Select
                                        id={adapterId}
                                        appearance="default-dropdown"
                                        required
                                        value={form.adapter}
                                        onValueChange={(value) =>
                                            setForm({ ...form, adapter: value as S["ProviderWrite"]["adapter"] })
                                        }
                                    >
                                        <SelectItem value="OPENAI_COMPATIBLE">OPENAI_COMPATIBLE</SelectItem>
                                        <SelectItem value="ANTHROPIC">ANTHROPIC</SelectItem>
                                    </Select>
                                </Field>
                                <Field label={t("endpoint")} hint={t("endpointHint")} required>
                                    <input
                                        required
                                        type={redactedEndpoint ? "text" : "url"}
                                        pattern={redactedEndpoint ? undefined : endpointPattern}
                                        value={form.baseURL}
                                        onChange={(e) => setForm({ ...form, baseURL: e.target.value })}
                                    />
                                </Field>
                                <Field label={t("model")} hint={t("modelHint")} required>
                                    <input
                                        required
                                        pattern={namePattern}
                                        value={form.model}
                                        onChange={(e) => setForm({ ...form, model: e.target.value })}
                                    />
                                </Field>
                                <Field
                                    label={t("key")}
                                    hint={t(editing ? "keyHint" : "newKeyHint")}
                                    required={!editing}
                                >
                                    <input
                                        type="password"
                                        autoComplete="new-password"
                                        required={!editing}
                                        pattern={keyPattern}
                                        value={apiKey}
                                        onChange={(e) => setKey(e.target.value)}
                                    />
                                </Field>
                            </fieldset>
                            <fieldset className="vq-ai-form-row" disabled={busy}>
                                <h4>{t("budget")}</h4>
                                {budgetFields.map(({ name, label, hint, minimum, maximum, step }) => (
                                    <Field key={name} label={t(label)} hint={t(hint)} required>
                                        <input
                                            type="number"
                                            required
                                            min={minimum}
                                            max={maximum}
                                            step={step}
                                            value={form[name]}
                                            onChange={(e) => setForm({ ...form, [name]: e.target.value })}
                                        />
                                    </Field>
                                ))}
                            </fieldset>
                            <div className="vq-ai-form-row vq-ai-form-actions">
                                <div className="vq-ai-enabled-field">
                                    <label className="vq-ai-check">
                                        <Checkbox
                                            aria-describedby={imageHintId}
                                            checked={form.supportsImages ?? false}
                                            disabled={busy}
                                            onChange={(event) =>
                                                setForm({ ...form, supportsImages: event.target.checked })
                                            }
                                        />
                                        {t("supportsImages")}
                                    </label>
                                    <span id={imageHintId} className="vq-field-hint">
                                        {t("supportsImagesHint")}
                                    </span>
                                </div>
                                <div className="vq-ai-enabled-field">
                                    <label className="vq-ai-check">
                                        <Checkbox
                                            aria-describedby={enabledHintId}
                                            checked={form.enabled}
                                            disabled={busy}
                                            onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
                                        />
                                        {t("enabled")}
                                    </label>
                                    <span id={enabledHintId} className="vq-field-hint">
                                        {t("enabledHint")}
                                    </span>
                                </div>
                                <div className="vq-ai-provider-buttons">
                                    <Button tone="primary" size="regular" type="submit" disabled={busy}>
                                        {t("save")}
                                    </Button>
                                    {editing && editingProvider && (
                                        <Button
                                            tone="secondary"
                                            size="regular"
                                            className="vq-ai-test-connection"
                                            disabled={busy || !editingProvider.enabled}
                                            onClick={(event) => testConnection(event.currentTarget)}
                                        >
                                            {t("test")}
                                        </Button>
                                    )}
                                    {editingProvider && (
                                        <ConfirmDialog
                                            title={t("remove")}
                                            trigger={
                                                <Button tone="danger" size="regular" disabled={busy}>
                                                    {t("remove")}
                                                </Button>
                                            }
                                            confirmLabel={t("remove")}
                                            confirmClassName="vq-btn-danger"
                                            confirmAfterClose
                                            onConfirm={() =>
                                                void action(
                                                    async () => {
                                                        await adapter.remove(editingProvider.id, signal);
                                                        if (signal.aborted) return;
                                                        await refreshProviders();
                                                        signal.throwIfAborted();
                                                        resetForm();
                                                    },
                                                    t("providerDeleted"),
                                                    undefined,
                                                    () => focusAfterRemoval(nameField.current),
                                                )
                                            }
                                        >
                                            {t("removeHint", { name: editingProvider.name })}
                                        </ConfirmDialog>
                                    )}
                                </div>
                            </div>
                        </form>
                    </div>
                </FormDialog>
            )}

            <section className="vq-ai-provider-list">
                <header className="vq-workspace-table-heading">
                    {manage && (
                        <Button
                            ref={createButton}
                            type="button"
                            size="regular"
                            aria-label={t("newProvider")}
                            title={t("newProvider")}
                            aria-haspopup="dialog"
                            onClick={() => {
                                resetForm();
                                setFormOpen(true);
                            }}
                        >
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                <path
                                    d="M8 3v10M3 8h10"
                                    stroke="currentColor"
                                    strokeWidth="1.5"
                                    strokeLinecap="round"
                                />
                            </svg>
                            {t("newProvider")}
                        </Button>
                    )}
                </header>
                <DataTable
                    label={t("provider")}
                    view={view}
                    searchLabel={t("searchProviders")}
                    searchMaxLength={254}
                    paginationLabel={t("providerPages")}
                    exportAllowed={!accessDenied && canExportWorkspaceTable(workspace)}
                    busy={busy || providers.isFetching || providers.isError || signal.aborted}
                    exportColumns={[
                        { label: t("name"), value: (provider) => provider.name },
                        { label: t("adapter"), value: (provider) => provider.adapter },
                        { label: t("model"), value: (provider) => provider.model },
                        { label: t("status"), value: (provider) => t(provider.enabled ? "enabled" : "disabled") },
                        { label: t("budget"), value: providerBudget },
                    ]}
                    beforeDownload={
                        <TableFilters
                            filters={[
                                {
                                    label: t("adapter"),
                                    value: adapterFilter,
                                    choices: [
                                        ["", t("all")],
                                        ["OPENAI_COMPATIBLE", "OPENAI_COMPATIBLE"],
                                        ["ANTHROPIC", "ANTHROPIC"],
                                    ],
                                    onChange: (value) => {
                                        setAdapterFilter(value);
                                        view.setPage(1);
                                    },
                                },
                                {
                                    label: t("status"),
                                    value: statusFilter,
                                    choices: [
                                        ["", t("all")],
                                        ["true", t("enabled")],
                                        ["false", t("disabled")],
                                    ],
                                    onChange: (value) => {
                                        setStatusFilter(value);
                                        view.setPage(1);
                                    },
                                },
                            ]}
                            onReset={() => {
                                setAdapterFilter("");
                                setStatusFilter("");
                                view.setSearch("");
                            }}
                        />
                    }
                >
                    <TableViewport>
                        <Table appearance="standard" className="vq-ai-provider-table" aria-label={t("provider")}>
                            <thead>
                                <tr>
                                    <th>{t("name")}</th>
                                    <th>{t("adapter")}</th>
                                    <th>{t("model")}</th>
                                    <th>{t("endpoint")}</th>
                                    <th className="vq-table-center vq-table-compact">{t("status")}</th>
                                    <th className="vq-table-center vq-table-compact">{t("budget")}</th>
                                    {manage && <TableActionHeader className="vq-ai-provider-edit-column" />}
                                </tr>
                            </thead>
                            <TableBody
                                columns={manage ? 7 : 6}
                                loading={providers.isFetching && !view.rows.length}
                                loadingLabel={t("loading")}
                            >
                                {providers.error || error ? (
                                    <tr>
                                        <TableStateCell colSpan={manage ? 7 : 6}>
                                            <div role="alert" className="vq-query-error">
                                                <span>{tx(error || providers.error?.message || "")}</span>
                                                {providers.error && (
                                                    <Button
                                                        tone="secondary"
                                                        type="button"
                                                        disabled={providers.isFetching}
                                                        onClick={(event) =>
                                                            retryTable(event.currentTarget, refreshProviders)
                                                        }
                                                    >
                                                        {tx("Retry")}
                                                    </Button>
                                                )}
                                            </div>
                                        </TableStateCell>
                                    </tr>
                                ) : (
                                    view.filteredCount === 0 && (
                                        <tr>
                                            <TableStateCell colSpan={manage ? 7 : 6}>
                                                {t(
                                                    providers.view.search || adapterFilter || statusFilter
                                                        ? "noMatchingProviders"
                                                        : "noProviders",
                                                )}
                                            </TableStateCell>
                                        </tr>
                                    )
                                )}
                                {view.rows.map((provider) => (
                                    <tr key={provider.id}>
                                        <td>{provider.name}</td>
                                        <td>{provider.adapter}</td>
                                        <td>{provider.model}</td>
                                        <td>{provider.baseURL}</td>
                                        <td>
                                            <StatusTag tone={provider.enabled ? "success" : "neutral"}>
                                                {provider.enabled ? t("enabled") : t("disabled")}
                                            </StatusTag>
                                        </td>
                                        <td>{providerBudget(provider)}</td>
                                        {manage && (
                                            <TableActionCell className="vq-ai-provider-edit-column">
                                                <IconButton
                                                    aria-label={`${t("editProvider")} · ${provider.name}`}
                                                    title={t("editProvider")}
                                                    onClick={() => selectProvider(provider)}
                                                >
                                                    <svg aria-hidden="true" width="16" height="16">
                                                        <use href={`${icons}#settings`} />
                                                    </svg>
                                                </IconButton>
                                            </TableActionCell>
                                        )}
                                    </tr>
                                ))}
                            </TableBody>
                        </Table>
                    </TableViewport>
                </DataTable>
            </section>
        </div>
    );
}
