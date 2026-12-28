import { requirePresent } from "@veriq/contracts/required";
import { PageLoading } from "../../components/PageLoading";
import { Spinner } from "../../components/Spinner";
import { RowActions, RowActionSlot, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { StatusTag } from "../../components/StatusTag";
import { IconButton } from "../../components/Button";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspaces/workspace-access";
import { useCollectionPage, useSelectedOptions, CollectionControls } from "../../components/collection-page";
/**
 * The AI page previews context in the current workspace, starts generations, and reviews output; history shares
 * filtering and pagination, and a refresh can cancel local calls still in progress.
 */

import { tx, useAppLocale } from "../../i18n/locale";
import { useDisplayTimeZone, useTableTimestamp } from "../../i18n/display-time-zone";
import {
    useCallback,
    useContext,
    useEffect,
    useId,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { validateSchema, type PlatformComponents } from "@veriq/contracts";
import { ErrorState } from "../../components/ErrorState";
import type { Workspace } from "../workspaces/adapters";
import { Auth } from "../accounts/auth-context";
import { Button, Field, Select, SelectItem, Sheet, Textarea } from "../../components";
import { Tooltip } from "../../components/Tooltip";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { SourceEditor } from "../../components/SourceEditor";
import { nonBlankTextPattern, parseInputJson } from "../../components/inline-form-validation";
import { Panel } from "../../components/ui";
import { TableResetButton } from "../../components/TableFilters";
import { dateRangeInstants } from "../../components/collection-dates";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { DraftLoader } from "../resources/ResourceEditorView";
import { useRequestLifetime } from "../../transport/request-lifetime";
import { CloudResourceAdapter, resourceDraftQueryKey, type ResourceAdapter } from "../resources/adapters";
import { resourceDetailHref } from "../resources/resource-routes";
import {
    CloudAiAdapter,
    type AiAdapter,
    type Generation,
    type GenerationRequest,
    type GenerationUsagePeriod,
} from "./adapters";
import { aiI18n, connectionFailure, providerDiagnostic } from "./i18n";
import { agentProblem } from "../agent/feedback";
import UsageChart from "./UsageChart";
import { AiHistoryFilterDialog, emptyAiHistoryFilters } from "./AiHistoryFilterDialog";
import { AiRequestReferences, maxAiReferenceVersions, type AiReferenceInputs } from "./AiRequestReferences";
import { trackAiGeneration, useProviderDirectory } from "./ProviderControls";
import icons from "../../styles/admin-icons.svg?no-inline";
type S = PlatformComponents["schemas"];
const useLabels = () => useTranslation("ai", { i18n: aiI18n }).t;
const generationActions = ["preview", "generate", "viewGenerationResult"] as const;
const json = (v: unknown) => JSON.stringify(v, null, 2);
const generationPurposes = ["CASE_DRAFT", "BOUNDARY_SUGGESTION", "FAILURE_ANALYSIS"] as const;
const callTones = {
    RUNNING: "warning",
    SUCCEEDED: "success",
    FAILED: "danger",
    REVIEWED: "success",
    REJECTED: "danger",
    CANCELLED: "neutral",
} as const;
type AiSection = "generation-analysis" | "history";
type GenerationResult = { record: Generation; error?: never } | { record?: never; error: string };
type ReviewDrawer = { open: boolean } & (
    | { source: "generation" }
    | { source: "history"; record: Generation }
    | { source: "history-loading"; controller: AbortController }
    | { source: "history-error"; id: string; error: Error }
);

function isAgentCall(record: Generation): boolean {
    return record.purpose === "AGENT_CHAT" || record.purpose === "AGENT_TASK";
}

function historyCost(record: Generation, t: ReturnType<typeof useLabels>): string {
    if (record.costState === "UNKNOWN") return t("unknown");
    return record.costUsd == null ? "" : `USD ${record.costUsd}`;
}

function historyPrompt(record: Generation, t: ReturnType<typeof useLabels>): string {
    if (record.purpose === "AGENT_CHAT") return t("privateChatPrompt");
    if (record.taskId || record.purpose === "AGENT_TASK") return t("privateTaskPrompt");
    if (record.errorCode === "AI_GENERATION_EXPIRED") return t("expiredPrompt");
    if (record.errorCode === "AI_OUTPUT_WITHHELD") return t("withheldPrompt");
    const prompt = record.context?.requirement;
    return (typeof prompt === "string" && prompt.trimStart().split(/\r\n|[\r\n\u2028\u2029]/, 1)[0]) || t("noPrompt");
}

function GenerationActionLabel({ action }: { action: (typeof generationActions)[number] }) {
    const t = useLabels();
    return (
        <span className="vq-ai-action-label">
            {generationActions.map((key) => (
                <span key={key} aria-hidden={key !== action || undefined}>
                    {t(key)}
                </span>
            ))}
        </span>
    );
}
/**
 * Builds the model and resource adapters for the workspace selected in the top-bar directory; switching spaces
 * replaces the form and stops async tasks from the previous space.
 */
export function AiPage({ section }: { section: AiSection }) {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { selected, signal } = useWorkspace();
    const navigate = useNavigate();
    const client = useQueryClient();
    const t = useLabels();
    const adapter = useMemo(() => new CloudAiAdapter(selected), [selected]);
    const resources = useMemo(() => new CloudResourceAdapter(selected), [selected]);
    if (!user) return <Navigate to="/login" />;
    return (
        <Panel title={section === "history" ? t("history") : tx("Generation & Analysis")} hideTitle>
            <WorkspaceStatus />
            {workspace && (
                <AiWorkspaceView
                    key={user.id + selected}
                    workspace={workspace}
                    adapter={adapter}
                    resources={resources}
                    signal={signal}
                    section={section}
                    onOpenCase={(id) => {
                        client.removeQueries({ queryKey: resourceDraftQueryKey(workspace.id, id), exact: true });
                        void navigate(resourceDetailHref("CASE", workspace.id, id));
                    }}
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
interface RequestInputs extends AiReferenceInputs {
    providerId: string;
    purpose: GenerationRequest["purpose"];
    prompt: string;
    openapi: string;
    data: string;
}
/**
 * The manual preview and reviewed request are stored together with the current inputs, so every real input change
 * atomically clears both review results; a successful preview merges only review data while keeping the current
 * inputs, and response ownership is still governed by the existing workspace lifetime.
 */
type RequestState = {
    inputs: RequestInputs;
    preview?: S["AiContextDTO"];
    reviewedRequest?: GenerationRequest;
    result?: GenerationResult;
};
/**
 * The generation form uses only the current workspace's Providers; call records and generation drafts are managed
 * separately, and status filtering or page changes do not alter reviewed inputs.
 * Output must be applied as a draft after human review, then separately validated and published through the
 * resource editor.
 */
type AiWorkspaceProps = {
    workspace: Workspace;
    adapter: AiAdapter;
    resources: ResourceAdapter;
    signal?: AbortSignal;
    section?: AiSection;
    onOpenCase?: (id: string) => void;
};

export function AiWorkspaceView(props: AiWorkspaceProps) {
    const lifetime = useRequestLifetime(props.signal);
    if (!lifetime) return <PageLoading />;
    return <AiWorkbench key={props.workspace.id} {...props} signal={lifetime.signal} />;
}

function AiWorkbench({
    workspace,
    adapter,
    resources,
    signal: parent,
    section,
    onOpenCase,
}: AiWorkspaceProps & { signal: AbortSignal }) {
    useAppLocale();
    const timeZone = useDisplayTimeZone();
    const t = useLabels();
    const { signal, providers, rows, accessDenied, busy, error, setError, action } = useProviderDirectory(
        workspace,
        adapter,
        parent,
    );
    const showGeneration = section !== "history";
    const showHistory = section !== "generation-analysis";
    const edit = hasWorkspacePermission(workspace, "edit") && !workspace.archived;
    const canCancel = (record: Generation) =>
        edit && !record.taskId && !isAgentCall(record) && record.status === "RUNNING";
    const [generating, setGenerating] = useState(false);
    const [requestState, setRequestState] = useState<RequestState>({
        inputs: {
            providerId: "",
            purpose: "CASE_DRAFT",
            prompt: "",
            versions: [],
            openapi: "{}",
            data: "{}",
            resourceId: "",
            runId: "",
        },
    });
    const { inputs, preview, reviewedRequest, result } = requestState;
    const { providerId, purpose, prompt, versions, openapi, data, resourceId, runId } = inputs;
    const requestForm = useRef<HTMLFormElement>(null);
    const focusInvalid = useRef(false);
    const [invalidInputs, setInvalidInputs] = useState<Partial<Record<keyof RequestInputs, boolean>>>({});
    const clearInputError = useCallback((field: keyof RequestInputs) => {
        setInvalidInputs((current) => (current[field] ? { ...current, [field]: false } : current));
    }, []);
    useLayoutEffect(() => {
        if (!focusInvalid.current) return;
        focusInvalid.current = false;
        if (!Object.values(invalidInputs).some(Boolean)) return;
        const field = requestForm.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
        (field?.querySelector<HTMLElement>('[role="textbox"], textarea') ?? field)?.focus();
    }, [invalidInputs]);
    /**
     * All request field writes share one stable callback and compare raw values inside the functional update; an
     * edit to the same value keeps the original review object, while a real edit that later restores the original
     * value still requires a new preview. The state updater triggers no other state or cleanup side effects.
     */
    const changeInput = useCallback(
        <K extends keyof RequestInputs>(field: K, value: RequestInputs[K]) => {
            clearInputError(field);
            setRequestState((current) =>
                Object.is(current.inputs[field], value)
                    ? current
                    : {
                          inputs: { ...current.inputs, [field]: value },
                      },
            );
        },
        [clearInputError],
    );
    const [drawer, setDrawer] = useState<ReviewDrawer>();
    const [editorId, setEditorId] = useState("");
    const hasResult = generating || !!result;
    const historyOpener = useRef<HTMLButtonElement | null>(null);
    const resultOpener = useRef<HTMLButtonElement | null>(null);
    const previewOpener = useRef<HTMLButtonElement | null>(null);
    const viewingResult = drawer?.source === "generation";
    const drawerRecord = drawer?.source === "history" ? drawer.record : viewingResult ? result?.record : undefined;
    const drawerError = viewingResult ? result?.error : undefined;
    const drawerStatus = drawerRecord?.status ?? (drawerError ? "FAILED" : "RUNNING");
    const drawerPurpose = drawerRecord && isAgentCall(drawerRecord) ? t(drawerRecord.purpose) : t("output");
    const openResult = () => setDrawer({ source: "generation", open: true });
    const closeDrawer = () => {
        if (drawer?.source === "history-loading") drawer.controller.abort();
        setEditorId("");
        setDrawer((current) => current && { ...current, open: false });
    };
    // This read belongs to the open drawer. Closing it must never cancel the underlying generation.
    const readHistory = async (id: string) => {
        if (signal.aborted || busy) return;
        const controller = new AbortController();
        const request = AbortSignal.any([signal, controller.signal]);
        const loading: ReviewDrawer = { source: "history-loading", open: true, controller };
        setDrawer(loading);
        const settle = (next: ReviewDrawer) => {
            if (!request.aborted) setDrawer((current) => (current === loading ? next : current));
        };
        try {
            const record = await adapter.get(id, request);
            settle({ source: "history", open: true, record });
        } catch (error) {
            settle({
                source: "history-error",
                open: true,
                id,
                error: error instanceof Error ? error : new Error(t("failed")),
            });
        }
    };
    const requestField = useId();
    const [historyFilters, setHistoryFilters] = useState(emptyAiHistoryFilters);
    const [historyFilterOpen, setHistoryFilterOpen] = useState(false);
    const [period, setPeriod] = useState<GenerationUsagePeriod>("ALL");
    const historyPeriod = section === "history" ? period : undefined;
    const conditions = {
        statuses: historyFilters.status.join(",") || undefined,
        purpose: historyFilters.purpose.join(",") || undefined,
        actorId: historyFilters.actorId || undefined,
        costMin: historyFilters.costMin || undefined,
        costMax: historyFilters.costMax || undefined,
        ...dateRangeInstants(historyFilters.startDate, historyFilters.endDate, timeZone),
    };
    const historyFiltered = Object.values(conditions).some((value) => value !== undefined) || period !== "ALL";
    const displayedTime = useTableTimestamp();
    const history = useCollectionPage({
        sorting: {
            table: "calls",
            fields: {
                purpose: t("purpose"),
                status: t("status"),
                cost: t("cost"),
                inputTokens: t("tokensIn"),
                outputTokens: t("tokensOut"),
                createdAt: t("time"),
            },
        },
        queryKey: ["workspace", workspace.id, "ai", "history", conditions, historyPeriod],
        queryFn: ({ pageParam, signal: request }) =>
            adapter.history({ ...pageParam, ...conditions, period: historyPeriod }, AbortSignal.any([signal, request])),
    });
    const readUsage = adapter.usage;
    const usage = useQuery({
        queryKey: ["workspace", workspace.id, "ai", "usage", period, conditions, history.params.q],
        queryFn:
            historyPeriod && readUsage
                ? ({ signal: request }) =>
                      readUsage({ period, ...conditions, q: history.params.q }, AbortSignal.any([signal, request]))
                : skipToken,
    });
    const calls = history.isSuccess ? history.data.items : [];
    const historySection = useRef<HTMLElement>(null);
    const historyFilter = useRef<HTMLButtonElement>(null);
    const retryTarget = useRef<"table" | "chart" | "provider">();
    const retry = (target: NonNullable<typeof retryTarget.current>) => {
        retryTarget.current = target;
        void (target === "table" ? history : target === "chart" ? usage : providers).refetch();
    };
    // A successful retry removes its button. Keep the user's place unless they have moved elsewhere.
    useLayoutEffect(() => {
        const target = retryTarget.current;
        if (!target) return;
        const query = target === "table" ? history : target === "chart" ? usage : providers;
        if (query.isFetching || query.isPending || (target === "provider" && rows.length > 0 && !providerId)) return;
        retryTarget.current = undefined;
        if (!query.isSuccess || document.activeElement !== document.body) return;
        if (target === "table") historyFilter.current?.focus();
        if (target === "chart")
            historySection.current?.querySelector<HTMLElement>('button[aria-pressed="true"]')?.focus();
        if (target === "provider")
            requestForm.current?.querySelector<HTMLElement>('[role="combobox"]:enabled')?.focus();
    }, [history, usage, providers, providerId, rows.length]);
    const callView = { ...history.view, rows: calls };
    const caller = (entry: Generation) => (entry.taskId ? t("analysisTask") : entry.actorName);
    const choices = useSelectedOptions(
        ["workspace", workspace.id, "ai-provider"],
        accessDenied ? [] : [providerId],
        rows,
        (row) => row.id,
        (id, qs) => adapter.provider(id, AbortSignal.any([qs, signal])),
    );
    const provider = choices.find((p) => p.id === providerId);
    const setProvider = useCallback((id: string) => changeInput("providerId", id), [changeInput]);
    // Authorization loss invalidates both reviewed and in-flight previews. Never clear a
    // generation that was already submitted or its result when refreshing the directory.
    const previewGeneration = useRef(0);
    useLayoutEffect(() => {
        if (!accessDenied || hasResult || !providerId) return;
        previewGeneration.current++;
        setProvider("");
    }, [accessDenied, hasResult, providerId, setProvider]);
    const firstProviderId = rows[0]?.id;
    useEffect(() => {
        if (!providerId && firstProviderId) setProvider(firstProviderId);
    }, [providerId, firstProviderId, setProvider]);
    const refresh = async () => {
        await Promise.all([history.refetch(), historyPeriod && readUsage ? usage.refetch() : undefined]);
    };
    const editor = useQuery({
        queryKey: ["workspace", workspace.id, "ai", "editor", editorId],
        queryFn: ({ signal: request }) => adapter.resource(editorId, AbortSignal.any([signal, request])),
        enabled: !!editorId,
    });
    const requestDisabled = !edit || busy || generating;
    const previewDisabled = requestDisabled || !provider?.enabled;
    const runRequired = purpose === "FAILURE_ANALYSIS";
    const generateFromPreview = async () => {
        if (accessDenied || requestDisabled || !reviewedRequest || signal.aborted) return;
        const currentRequest = reviewedRequest;
        setGenerating(true);
        setError("");
        openResult();
        const settleResult = (result: GenerationResult) =>
            setRequestState((current) =>
                current.reviewedRequest === currentRequest
                    ? { ...current, reviewedRequest: undefined, result }
                    : current,
            );
        try {
            const accepted = await adapter.generate(currentRequest, signal);
            const record = await trackAiGeneration(adapter, accepted, signal);
            if (signal.aborted) return;
            settleResult({ record });
            void refresh();
        } catch (failure: unknown) {
            if (!signal.aborted)
                settleResult({ error: (failure instanceof Error && failure.message) || t("generationFailed") });
        } finally {
            if (!signal.aborted) setGenerating(false);
        }
    };
    const previewRequest = () => {
        if (previewDisabled) return;
        const versionIds = versions.map((version) => version.id);
        const apiDocument = parseInputJson(openapi.trim() || "{}");
        const contextData = parseInputJson(data.trim() || "{}");
        const invalid = {
            prompt: !prompt.trim(),
            resourceId: !!resourceId && validateSchema("Id", resourceId).length > 0,
            runId: (runRequired || !!runId) && validateSchema("Id", runId).length > 0,
            versions:
                versionIds.length > maxAiReferenceVersions ||
                new Set(versionIds).size !== versionIds.length ||
                versionIds.some((id) => validateSchema("Id", id).length > 0),
            openapi: validateSchema("JsonObject", apiDocument).length > 0,
            data: validateSchema("JsonValue", contextData).length > 0,
        };
        setInvalidInputs(invalid);
        if (Object.values(invalid).some(Boolean)) {
            focusInvalid.current = true;
            return;
        }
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
        const generation = previewGeneration.current;
        void action(async () => {
            const p = await adapter.preview(req, signal);
            if (signal.aborted) return;
            if (generation !== previewGeneration.current) throw new Error(tx("FORBIDDEN"));
            setRequestState((current) =>
                current.inputs === inputs
                    ? { inputs, preview: p, reviewedRequest: { ...req, contextHash: p.contextHash } }
                    : current,
            );
        }, t("contextReady"));
    };
    const generationForm = (
        <>
            {!edit && (
                <p className="vq-ai-request-note" role="status">
                    {t(workspace.archived ? "archivedWorkspace" : "readonly")}
                </p>
            )}
            {providers.isPending && <Spinner label={t("loading")} />}
            <form
                ref={requestForm}
                className="vq-ai-request"
                onSubmit={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    previewRequest();
                }}
            >
                <fieldset
                    className="vq-ai-request-group"
                    aria-labelledby={`${requestField}-basics`}
                    disabled={requestDisabled}
                >
                    <h3 id={`${requestField}-basics`}>{t("requestBasics")}</h3>
                    <div className="vq-ai-request-fields">
                        <div>
                            <Field
                                label={t("provider")}
                                htmlFor={`${requestField}-provider`}
                                hint={t("providerHint")}
                                required
                            >
                                <Select
                                    id={`${requestField}-provider`}
                                    escapeClosesSelectOnly
                                    appearance="default-dropdown"
                                    placeholder="—"
                                    columnHeaders={[tx("Provider"), tx("Status")]}
                                    selectedColumns={
                                        provider && [provider.name, provider.enabled ? t("enabled") : t("disabled")]
                                    }
                                    disabled={requestDisabled || !choices.length}
                                    required
                                    value={providerId}
                                    onValueChange={setProvider}
                                >
                                    {choices.map((p) => (
                                        <SelectItem key={p.id} value={p.id} tooltip={p.name}>
                                            <span data-option-fields="">
                                                <span>{p.name}</span>{" "}
                                                <span>{p.enabled ? t("enabled") : t("disabled")}</span>
                                            </span>
                                        </SelectItem>
                                    ))}
                                </Select>
                            </Field>
                            {(providers.view.pageCount > 1 || providers.view.search) && (
                                <CollectionControls
                                    label={t("provider")}
                                    view={providers.view}
                                    busy={providers.isFetching}
                                />
                            )}
                        </div>
                        <Field
                            label={t("purpose")}
                            htmlFor={`${requestField}-purpose`}
                            hint={t("purposeHint")}
                            required
                        >
                            <Select
                                id={`${requestField}-purpose`}
                                appearance="default-dropdown"
                                disabled={requestDisabled}
                                required
                                value={purpose}
                                onValueChange={(value) => {
                                    if (value !== purpose && !runId) clearInputError("runId");
                                    changeInput("purpose", value as GenerationRequest["purpose"]);
                                }}
                            >
                                {generationPurposes.map((value) => (
                                    <SelectItem key={value} value={value}>
                                        {t(value)}
                                    </SelectItem>
                                ))}
                            </Select>
                        </Field>
                    </div>
                    <Field
                        label={t("requirement")}
                        htmlFor={`${requestField}-prompt`}
                        hint={t("requirementHint")}
                        invalid={invalidInputs.prompt}
                        required
                    >
                        <Textarea
                            id={`${requestField}-prompt`}
                            rows={5}
                            required
                            maxLength={16000}
                            value={prompt}
                            onChange={(e) => changeInput("prompt", e.target.value)}
                        />
                    </Field>
                </fieldset>
                <fieldset
                    className="vq-ai-request-group"
                    aria-labelledby={`${requestField}-references`}
                    disabled={requestDisabled}
                >
                    <h3 id={`${requestField}-references`}>{t("requestContext")}</h3>
                    <AiRequestReferences
                        workspaceId={workspace.id}
                        resources={resources}
                        signal={signal}
                        fieldPrefix={requestField}
                        value={inputs}
                        invalid={invalidInputs}
                        disabled={requestDisabled}
                        runRequired={runRequired}
                        onVersionsChange={(items) => changeInput("versions", items)}
                        onCaseChange={(id) => changeInput("resourceId", id)}
                        onRunChange={(id) => changeInput("runId", id)}
                    />
                    <div className="vq-ai-request-fields vq-ai-request-json">
                        {(["openapi", "data"] as const).map((field) => {
                            const id = `${requestField}-${field}`;
                            const label = t(field);
                            return (
                                <Field
                                    key={field}
                                    label={label}
                                    htmlFor={id}
                                    hint={t(`${field}Hint`)}
                                    invalid={invalidInputs[field]}
                                >
                                    <SourceEditor
                                        id={id}
                                        label={label}
                                        value={inputs[field]}
                                        readOnly={requestDisabled}
                                        automaticTabNavigation
                                        onChange={(value) => changeInput(field, value)}
                                    />
                                </Field>
                            );
                        })}
                    </div>
                </fieldset>
                <div className="vq-ai-request-actions">
                    <Button ref={previewOpener} size="regular" disabled={previewDisabled} type="submit">
                        <GenerationActionLabel action="preview" />
                    </Button>
                </div>
            </form>
            {(preview || hasResult) && (
                <section className="vq-ai-context-preview" aria-labelledby={`${requestField}-preview`}>
                    <h3 id={`${requestField}-preview`}>{t(preview ? "context" : "generationResult")}</h3>
                    {preview && (
                        <div className="vq-ai-request-fields">
                            <GenerationJson title={t("contextData")} value={preview.context} />
                            <GenerationJson title={t("contextSources")} value={preview.provenance} />
                        </div>
                    )}
                    <div className="vq-ai-context-actions">
                        {preview && (
                            <dl>
                                <div>
                                    <dt>{t("tokenBound")}</dt>
                                    <dd>{preview.inputTokenBound}</dd>
                                </div>
                                <div>
                                    <dt>{t("reservedBudget")}</dt>
                                    <dd>{preview.reservedUsd}</dd>
                                </div>
                            </dl>
                        )}
                        <div className="vq-ai-generation-actions">
                            {hasResult ? (
                                <Button ref={resultOpener} size="regular" tone="secondary" onClick={openResult}>
                                    <GenerationActionLabel action="viewGenerationResult" />
                                </Button>
                            ) : (
                                <Button
                                    size="regular"
                                    disabled={requestDisabled || !reviewedRequest}
                                    onClick={() => void generateFromPreview()}
                                >
                                    <GenerationActionLabel action="generate" />
                                </Button>
                            )}
                        </div>
                    </div>
                </section>
            )}
        </>
    );
    return (
        <div
            className={
                section === "generation-analysis"
                    ? "vq-ai vq-ai-workbench vq-ai-generation-workbench"
                    : "vq-ai vq-ai-workbench"
            }
        >
            <PageLoading
                pending={(showGeneration && providers.isPending) || (showHistory && history.isPending)}
                initialOnly
            />
            {showGeneration && providers.error && (
                <ErrorState error={providers.error} retry={() => retry("provider")} />
            )}
            {showGeneration && generationForm}
            {showHistory && (
                <section
                    ref={historySection}
                    aria-label={t("history")}
                    className={section === "history" ? "vq-ai-standalone-history" : undefined}
                >
                    {historyPeriod && (
                        <UsageChart
                            period={period}
                            points={usage.data?.points ?? []}
                            loading={usage.isPending && !usage.isError}
                            error={usage.error && <ErrorState error={usage.error} retry={() => retry("chart")} />}
                            onPeriodChange={(next) => {
                                setPeriod(next);
                                callView.setPage(1);
                            }}
                        />
                    )}
                    {section === undefined && (
                        <div className="vq-ai-pagination">
                            <h3>{t("history")}</h3>
                            <IconButton
                                aria-label={t("refresh")}
                                tooltip={t("refresh")}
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
                    {error && <p role="alert">{t("historyRefreshFailed")}</p>}
                    {historyFilterOpen && (
                        <AiHistoryFilterDialog
                            value={historyFilters}
                            workspaceId={workspace.id}
                            signal={signal}
                            onClose={() => setHistoryFilterOpen(false)}
                            onApply={(filters) => {
                                setHistoryFilters(filters);
                                callView.setPage(1);
                                setHistoryFilterOpen(false);
                            }}
                        />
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
                            { label: t("caller"), value: caller },
                            { label: t("status"), value: (call) => t(call.status) },
                            { label: t("cost"), value: (call) => historyCost(call, t) },
                            { label: t("tokensIn"), value: (call) => call.inputTokens },
                            { label: t("tokensOut"), value: (call) => call.outputTokens },
                            { label: t("time"), value: (call) => displayedTime(call.createdAt) },
                        ]}
                        beforeDownload={
                            <>
                                <Button
                                    tone="secondary"
                                    size="regular"
                                    className="vq-table-filter-button"
                                    ref={historyFilter}
                                    aria-haspopup="dialog"
                                    onClick={() => setHistoryFilterOpen(true)}
                                >
                                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                        <path
                                            d="M2 4.5h12M4.5 8h7M6.5 11.5h3"
                                            stroke="currentColor"
                                            strokeWidth="1.5"
                                            strokeLinecap="round"
                                        />
                                    </svg>
                                    {tx("Filter")}
                                </Button>
                                <TableResetButton
                                    onReset={() => {
                                        if (!historyFiltered && !history.params.q && callView.page === 1)
                                            void refresh();
                                        setPeriod("ALL");
                                        setHistoryFilters(emptyAiHistoryFilters);
                                        callView.setSearch("");
                                        callView.setPage(1);
                                    }}
                                />
                            </>
                        }
                    >
                        <TableViewport>
                            <Table appearance="standard" className="vq-ai-history-table" aria-label={t("history")}>
                                <thead>
                                    <tr>
                                        <th className="vq-table-compact">{t("purpose")}</th>
                                        <th className="vq-table-compact">{t("caller")}</th>
                                        <th className="vq-ai-history-prompt">{t("prompt")}</th>
                                        <th className="vq-table-center vq-table-compact">{t("status")}</th>
                                        <th className="vq-table-center vq-table-compact">{t("cost")}</th>
                                        <th className="vq-table-center vq-table-compact">{t("tokensIn")}</th>
                                        <th className="vq-table-center vq-table-compact">{t("tokensOut")}</th>
                                        <th className="vq-table-compact">{t("time")}</th>
                                        <TableActionHeader />
                                    </tr>
                                </thead>
                                <TableBody
                                    columns={9}
                                    loading={history.isFetching && !callView.rows.length}
                                    loadingLabel={t("loading")}
                                >
                                    {!callView.rows.length && (
                                        <tr>
                                            <TableStateCell colSpan={9}>
                                                {history.error ? (
                                                    <ErrorState error={history.error} retry={() => retry("table")} />
                                                ) : (
                                                    t(
                                                        callView.search || historyFiltered
                                                            ? "noMatchingCalls"
                                                            : "noHistory",
                                                    )
                                                )}
                                            </TableStateCell>
                                        </tr>
                                    )}
                                    {callView.rows.map((g) => (
                                        <tr key={g.id}>
                                            <td>{t(g.purpose)}</td>
                                            <td>
                                                <Tooltip
                                                    content={g.taskId ?? g.actorId}
                                                    focusable={!!(g.taskId ?? g.actorId)}
                                                    disableHoverableContent
                                                >
                                                    <span className="vq-ai-history-caller">{caller(g)}</span>
                                                </Tooltip>
                                            </td>
                                            <td className="vq-ai-history-prompt">{historyPrompt(g, t)}</td>
                                            <td>
                                                <StatusTag tone={callTones[g.status]}>{t(g.status)}</StatusTag>
                                            </td>
                                            <td>{historyCost(g, t)}</td>
                                            <td>{g.inputTokens}</td>
                                            <td>{g.outputTokens}</td>
                                            <td>
                                                <time dateTime={g.createdAt}>{displayedTime(g.createdAt)}</time>
                                            </td>
                                            <TableActionCell className="vq-ai-history-actions">
                                                {!g.taskId && (
                                                    <RowActions>
                                                        <IconButton
                                                            tone="secondary"
                                                            aria-label={t("view")}
                                                            tooltip={t("view")}
                                                            disabled={busy}
                                                            onClick={(event) => {
                                                                historyOpener.current = event.currentTarget;
                                                                void readHistory(g.id);
                                                            }}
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
                                                        <RowActionSlot reserve={edit}>
                                                            {canCancel(g) && (
                                                                <IconButton
                                                                    tone="danger"
                                                                    aria-label={t("cancel")}
                                                                    tooltip={t("cancel")}
                                                                    disabled={busy}
                                                                    onClick={(event) => {
                                                                        const view = event.currentTarget
                                                                            .closest("tr")
                                                                            ?.querySelector("button");
                                                                        void action(
                                                                            async () => {
                                                                                await adapter.cancel(g.id, signal);
                                                                                await refresh();
                                                                            },
                                                                            t("CANCELLED"),
                                                                            undefined,
                                                                            () => {
                                                                                (view?.isConnected
                                                                                    ? view
                                                                                    : historyFilter.current
                                                                                )?.focus();
                                                                            },
                                                                        );
                                                                    }}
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
                                                        </RowActionSlot>
                                                    </RowActions>
                                                )}
                                            </TableActionCell>
                                        </tr>
                                    ))}
                                </TableBody>
                            </Table>
                        </TableViewport>
                    </DataTable>
                </section>
            )}
            <Sheet
                open={!!drawer?.open && (viewingResult ? showGeneration && hasResult : showHistory)}
                resizable
                fallbackFocus={viewingResult ? resultOpener : historyOpener}
                onAfterClose={
                    viewingResult && showGeneration
                        ? () => (resultOpener.current ?? previewOpener.current)?.focus({ preventScroll: true })
                        : undefined
                }
                onOpenChange={(open) => {
                    if (!open && !busy) closeDrawer();
                }}
                title={
                    editorId
                        ? editor.isSuccess
                            ? `${t("CASE_DRAFT")} · ${editor.data.name}`
                            : t("CASE_DRAFT")
                        : !viewingResult && !drawerRecord
                          ? t("history")
                          : `${drawerPurpose} · ${t(drawerStatus)}`
                }
            >
                <div
                    className={
                        viewingResult ? "vq-ai-generation-detail vq-ai-generation-result" : "vq-ai-generation-detail"
                    }
                >
                    {editorId ? (
                        editor.error ? (
                            <ErrorState error={editor.error} retry={() => void editor.refetch()} />
                        ) : editor.data ? (
                            <DraftLoader
                                key={editorId}
                                inResourceDrawer
                                resource={editor.data}
                                workspace={workspace}
                                adapter={resources}
                                signal={signal}
                                refresh={refresh}
                                onResource={() => void editor.refetch()}
                                webConsole={false}
                            />
                        ) : (
                            <Spinner label={t("loading")} />
                        )
                    ) : drawer?.source === "history-loading" ? (
                        <Spinner label={t("loading")} />
                    ) : drawer?.source === "history-error" ? (
                        <ErrorState error={drawer.error} retry={() => void readHistory(drawer.id)} />
                    ) : drawerError ? (
                        <p role="alert">{drawerError}</p>
                    ) : drawerStatus === "RUNNING" ? (
                        viewingResult && generating ? (
                            <Spinner label={t("RUNNING")} />
                        ) : (
                            <p className="vq-ai-generation-pending" role="status">
                                {t(drawerRecord && canCancel(drawerRecord) ? "pending" : "pendingReadOnly")}
                            </p>
                        )
                    ) : (
                        drawerRecord && (
                            <GenerationDetail
                                key={drawerRecord.id}
                                generation={drawerRecord}
                                compact={!viewingResult}
                                onReviewed={(record) => {
                                    if (viewingResult)
                                        setRequestState((current) =>
                                            current.result?.record?.id === record.id
                                                ? { ...current, result: { record } }
                                                : current,
                                        );
                                    else setDrawer({ source: "history", open: true, record });
                                }}
                                onEdit={(id) => {
                                    if (!onOpenCase) {
                                        setEditorId(id);
                                        return;
                                    }
                                    closeDrawer();
                                    onOpenCase(id);
                                }}
                                onOpenCase={onOpenCase}
                                edit={edit}
                                busy={busy}
                                action={action}
                                adapter={adapter}
                                signal={signal}
                                refresh={refresh}
                            />
                        )
                    )}
                </div>
            </Sheet>
        </div>
    );
}

function GenerationJson({
    title,
    value,
    compact = false,
    description,
    className,
}: {
    title: string;
    value: unknown;
    compact?: boolean;
    description?: ReactNode;
    className?: string;
}) {
    return (
        <div className={className}>
            <h4>{title}</h4>
            {description}
            <SourceEditor value={json(value)} label={title} readOnly automaticTabNavigation compact={compact} />
        </div>
    );
}

/**
 * The latest generation and call history share the same review form and receipt handling.
 */
function GenerationDetail({
    generation,
    compact,
    onReviewed,
    onEdit,
    onOpenCase,
    edit,
    busy,
    action,
    adapter,
    signal,
    refresh,
}: {
    generation: Generation;
    compact: boolean;
    onReviewed: (g: Generation) => void;
    onEdit: (resourceId: string) => void;
    onOpenCase?: (resourceId: string) => void;
    edit: boolean;
    busy: boolean;
    action: ReturnType<typeof useProviderDirectory>["action"];
    adapter: AiAdapter;
    signal: AbortSignal;
    refresh: () => Promise<unknown>;
}) {
    const t = useLabels();
    const reviewField = useId();
    const [key, setResourceKey] = useState("");
    const [name, setName] = useState("");
    const draftAction = useRef<HTMLButtonElement>(null);
    // Successful review removes the submitting control before the feedback dialog closes.
    const returnToResult = (trigger: HTMLElement) => {
        const sheet = trigger.closest<HTMLElement>('[role="dialog"]');
        return () => {
            if (sheet?.isConnected) (draftAction.current ?? sheet).focus({ preventScroll: true });
        };
    };
    const errorCode = generation.errorCode;
    if (isAgentCall(generation)) {
        return (
            <>
                {errorCode && <p role="alert">{agentProblem(errorCode)}</p>}
                <p>{t("privateAgentDetails")}</p>
                <dl>
                    <dt>{t("tokensIn")}</dt>
                    <dd>{generation.inputTokens ?? t("unknown")}</dd>
                    <dt>{t("tokensOut")}</dt>
                    <dd>{generation.outputTokens ?? t("unknown")}</dd>
                    <dt>{t("cost")}</dt>
                    <dd>{historyCost(generation, t)}</dd>
                </dl>
            </>
        );
    }
    const errorMessage =
        generation.purpose === "CONNECTION_TEST"
            ? connectionFailure(errorCode)
            : errorCode &&
              t(`generationErrors.${errorCode}`, {
                  defaultValue: providerDiagnostic(errorCode, aiI18n.language) ?? t("generationUnavailable"),
              });
    const diagnosticMessage = errorCode && t(`demoDiagnostics.${errorCode}`, { defaultValue: errorCode });
    const diagnosticNote =
        errorCode && diagnosticMessage !== errorCode ? (
            <p className="vq-ai-diagnostic-note">
                <Tooltip content={errorCode} focusable disableHoverableContent>
                    <span>{diagnosticMessage}</span>
                </Tooltip>
            </p>
        ) : null;
    return (
        <>
            {generation.status === "SUCCEEDED" && <p>{t("review")}</p>}
            {generation.status === "FAILED" && !errorCode && <p role="alert">{t("generationFailed")}</p>}
            {generation.status === "CANCELLED" && !errorCode && <p role="status">{t("generationCancelled")}</p>}
            {errorCode && !diagnosticNote && <p role="alert">{errorMessage}</p>}
            {generation.diagnostics ? (
                <GenerationJson
                    title={t("diagnostics")}
                    value={generation.diagnostics}
                    description={diagnosticNote}
                    compact
                />
            ) : (
                diagnosticNote
            )}
            {generation.original != null && (
                <GenerationJson
                    className="vq-ai-generation-pane"
                    title={t("original")}
                    value={generation.original}
                    compact={compact}
                />
            )}
            {generation.output != null && (
                <GenerationJson
                    className="vq-ai-generation-pane"
                    title={t("output")}
                    value={generation.output}
                    compact={compact}
                />
            )}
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
                        void action(
                            async () => {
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
                                if (!onOpenCase || !g.resourceId) await refresh();
                                return g.resourceId;
                            },
                            t("reviewSaved"),
                            (id) => {
                                if (id) onOpenCase?.(id);
                            },
                            returnToResult(event.currentTarget),
                        );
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
                                        pattern={String.raw`[A-Z_][A-Z0-9_.\-]{0,159}`}
                                        value={key}
                                        onChange={(e) => setResourceKey(e.target.value.toUpperCase())}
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
                        <div className="vq-ai-actions">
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
                                onClick={(event) =>
                                    void action(
                                        async () => {
                                            const g = await adapter.review(
                                                generation.id,
                                                { decision: "REJECT" },
                                                signal,
                                            );
                                            if (signal.aborted) return;
                                            onReviewed(g);
                                            await refresh();
                                        },
                                        t("reviewSaved"),
                                        undefined,
                                        returnToResult(event.currentTarget),
                                    )
                                }
                            >
                                {t("reject")}
                            </Button>
                        </div>
                    </fieldset>
                </form>
            )}
            {generation.status === "REVIEWED" && generation.resourceId && (
                <div className="vq-ai-actions">
                    <Button
                        ref={draftAction}
                        size="regular"
                        tone="secondary"
                        onClick={() => onEdit(requirePresent(generation.resourceId))}
                    >
                        {t(onOpenCase ? "openCase" : "edit")}
                    </Button>
                </div>
            )}
        </>
    );
}
