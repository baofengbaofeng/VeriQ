import { RowActions, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { StatusTag } from "../../components/StatusTag";
import { IconButton } from "../../components/Button";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspaces/workspace-access";
import { useCollectionPage, useSelectedOptions, CollectionControls } from "../../components/collection-page";
/**
 * The AI page previews context in the current workspace, starts generations, and reviews output; history shares
 * filtering and pagination, and a refresh can cancel local calls still in progress.
 */

import { tx, useAppLocale } from "../../i18n/locale";
import { lazy, Suspense, useCallback, useContext, useEffect, useId, useMemo, useState } from "react";
import { Navigate } from "react-router-dom";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { validateSchema, type PlatformComponents } from "@veriq/contracts";
import { ApiError } from "../../transport/api";
import { type Workspace } from "../workspaces/adapters";
import { Auth } from "../accounts/auth-context";
import { Button, Field, Select, SelectItem } from "../../components";
import { FormDialog } from "../../components/FormDialog";
import { Tooltip } from "../../components/Tooltip";
import { useOperationFeedback } from "../../components/operation-feedback";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { DetailTable } from "../../components/DetailTable";
import { nonBlankTextPattern, parseInputJson } from "../../components/inline-form-validation";
import { Panel } from "../../components/ui";
import { TableFilters } from "../../components/TableFilters";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { ResourceEditorView } from "../resources/ResourceEditorView";
import { CloudResourceAdapter, type ResourceAdapter } from "../resources/adapters";
import {
    CloudAiAdapter,
    type AiAdapter,
    type Generation,
    type GenerationRequest,
    type GenerationUsagePeriod,
} from "./adapters";
import { aiI18n } from "./i18n";
import { trackAiGeneration, useProviderDirectory } from "./ProviderControls";
import icons from "../../styles/admin-icons.svg?no-inline";
type S = PlatformComponents["schemas"];
const useLabels = () => useTranslation("ai", { i18n: aiI18n }).t;
const UsageChart = lazy(() => import("./UsageChart"));
const json = (v: unknown) => JSON.stringify(v, null, 2);
const callStatuses = ["RUNNING", "SUCCEEDED", "FAILED", "REVIEWED", "REJECTED", "CANCELLED"] as const;
const generationPurposes = ["CASE_DRAFT", "BOUNDARY_SUGGESTION", "FAILURE_ANALYSIS"] as const;
const callTones = {
    RUNNING: "warning",
    SUCCEEDED: "success",
    FAILED: "danger",
    REVIEWED: "success",
    REJECTED: "danger",
    CANCELLED: "neutral",
} as const;
const contextReferences = [
    ["versions", "versions", "versionsHint"],
    ["resourceId", "resource", "resourceHint"],
    ["runId", "run", "runHint"],
] as const;
type AiSection = "settings" | "history";
/**
 * Builds the model and resource adapters for the workspace selected in the top-bar directory; switching spaces
 * replaces the form and stops async tasks from the previous space.
 */
export function AiPage({ section }: { section: AiSection }) {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { selected, signal } = useWorkspace();
    const t = useLabels();
    const adapter = useMemo(() => new CloudAiAdapter(selected), [selected]);
    const resources = useMemo(() => new CloudResourceAdapter(selected), [selected]);
    if (!user) return <Navigate to="/login" />;
    return (
        <Panel title={t(section === "history" ? "history" : "title")} hideTitle={section === "history"}>
            <WorkspaceStatus />
            {workspace && (
                <AiWorkspaceView
                    key={user.id + selected}
                    workspace={workspace}
                    adapter={adapter}
                    resources={resources}
                    signal={signal}
                    section={section}
                />
            )}
        </Panel>
    );
}
/**
 * Request inputs keep the form's raw strings plus the explicit generation purpose; only these eight fields
 * participate in invalidating the manual context review. The Provider editor and completed generation history have
 * separate state and must not be cleared along with input changes.
 */
type RequestInputs = {
    providerId: string;
    purpose: GenerationRequest["purpose"];
    prompt: string;
    versions: string;
    openapi: string;
    data: string;
    resourceId: string;
    runId: string;
};
/**
 * The manual preview and reviewed request are stored together with the current inputs, so every real input change
 * atomically clears both review results; a successful preview merges only review data while keeping the current
 * inputs, and response ownership is still governed by the existing workspace lifetime.
 */
type RequestState = {
    inputs: RequestInputs;
    preview?: S["AiContextDTO"];
    reviewedRequest?: GenerationRequest;
};
/**
 * The generation form uses only the current workspace's Providers; call records and generation drafts are managed
 * separately, and status filtering or page changes do not alter reviewed inputs.
 * Output must be applied as a draft after human review, then separately validated and published through the
 * resource editor.
 */
export function AiWorkspaceView({
    workspace,
    adapter,
    resources,
    signal: parent,
    section,
}: {
    workspace: Workspace;
    adapter: AiAdapter;
    resources: ResourceAdapter;
    signal?: AbortSignal;
    section?: AiSection;
}) {
    useAppLocale();
    const t = useLabels();
    const { showPending } = useOperationFeedback();
    const { signal, providers, rows, busy, error, setError, action } = useProviderDirectory(workspace, adapter, parent);
    const showSettings = section !== "history";
    const showHistory = section !== "settings";
    const edit = hasWorkspacePermission(workspace, "edit") && !workspace.archived;
    const [generating, setGenerating] = useState(false);
    const [requestState, setRequestState] = useState<RequestState>({
        inputs: {
            providerId: "",
            purpose: "CASE_DRAFT",
            prompt: "",
            versions: "",
            openapi: "{}",
            data: "{}",
            resourceId: "",
            runId: "",
        },
    });
    const { inputs, preview, reviewedRequest } = requestState;
    const { providerId, purpose, prompt, versions, openapi, data, resourceId, runId } = inputs;
    /**
     * All request field writes share one stable callback and compare raw values inside the functional update; an
     * edit to the same value keeps the original review object, while a real edit that later restores the original
     * value still requires a new preview. The state updater triggers no other state or cleanup side effects.
     */
    const changeInput = useCallback(<K extends keyof RequestInputs>(field: K, value: RequestInputs[K]) => {
        setRequestState((current) =>
            Object.is(current.inputs[field], value)
                ? current
                : {
                      ...current,
                      inputs: { ...current.inputs, [field]: value },
                      preview: undefined,
                      reviewedRequest: undefined,
                  },
        );
    }, []);
    const [generation, setGeneration] = useState<Generation>(),
        [viewed, setViewed] = useState<Generation | null>(null),
        [editorId, setEditorId] = useState("");
    const requestField = useId();
    const [callStatus, setCallStatus] = useState("");
    const [period, setPeriod] = useState<GenerationUsagePeriod>("ALL");
    const historyPeriod = section === "history" ? period : undefined;
    const status = (callStatus || undefined) as Generation["status"] | undefined;
    const [invalidInputs, setInvalidInputs] = useState<Partial<Record<keyof RequestInputs, boolean>>>({});
    const clearInputError = (field: keyof RequestInputs) =>
        setInvalidInputs((current) => (current[field] ? { ...current, [field]: false } : current));
    const history = useCollectionPage({
        queryKey: ["workspace", workspace.id, "ai", "history", status, historyPeriod],
        queryFn: ({ pageParam, signal: request }) =>
            adapter.history({ ...pageParam, status, period: historyPeriod }, AbortSignal.any([signal, request])),
    });
    const readUsage = adapter.usage;
    const usage = useQuery({
        queryKey: ["workspace", workspace.id, "ai", "usage", period, status, history.params.q],
        queryFn:
            historyPeriod && readUsage
                ? ({ signal: request }) =>
                      readUsage({ period, status, q: history.params.q }, AbortSignal.any([signal, request]))
                : skipToken,
    });
    const sources = useCollectionPage({
        queryKey: ["workspace", workspace.id, "ai", "sources"],
        queryFn: ({ pageParam }) => resources.list({ ...pageParam, excludeKind: "ENVIRONMENT,SUITE" }, signal),
    });
    const historyDenied = history.error instanceof ApiError && [401, 403, 404].includes(history.error.status);
    const calls = historyDenied ? [] : (history.data?.items ?? []);
    const callView = { ...history.view, rows: calls };
    const caller = (entry: Generation) => (entry.taskId ? t("analysisTask") : (entry.actorName ?? "—"));
    const choices = useSelectedOptions(
        ["workspace", workspace.id, "ai-provider"],
        [providerId],
        rows,
        (row) => row.id,
        (id, qs) => adapter.provider(id, AbortSignal.any([qs, signal])),
    );
    const provider = choices.find((p) => p.id === providerId);
    const setProvider = useCallback((id: string) => changeInput("providerId", id), [changeInput]);
    const firstProviderId = rows[0]?.id;
    useEffect(() => {
        if (!providerId && firstProviderId) setProvider(firstProviderId);
    }, [providerId, firstProviderId, setProvider]);
    const refresh = async () => {
        await Promise.all([history.refetch(), historyPeriod && readUsage ? usage.refetch() : undefined]);
    };
    const editor = useQuery({
        queryKey: ["workspace", workspace.id, "ai", "editor", editorId],
        queryFn: async () => ({
            resource: await adapter.resource(editorId, signal),
            draft: await resources.draft(editorId, signal),
        }),
        enabled: !!editorId,
    });
    const requestDisabled = !edit || busy || generating;
    const runRequired = purpose === "FAILURE_ANALYSIS";
    const previewRequest = () => {
        if (requestDisabled || !provider?.enabled) return;
        const versionIds = versions
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean);
        const apiDocument = parseInputJson(openapi.trim() || "{}");
        const contextData = parseInputJson(data.trim() || "{}");
        const invalid = {
            prompt: !prompt.trim(),
            resourceId: !!resourceId && validateSchema("Id", resourceId).length > 0,
            runId: (runRequired || !!runId) && validateSchema("Id", runId).length > 0,
            versions:
                versionIds.length > 20 ||
                new Set(versionIds).size !== versionIds.length ||
                versionIds.some((id) => validateSchema("Id", id).length > 0),
            openapi: validateSchema("JsonObject", apiDocument).length > 0,
            data: validateSchema("JsonValue", contextData).length > 0,
        };
        setInvalidInputs(invalid);
        if (Object.values(invalid).some(Boolean)) return;
        const req: GenerationRequest = {
            requestId: crypto.randomUUID(),
            providerId,
            purpose,
            prompt,
            versionIds,
            openapi: apiDocument as GenerationRequest["openapi"],
            data: contextData as GenerationRequest["data"],
            ...(resourceId ? { resourceId } : {}),
            ...(runId ? { runId } : {}),
        };
        void action(async () => {
            const p = await adapter.preview(req, signal);
            if (signal.aborted) return;
            setRequestState((current) => ({
                ...current,
                preview: p,
                reviewedRequest: { ...req, contextHash: p.contextHash },
            }));
        }, t("contextReady"));
    };
    const settings = (
        <>
            <p>{t("independent")}</p>
            <p>{t("privacy")}</p>
            <p>{t("estimate")}</p>
            {!edit && <p>{t("readonly")}</p>}
            {providers.isPending && <p role="status">{t("loading")}</p>}
            <CollectionControls label={t("provider")} view={providers.view} busy={providers.isFetching} />
            {!providers.isPending && !rows.length && <p>{t("empty")}</p>}
            <div className="vq-ai-request-options">
                <Field label={t("provider")} htmlFor={requestField + "-provider"} hint={t("providerHint")} required>
                    <Select
                        id={requestField + "-provider"}
                        appearance="default-dropdown"
                        placeholder="—"
                        disabled={busy || generating || !choices.length}
                        required
                        value={providerId}
                        onValueChange={setProvider}
                    >
                        {choices.map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                                {p.name} · {p.enabled ? t("enabled") : t("disabled")}
                            </SelectItem>
                        ))}
                    </Select>
                </Field>
                <Field label={t("purpose")} htmlFor={requestField + "-purpose"} hint={t("purposeHint")} required>
                    <Select
                        id={requestField + "-purpose"}
                        appearance="default-dropdown"
                        disabled={requestDisabled}
                        required
                        value={purpose}
                        onValueChange={(value) => changeInput("purpose", value as GenerationRequest["purpose"])}
                    >
                        {generationPurposes.map((value) => (
                            <SelectItem key={value} value={value}>
                                {t(value)}
                            </SelectItem>
                        ))}
                    </Select>
                </Field>
            </div>
            <form
                className="vq-ai-validated-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    previewRequest();
                }}
            >
                <fieldset className="vq-ai-request" disabled={requestDisabled}>
                    <legend>{t("selected")}</legend>
                    <div className="vq-ai-wide-field">
                        <Field
                            label={t("requirement")}
                            htmlFor={requestField + "-prompt"}
                            hint={t("requirementHint")}
                            invalid={invalidInputs.prompt}
                            required
                        >
                            <textarea
                                id={requestField + "-prompt"}
                                required
                                maxLength={16000}
                                value={prompt}
                                onFocus={() => clearInputError("prompt")}
                                onChange={(e) => changeInput("prompt", e.target.value)}
                            />
                        </Field>
                    </div>
                    {contextReferences.map(([field, label, hint]) => {
                        const id = requestField + "-" + field;
                        const required = field === "runId" && runRequired;
                        return (
                            <Field
                                key={field}
                                label={t(label)}
                                htmlFor={id}
                                hint={t(hint)}
                                required={required}
                                invalid={invalidInputs[field]}
                            >
                                <input
                                    id={id}
                                    required={required}
                                    value={inputs[field]}
                                    onFocus={() => clearInputError(field)}
                                    onChange={(e) => changeInput(field, e.target.value)}
                                />
                            </Field>
                        );
                    })}
                    <Field
                        label={t("openapi")}
                        htmlFor={requestField + "-openapi"}
                        hint={t("openapiHint")}
                        invalid={invalidInputs.openapi}
                    >
                        <textarea
                            id={requestField + "-openapi"}
                            value={openapi}
                            onFocus={() => clearInputError("openapi")}
                            onChange={(e) => changeInput("openapi", e.target.value)}
                        />
                    </Field>
                    <Field
                        label={t("data")}
                        htmlFor={requestField + "-data"}
                        hint={t("dataHint")}
                        invalid={invalidInputs.data}
                    >
                        <textarea
                            id={requestField + "-data"}
                            value={data}
                            onFocus={() => clearInputError("data")}
                            onChange={(e) => changeInput("data", e.target.value)}
                        />
                    </Field>
                    <details className="vq-ai-wide-field">
                        <summary>{t("selected")}</summary>
                        {sources.data?.items.map((r) => (
                            <div key={r.id} className="vq-ai-actions">
                                <span>
                                    {r.name} · {r.kind}
                                </span>
                                {r.latestVersionId && (
                                    <Button
                                        tone="secondary"
                                        onClick={() =>
                                            changeInput(
                                                "versions",
                                                [
                                                    ...new Set([
                                                        ...versions.split(",").filter(Boolean),
                                                        r.latestVersionId!,
                                                    ]),
                                                ].join(","),
                                            )
                                        }
                                    >
                                        {t("use")}
                                    </Button>
                                )}
                                {r.kind === "CASE" && (
                                    <Button tone="secondary" onClick={() => changeInput("resourceId", r.id)}>
                                        {t("target")}
                                    </Button>
                                )}
                            </div>
                        ))}
                        <CollectionControls label={t("more")} view={sources.view} busy={sources.isFetching} />
                    </details>
                    <Button size="regular" disabled={!provider?.enabled} type="submit">
                        {t("preview")}
                    </Button>
                </fieldset>
            </form>
            {preview && (
                <section>
                    <h3>{t("context")}</h3>
                    <pre>{json(preview.context)}</pre>
                    <pre>{json(preview.provenance)}</pre>
                    <p>
                        {preview.inputTokenBound} {tx(" tokens · USD ")}
                        {preview.reservedUsd}
                    </p>
                    <Button
                        size="regular"
                        disabled={busy || generating || !edit || !reviewedRequest}
                        onClick={(event) => {
                            if (!reviewedRequest) return;
                            // Closing the waiting dialog only dismisses the notice; an already-dispatched call can
                            // still be refreshed and cancelled from history, and only switching workspaces clears
                            // the current feedback.
                            let unresolved = false;
                            let closed = false;
                            const cleanup = () => signal.removeEventListener("abort", dismiss);
                            const dismiss = () => {
                                feedback.dismiss();
                                cleanup();
                            };
                            const feedback = showPending(t("pending"), {
                                trigger: event.currentTarget,
                                onClose: () => {
                                    closed = true;
                                    cleanup();
                                },
                            });
                            signal.addEventListener("abort", dismiss, { once: true });
                            setGenerating(true);
                            setError("");
                            void adapter
                                .generate(reviewedRequest, signal)
                                .then((response) => trackAiGeneration(adapter, response, signal))
                                .then(async (g) => {
                                    if (!signal.aborted) {
                                        setGeneration(g);
                                        setRequestState((current) => ({
                                            ...current,
                                            reviewedRequest: undefined,
                                        }));
                                        // After the bounded observation ends, RUNNING stays in the original
                                        // dialog and keeps showing the pending notice.
                                        // Later view and cancel entries are provided by the history record.
                                        if (g.status === "FAILED") {
                                            feedback.complete("failure", g.errorCode ?? t("generationFailed"));
                                        } else if (g.status === "SUCCEEDED") {
                                            feedback.complete("success", t("generationSucceeded"));
                                        } else if (g.status === "RUNNING") {
                                            unresolved = true;
                                            feedback.update(t("pending"));
                                        } else {
                                            feedback.complete("success", t(g.status));
                                        }
                                        await refresh();
                                    }
                                })
                                .catch((failure: unknown) => {
                                    unresolved = false;
                                    if (!signal.aborted) {
                                        feedback.complete(
                                            "failure",
                                            failure instanceof Error ? failure.message : t("generationFailed"),
                                        );
                                    }
                                })
                                .finally(() => {
                                    if (!unresolved || closed || signal.aborted) cleanup();
                                    if (!signal.aborted) setGenerating(false);
                                });
                        }}
                    >
                        {t("generate")}
                    </Button>
                </section>
            )}
        </>
    );
    const relevantError =
        error ||
        (showSettings && (providers.error?.message || sources.error?.message)) ||
        (showHistory && history.error?.message);
    return (
        <div className="vq-ai vq-ai-workbench">
            {relevantError && <p role="alert">{relevantError}</p>}
            {showSettings && settings}
            {showHistory && (
                <section
                    aria-label={t("history")}
                    className={section === "history" ? "vq-ai-standalone-history" : undefined}
                >
                    {historyPeriod && (
                        <Suspense fallback={<p role="status">{t("loading")}</p>}>
                            <UsageChart
                                period={period}
                                points={usage.data?.points ?? []}
                                loading={usage.isPending && !usage.isError}
                                error={usage.error?.message}
                                onPeriodChange={(next) => {
                                    setPeriod(next);
                                    callView.setPage(1);
                                }}
                            />
                        </Suspense>
                    )}
                    {section === undefined && (
                        <div className="vq-ai-pagination">
                            <h3>{t("history")}</h3>
                            <IconButton
                                aria-label={t("refresh")}
                                title={t("refresh")}
                                onClick={() => void action(refresh)}
                            >
                                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                    <path
                                        d="M13.5 8a5.5 5.5 0 1 1-1.61-3.89"
                                        stroke="currentColor"
                                        strokeWidth="1.5"
                                        strokeLinecap="round"
                                    />
                                    <path
                                        d="M13.5 2.5V6H10"
                                        stroke="currentColor"
                                        strokeWidth="1.5"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    />
                                </svg>
                            </IconButton>
                        </div>
                    )}
                    <DataTable
                        label={t("history")}
                        view={callView}
                        searchLabel={t("searchCalls")}
                        paginationLabel={t("callPages")}
                        exportAllowed={canExportWorkspaceTable(workspace)}
                        busy={history.isFetching || history.isError || signal.aborted}
                        exportColumns={[
                            { label: t("purpose"), value: (call) => t(call.purpose) },
                            { label: t("status"), value: (call) => t(call.status) },
                            { label: t("caller"), value: caller },
                            { label: t("time"), value: (call) => call.createdAt },
                            {
                                label: t("cost"),
                                value: (call) => (call.costState === "UNKNOWN" ? t("unknown") : "USD " + call.costUsd),
                            },
                            { label: t("tokensIn"), value: (call) => call.inputTokens ?? "?" },
                            { label: t("tokensOut"), value: (call) => call.outputTokens ?? "?" },
                        ]}
                        beforeDownload={
                            <TableFilters
                                filters={[
                                    {
                                        label: t("filterCallStatus"),
                                        value: callStatus,
                                        choices: [
                                            ["", t("all")],
                                            ...callStatuses.map((value) => [value, t(value)] as const),
                                        ],
                                        onChange: (value) => {
                                            setCallStatus(value);
                                            callView.setPage(1);
                                        },
                                    },
                                ]}
                                onReset={() => {
                                    if (period === "ALL" && !callStatus && !history.params.q && callView.page === 1) {
                                        void refresh();
                                    }
                                    setPeriod("ALL");
                                    setCallStatus("");
                                    callView.setSearch("");
                                }}
                            />
                        }
                    >
                        {!history.isError && (
                            <TableViewport>
                                <Table appearance="standard" className="vq-ai-history-table" aria-label={t("history")}>
                                    <thead>
                                        <tr>
                                            <th>{t("purpose")}</th>
                                            <th>{t("status")}</th>
                                            <th>{t("caller")}</th>
                                            <th>{t("time")}</th>
                                            <th>{t("cost")}</th>
                                            <th>{t("tokensIn")}</th>
                                            <th>{t("tokensOut")}</th>
                                            <TableActionHeader />
                                        </tr>
                                    </thead>
                                    <TableBody
                                        columns={8}
                                        loading={history.isFetching && !callView.rows.length}
                                        loadingLabel={t("loading")}
                                    >
                                        {!callView.rows.length && (
                                            <tr>
                                                <TableStateCell colSpan={8}>
                                                    {t(callView.search || callStatus ? "noMatchingCalls" : "noHistory")}
                                                </TableStateCell>
                                            </tr>
                                        )}
                                        {callView.rows.map((g) => (
                                            <tr key={g.id}>
                                                <td>{t(g.purpose)}</td>
                                                <td>
                                                    <StatusTag tone={callTones[g.status]}>{t(g.status)}</StatusTag>
                                                </td>
                                                <td>
                                                    <Tooltip content={g.taskId ?? g.actorId} disableHoverableContent>
                                                        <span>{caller(g)}</span>
                                                    </Tooltip>
                                                </td>
                                                <td>{g.createdAt}</td>
                                                <td>{g.costState === "UNKNOWN" ? t("unknown") : "USD " + g.costUsd}</td>
                                                <td>{g.inputTokens ?? "?"}</td>
                                                <td>{g.outputTokens ?? "?"}</td>
                                                <TableActionCell className="vq-ai-history-actions">
                                                    {!g.taskId && (
                                                        <RowActions>
                                                            <IconButton
                                                                tone="secondary"
                                                                aria-label={t("view")}
                                                                title={t("view")}
                                                                onClick={() =>
                                                                    void action(async () => {
                                                                        const value = await adapter.get(g.id, signal);
                                                                        if (!signal.aborted) setViewed(value);
                                                                    })
                                                                }
                                                            >
                                                                <svg
                                                                    aria-hidden="true"
                                                                    width="16"
                                                                    height="16"
                                                                    viewBox="0 0 24 24"
                                                                >
                                                                    <use href={`${icons}#view`} />
                                                                </svg>
                                                            </IconButton>
                                                            {g.status === "RUNNING" && edit && (
                                                                <IconButton
                                                                    tone="danger"
                                                                    aria-label={t("cancel")}
                                                                    title={t("cancel")}
                                                                    disabled={busy}
                                                                    onClick={() =>
                                                                        void action(async () => {
                                                                            await adapter.cancel(g.id, signal);
                                                                            await refresh();
                                                                        }, t("CANCELLED"))
                                                                    }
                                                                >
                                                                    <svg
                                                                        aria-hidden="true"
                                                                        width="16"
                                                                        height="16"
                                                                        viewBox="0 0 16 16"
                                                                    >
                                                                        <use href={`${icons}#revoke`} />
                                                                    </svg>
                                                                </IconButton>
                                                            )}
                                                        </RowActions>
                                                    )}
                                                </TableActionCell>
                                            </tr>
                                        ))}
                                    </TableBody>
                                </Table>
                            </TableViewport>
                        )}
                    </DataTable>
                </section>
            )}
            {showSettings && generation && (
                <section>
                    <h3>
                        {t("output")} · {t(generation.status)}
                    </h3>
                    <GenerationDetail
                        generation={generation}
                        onReviewed={setGeneration}
                        onEdit={setEditorId}
                        edit={edit}
                        busy={busy}
                        action={action}
                        adapter={adapter}
                        signal={signal}
                        refresh={refresh}
                    />
                </section>
            )}
            {editor.error && <p role="alert">{editor.error.message}</p>}
            {editor.data && (
                <ResourceEditorView
                    key={editorId}
                    resource={editor.data.resource}
                    initial={editor.data.draft}
                    adapter={resources}
                    workspace={workspace}
                    signal={signal}
                    refresh={async () => {
                        await editor.refetch();
                    }}
                    onResource={() => void editor.refetch()}
                />
            )}
            <FormDialog
                open={showHistory && !!viewed}
                size="extra-wide"
                onOpenChange={(open) => {
                    if (!open) setViewed(null);
                }}
                title={`${t("output")} · ${viewed ? t(viewed.status) : ""}`}
                busy={busy}
            >
                {viewed && (
                    <div className="vq-ai-generation-detail">
                        <GenerationDetail
                            key={viewed.id}
                            generation={viewed}
                            inDialog
                            onReviewed={setViewed}
                            onEdit={(id) => {
                                setViewed(null);
                                setEditorId(id);
                            }}
                            edit={edit}
                            busy={busy}
                            action={action}
                            adapter={adapter}
                            signal={signal}
                            refresh={refresh}
                        />
                    </div>
                )}
            </FormDialog>
        </div>
    );
}

