import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspaces/workspace-access";
import { useCollectionPage, useSelectedOptions } from "../../components/collection-page";
/**
 * Workspace settings and the full AI page share the same model directory and management form; the configuration
 * entry queries only providers, while call history and generation inputs are owned by the original page.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Dialog from "@radix-ui/react-dialog";
import type { PlatformComponents } from "@veriq/contracts";
import { ApiError, inheritAgentFormSignal } from "../../transport/api";
import { type Workspace } from "../workspaces/adapters";
import icons from "../../styles/admin-icons.svg?no-inline";
import { Button } from "../../components/Button";
import { FormDialog } from "../../components/FormDialog";
import { Field } from "../../components/Field";
import { Select, SelectItem } from "../../components/Select";
import { tx, useAppLocale } from "../../i18n/locale";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { WorkspaceTableFilters } from "../workspaces/WorkspaceTableFilters";
import { useOperationFeedback } from "../../components/operation-feedback";
import { DataTable } from "../../components/table-view";
import { CloudAiAdapter, type AiAdapter, type Generation, type Provider } from "./adapters";
import { aiI18n } from "./i18n";
import "./ai.css";

type S = PlatformComponents["schemas"];
const defaults: S["ProviderWrite"] = {
    name: "",
    adapter: "OPENAI_COMPATIBLE",
    baseURL: "https://api.openai.com/v1",
    model: "",
    enabled: false,
    supportsImages: false,
    monthlyBudgetUsd: 1,
    inputUsdPerMillion: 1,
    outputUsdPerMillion: 2,
    maxOutputTokens: 1024,
    maxRequestUsd: 0.5,
};
/**
 * The directory and writes share the workspace cancellation signal; leaving the settings tab or unmounting the
 * desktop view also terminates the model requests owned by this mount.
 */
export function useProviderDirectory(
    workspace: Workspace,
    adapter: AiAdapter,
    parent?: AbortSignal,
    filters: { adapter?: Provider["adapter"]; enabled?: boolean } = {},
) {
    const { t } = useTranslation("ai", { i18n: aiI18n });
    const { showPending, showFailure } = useOperationFeedback();
    const [controller] = useState(() => new AbortController());
    const signal = useMemo(
        () =>
            parent ? inheritAgentFormSignal(AbortSignal.any([parent, controller.signal]), parent) : controller.signal,
        [parent, controller],
    );
    useEffect(() => () => controller.abort(), [controller]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const providers = useCollectionPage({
        queryKey: ["workspace", workspace.id, "ai", "providers", filters],
        queryFn: ({ pageParam, signal: request }) =>
            adapter.providers({ ...pageParam, ...filters }, AbortSignal.any([signal, request])),
    });
    // Reads keep inline failure and retry entries, while writes report uniformly after the server completes;
    // calls that judge the business result themselves pass an empty result to avoid duplicate notices.
    const action = async (fn: () => Promise<unknown>, result?: string | null) => {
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
            await fn();
            if (!signal.aborted) {
                if (result) feedback?.complete("success", result);
                else feedback?.dismiss();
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
    const accessDenied = providers.error instanceof ApiError && [401, 403, 404].includes(providers.error.status);
    const rows = accessDenied ? [] : (providers.data?.items ?? []);
    const refreshProviders = async () => {
        const result = await providers.refetch();
        return result.data?.items ?? [];
    };
    const manage = hasWorkspacePermission(workspace, "manage_workspace") && !workspace.archived;
    return { adapter, signal, providers, rows, refreshProviders, manage, busy, error, setError, action };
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
    useAppLocale();
    const adapterId = useId();
    const enabledHintId = useId();
    const imageHintId = useId();
    const { showPending } = useOperationFeedback();
    const { t } = useTranslation("ai", { i18n: aiI18n });
    const { signal: parentSignal } = useWorkspace();
    const adapter = useMemo(() => new CloudAiAdapter(workspace.id), [workspace.id]);
    const [adapterFilter, setAdapterFilter] = useState("");
    const [statusFilter, setStatusFilter] = useState("");
    const directory = useProviderDirectory(workspace, adapter, parentSignal, {
        adapter: (adapterFilter || undefined) as Provider["adapter"] | undefined,
        enabled: statusFilter ? statusFilter === "true" : undefined,
    });
    const { providers, rows, refreshProviders, manage, busy, error, action, signal } = directory;
    const [form, setForm] = useState<S["ProviderWrite"]>(defaults);
    const [editing, setEditing] = useState("");
    const [apiKey, setKey] = useState("");
    const [deleteOpen, setDeleteOpen] = useState(false);
    const [formOpen, setFormOpen] = useState(false);
    const firstField = useRef<HTMLInputElement>(null);
    const testing = useRef<AbortController>();

    const options = useSelectedOptions(
        ["workspace", workspace.id, "ai-provider"],
        [editing],
        rows,
        (row) => row.id,
        (id, qs) => adapter.provider(id, AbortSignal.any([qs, signal])),
    );
    const editingProvider = options.find((item) => item.id === editing);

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
                else feedback.complete("failure", generation.errorCode ?? t("connectionFailed"));
                void refreshProviders();
            } catch (error) {
                if (!requestSignal.aborted) {
                    feedback.complete("failure", error instanceof Error ? error.message : t("connectionFailed"));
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
            supportsImages: provider.supportsImages ?? false,
            monthlyBudgetUsd: provider.monthlyBudgetUsd,
            inputUsdPerMillion: provider.inputUsdPerMillion,
            outputUsdPerMillion: provider.outputUsdPerMillion,
            maxOutputTokens: provider.maxOutputTokens,
            maxRequestUsd: provider.maxRequestUsd,
        });

    const selectProvider = (provider: Provider) => {
        setEditing(provider.id);
        applyProvider(provider);
        setKey("");
        setFormOpen(true);
    };

    const resetForm = () => {
        setEditing("");
        setForm(defaults);
        setKey("");
    };

    const view = { ...providers.view, rows };

    /**
     * The budget column and downloaded file use the same summary, listing the estimated used amount and the
     * available amount in the same order, labeled in the current language.
     */
    const providerBudget = (provider: Provider) =>
        `${t("used")} ${provider.budget.estimatedUsedUsd} · ${t("available")} ${provider.budget.availableUsd}`;

    return (
        <div className="vq-ai">
            <p>{t("estimate")}</p>
            {!manage && <p>{tx("Provider configuration is read-only.")}</p>}
            {(error || providers.error) && <p role="alert">{error || providers.error?.message}</p>}
            {providers.isPending && (
                <p role="status" className="vq-table-loading">
                    {t("loading")}
                </p>
            )}
            {providers.error && (
                <button type="button" onClick={() => void refreshProviders()}>
                    {tx("Retry")}
                </button>
            )}

            {manage && (
                <FormDialog
                    open={formOpen}
                    onOpenChange={(open) => {
                        setFormOpen(open);
                        if (!open) setKey("");
                    }}
                    title={
                        editing && editingProvider ? `${t("editProvider")} · ${editingProvider.name}` : t("newProvider")
                    }
                    busy={busy}
                    initialFocus={firstField}
                >
                    <div className="vq-ai vq-ai-provider-dialog">
                        <section className="vq-ai-form">
                            <fieldset className="vq-ai-form-row" disabled={busy}>
                                <h4>{t("connection")}</h4>
                                <Field label={t("name")} hint={t("providerNameHint")} required>
                                    <input
                                        ref={firstField}
                                        required
                                        aria-required="true"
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
                                        aria-required="true"
                                        value={form.baseURL}
                                        onChange={(e) => setForm({ ...form, baseURL: e.target.value })}
                                    />
                                </Field>
                                <Field label={t("model")} hint={t("modelHint")} required>
                                    <input
                                        aria-required="true"
                                        value={form.model}
                                        onChange={(e) => setForm({ ...form, model: e.target.value })}
                                    />
                                </Field>
                                <Field label={t("key")} hint={t("keyHint")}>
                                    <input
                                        type="password"
                                        autoComplete="new-password"
                                        value={apiKey}
                                        onChange={(e) => setKey(e.target.value)}
                                    />
                                </Field>
                            </fieldset>
                            <fieldset className="vq-ai-form-row" disabled={busy}>
                                <h4>{t("budget")}</h4>
                                <Field label={t("monthly")} hint={t("monthlyHint")} required>
                                    <input
                                        type="number"
                                        aria-required="true"
                                        min="0"
                                        step="any"
                                        value={form.monthlyBudgetUsd}
                                        onChange={(e) => setForm({ ...form, monthlyBudgetUsd: Number(e.target.value) })}
                                    />
                                </Field>
                                <Field label={t("inputRate")} hint={t("inputRateHint")} required>
                                    <input
                                        type="number"
                                        aria-required="true"
                                        min="0"
                                        step="any"
                                        value={form.inputUsdPerMillion}
                                        onChange={(e) =>
                                            setForm({ ...form, inputUsdPerMillion: Number(e.target.value) })
                                        }
                                    />
                                </Field>
                                <Field label={t("outputRate")} hint={t("outputRateHint")} required>
                                    <input
                                        type="number"
                                        aria-required="true"
                                        min="0"
                                        step="any"
                                        value={form.outputUsdPerMillion}
                                        onChange={(e) =>
                                            setForm({ ...form, outputUsdPerMillion: Number(e.target.value) })
                                        }
                                    />
                                </Field>
                                <Field label={t("outputLimit")} hint={t("outputLimitHint")} required>
                                    <input
                                        type="number"
                                        aria-required="true"
                                        min="0"
                                        step="any"
                                        value={form.maxOutputTokens}
                                        onChange={(e) => setForm({ ...form, maxOutputTokens: Number(e.target.value) })}
                                    />
                                </Field>
                                <Field label={t("requestLimit")} hint={t("requestLimitHint")} required>
                                    <input
                                        type="number"
                                        aria-required="true"
                                        min="0"
                                        step="any"
                                        value={form.maxRequestUsd}
                                        onChange={(e) => setForm({ ...form, maxRequestUsd: Number(e.target.value) })}
                                    />
                                </Field>
                            </fieldset>
                            <div className="vq-ai-form-row vq-ai-form-actions">
                                <div className="vq-ai-enabled-field">
                                    <label className="vq-ai-check">
                                        <input
                                            type="checkbox"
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
                                        <input
                                            type="checkbox"
                                            aria-describedby={enabledHintId}
                                            checked={form.enabled}
                                            onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
                                        />
                                        {t("enabled")}
                                    </label>
                                    <span id={enabledHintId} className="vq-field-hint">
                                        {t("enabledHint")}
                                    </span>
                                </div>
                                <div className="vq-ai-provider-buttons">
                                    <Button
                                        tone="primary"
                                        size="regular"
                                        disabled={busy}
                                        onClick={() =>
                                            void action(async () => {
                                                const provider = await adapter.save(
                                                    { ...form, ...(apiKey ? { apiKey } : {}) },
                                                    editing || undefined,
                                                    signal,
                                                );
                                                if (signal.aborted) return;
                                                setKey("");
                                                setEditing(provider.id);
                                                applyProvider(provider);
                                                await refreshProviders();
                                            }, t("providerSaved"))
                                        }
                                    >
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
                                    {editing && (
                                        <Button
                                            tone="danger"
                                            size="regular"
                                            disabled={busy}
                                            onClick={() => setDeleteOpen(true)}
                                        >
                                            {t("remove")}
                                        </Button>
                                    )}
                                </div>
                                {editing && (
                                    <Dialog.Root open={deleteOpen} onOpenChange={setDeleteOpen}>
                                        <Dialog.Portal>
                                            <Dialog.Overlay className="vq-overlay vq-workspace-overlay" />
                                            <Dialog.Content className="vq-dialog vq-workspace-dialog">
                                                <div className="vq-card-heading">
                                                    <Dialog.Title>{t("remove")}</Dialog.Title>
                                                    <Dialog.Close className="vq-sheet-close" aria-label={tx("Close")}>
                                                        <svg
                                                            aria-hidden="true"
                                                            width="16"
                                                            height="16"
                                                            viewBox="0 0 16 16"
                                                        >
                                                            <path
                                                                d="m4 4 8 8m0-8-8 8"
                                                                stroke="currentColor"
                                                                strokeWidth="1.5"
                                                            />
                                                        </svg>
                                                    </Dialog.Close>
                                                </div>
                                                <Dialog.Description className="vq-workspace-key-hint">
                                                    {t("removeHint")}
                                                </Dialog.Description>
                                                <div className="vq-workspace-form-actions">
                                                    <Dialog.Close type="button" className="vq-btn-secondary">
                                                        {tx("Cancel")}
                                                    </Dialog.Close>
                                                    <Button
                                                        tone="danger"
                                                        disabled={busy}
                                                        onClick={() =>
                                                            void action(async () => {
                                                                await adapter.remove(editing, signal);
                                                                if (signal.aborted) return;
                                                                await refreshProviders();
                                                                signal.throwIfAborted();
                                                                resetForm();
                                                                setDeleteOpen(false);
                                                            }, t("providerDeleted"))
                                                        }
                                                    >
                                                        {t("remove")}
                                                    </Button>
                                                </div>
                                            </Dialog.Content>
                                        </Dialog.Portal>
                                    </Dialog.Root>
                                )}
                            </div>
                        </section>
                    </div>
                </FormDialog>
            )}

            <section>
                <header className="vq-workspace-table-heading">
                    <h3>{t("providers")}</h3>
                    {manage && (
                        <Button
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
                            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none">
                                <path
                                    d="M10 4v12M4 10h12"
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
                    exportAllowed={canExportWorkspaceTable(workspace)}
                    busy={busy || providers.isFetching || providers.isError || signal.aborted}
                    exportColumns={[
                        { label: t("name"), value: (provider) => provider.name },
                        { label: t("adapter"), value: (provider) => provider.adapter },
                        { label: t("model"), value: (provider) => provider.model },
                        { label: t("status"), value: (provider) => t(provider.enabled ? "enabled" : "disabled") },
                        { label: t("budget"), value: providerBudget },
                    ]}
                    beforeDownload={
                        <WorkspaceTableFilters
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
                    {!providers.isError && (
                        <div className="table-scroll">
                            <table className="vq-user-table vq-ai-provider-table" aria-label={t("provider")}>
                                <thead>
                                    <tr>
                                        <th>{t("name")}</th>
                                        <th>{t("adapter")}</th>
                                        <th>{t("model")}</th>
                                        <th>{t("endpoint")}</th>
                                        <th>{t("status")}</th>
                                        <th>{t("budget")}</th>
                                        {manage && (
                                            <th className="vq-ai-provider-edit-column">
                                                <span className="vq-ai-provider-edit-label">{t("editProvider")}</span>
                                            </th>
                                        )}
                                    </tr>
                                </thead>
                                <tbody>
                                    {view.filteredCount === 0 && (
                                        <tr>
                                            <td className="vq-table-empty" colSpan={manage ? 7 : 6}>
                                                {t(
                                                    providers.view.search || adapterFilter || statusFilter
                                                        ? "noMatchingProviders"
                                                        : "empty",
                                                )}
                                            </td>
                                        </tr>
                                    )}
                                    {view.rows.map((provider) => (
                                        <tr key={provider.id}>
                                            <td>{provider.name}</td>
                                            <td>{provider.adapter}</td>
                                            <td>{provider.model}</td>
                                            <td>{provider.baseURL}</td>
                                            <td>
                                                <span
                                                    className="vq-state vq-workspace-state"
                                                    data-tone={provider.enabled ? "success" : "neutral"}
                                                >
                                                    {provider.enabled ? t("enabled") : t("disabled")}
                                                </span>
                                            </td>
                                            <td>{providerBudget(provider)}</td>
                                            {manage && (
                                                <td className="vq-ai-provider-edit-column">
                                                    <button
                                                        type="button"
                                                        className="vq-icon-button"
                                                        aria-label={`${t("editProvider")} · ${provider.name}`}
                                                        title={t("editProvider")}
                                                        onClick={() => selectProvider(provider)}
                                                    >
                                                        <svg aria-hidden="true" width="16" height="16">
                                                            <use href={`${icons}#settings`} />
                                                        </svg>
                                                    </button>
                                                </td>
                                            )}
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </DataTable>
            </section>
        </div>
    );
}