/**
 * Generation detail: shows one AI generation's status, diagnostics, and original/output diff, and offers
 * accept/reject review for SUCCEEDED records.
 * Shared by the inline "output" area and the "view" dialog; after review, onReviewed hands the result back to the
 * host to update the corresponding state.
 */
function GenerationDetail({
    generation,
    inDialog = false,
    onReviewed,
    onEdit,
    edit,
    busy,
    action,
    adapter,
    signal,
    refresh,
}: {
    generation: Generation;
    inDialog?: boolean;
    onReviewed: (g: Generation) => void;
    onEdit: (resourceId: string) => void;
    edit: boolean;
    busy: boolean;
    action: (fn: () => Promise<unknown>, result?: string | null) => void;
    adapter: AiAdapter;
    signal: AbortSignal;
    refresh: () => Promise<unknown>;
}) {
    const t = useLabels();
    const reviewField = useId();
    const [key, setResourceKey] = useState("");
    const [name, setName] = useState("");
    return (
        <>
            <p>{t("review")}</p>
            {generation.errorCode && <p role="alert">{generation.errorCode}</p>}
            {generation.diagnostics &&
                (inDialog ? (
                    <DetailTable
                        label={t("diagnostics")}
                        fields={[
                            {
                                label: t("diagnostics"),
                                value: <pre className="vq-ai-dialog-diagnostics">{json(generation.diagnostics)}</pre>,
                            },
                        ]}
                    />
                ) : (
                    <pre>
                        {t("diagnostics")}: {json(generation.diagnostics)}
                    </pre>
                ))}
            <div className="vq-ai-diff">
                <div>
                    <h4>{t("original")}</h4>
                    <pre>{json(generation.original ?? null)}</pre>
                </div>
                <div>
                    <h4>{t("output")}</h4>
                    <pre>{json(generation.output ?? null)}</pre>
                </div>
            </div>
            {generation.status === "SUCCEEDED" && edit && (
                <form
                    className="vq-ai-validated-form"
                    onSubmit={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        if (
                            generation.purpose !== "CASE_DRAFT" ||
                            (generation.resourceId && generation.revision == null)
                        )
                            return;
                        void action(async () => {
                            const g = await adapter.review(
                                generation.id,
                                {
                                    decision: "ACCEPT_DRAFT",
                                    ...(generation.resourceId ? { revision: generation.revision } : { key, name }),
                                },
                                signal,
                            );
                            if (signal.aborted) return;
                            onReviewed(g);
                            await refresh();
                        }, t("reviewSaved"));
                    }}
                >
                    <fieldset className="vq-ai-review" disabled={busy}>
                        {!generation.resourceId && generation.purpose === "CASE_DRAFT" && (
                            <>
                                <Field
                                    label={t("keyName")}
                                    htmlFor={reviewField + "-key"}
                                    hint={t("keyNameHint")}
                                    required
                                >
                                    <input
                                        id={reviewField + "-key"}
                                        required
                                        pattern={String.raw`[A-Za-z_][A-Za-z0-9_.\-]{0,159}`}
                                        value={key}
                                        onChange={(e) => setResourceKey(e.target.value)}
                                    />
                                </Field>
                                <Field
                                    label={t("resourceName")}
                                    htmlFor={reviewField + "-name"}
                                    hint={t("resourceNameHint")}
                                    required
                                >
                                    <input
                                        id={reviewField + "-name"}
                                        required
                                        pattern={nonBlankTextPattern(160)}
                                        value={name}
                                        onChange={(e) => setName(e.target.value)}
                                    />
                                </Field>
                            </>
                        )}
                        <div className="vq-ai-actions vq-ai-wide-field">
                            {generation.purpose === "CASE_DRAFT" && (
                                <Button
                                    size="regular"
                                    type="submit"
                                    disabled={!!generation.resourceId && generation.revision == null}
                                >
                                    {t("apply")}
                                </Button>
                            )}
                            <Button
                                size="regular"
                                tone="danger"
                                onClick={() =>
                                    void action(async () => {
                                        const g = await adapter.review(generation.id, { decision: "REJECT" }, signal);
                                        if (signal.aborted) return;
                                        onReviewed(g);
                                        await refresh();
                                    }, t("reviewSaved"))
                                }
                            >
                                {t("reject")}
                            </Button>
                        </div>
                    </fieldset>
                </form>
            )}
            {generation.status === "REVIEWED" && generation.resourceId && (
                <Button size="regular" tone="secondary" onClick={() => onEdit(generation.resourceId!)}>
                    {t("edit")}
                </Button>
            )}
        </>
    );
}
