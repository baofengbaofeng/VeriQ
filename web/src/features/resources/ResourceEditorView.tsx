import { ErrorState, requestErrorMessage } from "../../components/ErrorState";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspaces/workspace-access";
import { VersionSelectionScope } from "./version-selection";
import { useQueries } from "@tanstack/react-query";
import { TemporaryTableScope } from "../temporary-tables/temporary-table";
import { tx, useAppLocale } from "../../i18n/locale";
import { useId, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { FormProvider, useForm, useWatch } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { validateSchema, type DatasetV2, type ResourceDocumentV1, type ResourceKind } from "@veriq/contracts";
import { Section } from "@veriq/ui";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { type Workspace } from "../workspaces/adapters";
import { ApiError, inheritAgentFormSignal } from "../../transport/api";
import { Button, Tooltip } from "../../components";
import adminIcons from "../../styles/admin-icons.svg?no-inline";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { useOperationFeedback, type PendingOperation } from "../../components/operation-feedback";
import { CloudResourceAdapter, type ResourceAdapter, type Resource, type Draft, type Receipt } from "./adapters";
import { formJson } from "./datasets/dataset-import";
import { ImportRows } from "./datasets/DatasetImportRows";
import { ResourceForms } from "./ResourceForms";
import { Monaco, MonacoDiff } from "./Monaco";
import { FormDialog } from "../../components/FormDialog";
import { useEditorTranslationOptions } from "./i18n";
import type { EditorValues, VersionOption } from "./fields";
import "./resources.css";
import "./resource-console.css";
import {
    type ValidationCandidate,
    type PublicationWaiter,
    receiptMatchesCandidate,
    ValidationState,
} from "./publication";
import { VersionHistory } from "./VersionHistory";
import { Impact } from "./GeneratedSources";
import { clean, pretty, editableRole, ResourceLifetime, usesLocalizedHeading, diagnosticRows } from "./editor-support";

const schemas: Record<ResourceKind, string> = {
    CASE: "CaseDslV1",
    ELEMENT_CATALOG: "ElementCatalogV1",
    ASSERTION_TEMPLATE: "AssertionTemplateV1",
    DATASET: "DatasetDocument",
    FLOW: "FlowV1",
    FIXTURE: "FixtureV1",
    SUITE: "SuiteV1",
    ENVIRONMENT: "EnvironmentV1",
};

type DraftLoaderProps = {
    resource: Resource;
    adapter: ResourceAdapter;
    workspace: Workspace;
    signal: AbortSignal;
    refresh: () => Promise<unknown>;
    onResource: (r: Resource) => void;
    webConsole: boolean;
    standalone?: boolean;
};

export function DraftLoader(props: DraftLoaderProps) {
    return (
        <ResourceLifetime parent={props.signal} fallback={<p role="status">{tx("正在加载草稿 / Loading draft…")}</p>}>
            {(signal) => <DraftQuery {...props} signal={signal} />}
        </ResourceLifetime>
    );
}

function DraftQuery(props: DraftLoaderProps) {
    useAppLocale();
    const draft = useQuery({
        queryKey: ["workspace", props.workspace.id, "draft", props.resource.id],
        queryFn: ({ signal: querySignal }) =>
            props.adapter.draft(props.resource.id, AbortSignal.any([props.signal, querySignal])),
    });
    const denied = draft.error instanceof ApiError && [401, 403, 404].includes(draft.error.status);
    const feedback = draft.error && <ErrorState error={draft.error} retry={() => void draft.refetch()} />;
    if (!draft.data || denied) return feedback ?? <p role="status">{tx("正在加载草稿 / Loading draft…")}</p>;
    // When a background re-read fails temporarily, keep the existing editor and just-entered content; place the
    // retry area after the editor, and a recovered re-read does not reset the draft.
    return (
        <>
            <ResourceEditorView {...props} initial={draft.data} />
            <div>{feedback}</div>
        </>
    );
}

type ResourceEditorViewProps = {
    resource: Resource;
    adapter: ResourceAdapter;
    workspace: Workspace;
    signal?: AbortSignal;
    initial: Draft;
    refresh: () => Promise<unknown>;
    onResource: (r: Resource) => void;
    webConsole?: boolean;
    standalone?: boolean;
};

/**
 * The single-resource editor unifies graphical forms, JSON, revision restore, and version history; only the same
 * saved draft and a matching receipt can participate in publishing.
 * AI and the desktop host still obtain drafts, immutable versions, and read-only generated source through
 * ResourceAdapter, and admin-console styling can be enabled separately.
 */
export function ResourceEditorView(props: ResourceEditorViewProps) {
    return (
        <ResourceLifetime parent={props.signal} fallback={<p role="status">{tx("正在加载草稿 / Loading draft…")}</p>}>
            {(signal) => (
                <TemporaryTableScope workspaceId={props.workspace.id} transport={props.adapter.temporaryTables}>
                    <ScopedResourceEditor {...props} signal={signal} />
                </TemporaryTableScope>
            )}
        </ResourceLifetime>
    );
}

function ScopedResourceEditor({
    resource,
    adapter,
    workspace,
    signal,
    initial,
    refresh,
    onResource,
    webConsole = false,
    standalone = false,
}: ResourceEditorViewProps & { signal: AbortSignal }) {
    const hasRouter = useInRouterContext();
    const { language } = useAppLocale();
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    const { showSuccess, showFailure, showPending } = useOperationFeedback();
    const dataset = resource.kind === "DATASET";
    const standaloneDatasetSource = dataset && standalone;
    const standaloneCatalog = standalone && resource.kind === "ELEMENT_CATALOG";
    const standaloneSourceEditor = standalone;
    const [defaultValues] = useState(() => ({ content: formJson(initial.content) }));
    const form = useForm<EditorValues>({
        defaultValues,
        shouldUnregister: false,
    });
    const watched = useWatch({ control: form.control, name: "content" });
    const content = useMemo(() => clean(watched) as ResourceDocumentV1, [watched]);
    const serialized = useMemo(() => pretty(content), [content]);
    const [initialText] = useState(serialized);

    const [saved, setSaved] = useState(initial),
        [mode, setMode] = useState<"form" | "json">("form"),
        [datasetTab, setDatasetTab] = useState<"form" | "json" | "import" | "versions" | "settings">("form"),
        [formLifetime, setFormLifetime] = useState(0),
        [datasetImportGeneration, setDatasetImportGeneration] = useState(0),
        [buffer, setBuffer] = useState(initialText),
        [jsonBaseline, setJsonBaseline] = useState(initialText),
        [error, setError] = useState<Error | null>(null),
        [busy, setBusy] = useState(false),
        [conflict, setConflict] = useState<Draft | null>(null),
        [validation, setValidation] = useState<ValidationCandidate | null>(null),
        [receipt, setReceipt] = useState<Receipt | null>(null),
        [receiptError, setReceiptError] = useState<Error | null>(null),
        [receiptRetry, setReceiptRetry] = useState(0),
        [rename, setRename] = useState(resource.name),
        [archivePrompt, setArchivePrompt] = useState(false);
    const archiveButton = useRef<HTMLButtonElement>(null);
    const archiveConfirmed = useRef(false);
    const validationGeneration = useRef(0),
        receiptRequest = useRef<AbortController | null>(null);
    const validationDialog = useRef<PendingOperation | null>(null);
    const publicationRequest = useRef<AbortController | null>(null);
    const publicationWaiter = useRef<PublicationWaiter | null>(null);
    const importSaveButton = useRef<HTMLButtonElement>(null);
    const reportedValidation = useRef<number>();
    const reportedReceiptError = useRef<{ generation: number; attempt: number }>();
    useEffect(() => () => validationDialog.current?.dismiss(), []);
    const invalidateValidation = () => {
        const generation = ++validationGeneration.current;
        publicationWaiter.current?.reject(new Error("VALIDATION_NOT_COMPLETED"));
        receiptRequest.current?.abort();
        receiptRequest.current = null;
        validationDialog.current?.dismiss();
        validationDialog.current = null;
        setValidation(null);
        setReceipt(null);
        setReceiptError(null);
        return generation;
    };
    const savedSerialized = useMemo(
        () => (saved.content === initial.content ? initialText : pretty(saved.content)),
        [saved.content, initial.content, initialText],
    );
    const jsonDirty = buffer !== jsonBaseline,
        dirty = serialized !== savedSerialized,
        writable = !adapter.readOnly && resource.status !== "ARCHIVED" && editableRole(workspace, resource.kind);
    const canPublish = writable && hasWorkspacePermission(workspace, "publish");
    const publicationState = useRef({ canPublish, draft: saved, clean: !dirty && !jsonDirty });
    // Publishing spans several async responses; use the latest committed permission and draft state to block old
    // requests, while a change immediately ends the current wait.
    useLayoutEffect(() => {
        const clean = !dirty && !jsonDirty;
        publicationState.current = { canPublish, draft: saved, clean };
        const waiting = publicationWaiter.current;
        if (!waiting) return;
        if (!canPublish) waiting.reject(new Error(t("readonly")));
        else if (!clean || saved.revision !== waiting.revision || saved.documentHash !== waiting.documentHash) {
            waiting.reject(new ApiError("STALE_REVISION", "Draft changed before publication", 409, ""));
        }
    }, [canPublish, saved, dirty, jsonDirty, t]);
    const jobId = validation?.jobId ?? "";
    const candidateIsCurrent =
        !!validation &&
        validation.generation === validationGeneration.current &&
        validation.workspaceId === workspace.id &&
        validation.resourceId === resource.id &&
        validation.revision === saved.revision &&
        validation.documentHash === saved.documentHash &&
        !dirty &&
        !jsonDirty;
    const currentReceipt =
        receipt && validation && candidateIsCurrent && receiptMatchesCandidate(receipt, validation) ? receipt : null;
    // The content snapshot changes only on actual editing, so validation need not parse another full JSON copy, and
    // UI state changes do not repeatedly process a large draft.
    const issues = useMemo(() => validateSchema(schemas[resource.kind], content.document), [resource.kind, content]);
    // Field hints read only the dataset versions referenced by the current draft, preserving each selected
    // reference's authorization boundary without loading the whole workspace's resources or version bodies.
    const referenceIds =
        content.kind === "CASE"
            ? [
                  ...new Set(
                      [
                          content.document.datasetVersionId,
                          ...Object.values(content.document.datasetBindings ?? {}),
                      ].filter((id): id is string => !!id),
                  ),
              ]
            : [];
    const references = useQueries({
        queries: referenceIds.map((id) => ({
            queryKey: ["workspace", workspace.id, "version-option", id],
            queryFn: ({ signal: query }: { signal: AbortSignal }) =>
                adapter.versionOption(id, AbortSignal.any([query, signal])),
        })),
    });
    const selectedVersions: VersionOption[] = references.flatMap(({ data }) =>
        data
            ? [
                  {
                      id: data.id,
                      name: data.resourceName,
                      kind: data.kind,
                      versionNo: data.versionNo,
                      content: data.content as ResourceDocumentV1,
                  },
              ]
            : [],
    );
    const {
        data: finishedJob,
        error: jobError,
        isPending: jobPending,
        isFetching: jobFetching,
        refetch: reloadJob,
    } = useQuery({
        queryKey: ["workspace", workspace.id, "validation-job", jobId],
        queryFn: ({ signal: querySignal }) => adapter.job(jobId, AbortSignal.any([signal, querySignal])),
        enabled: !!jobId,
        refetchOnWindowFocus: !standaloneSourceEditor,
        refetchOnReconnect: !standaloneSourceEditor,
        refetchInterval: (query) =>
            query.state.data?.state === "FINISHED" || (standaloneSourceEditor && query.state.status === "error")
                ? false
                : 1000,
    });
    // The standalone detail renders job status in a single result window; a read failure pauses polling until the
    // user retries the corresponding job, after which it waits for the receipt again.
    useEffect(() => {
        const dialog = validationDialog.current;
        if (!dialog || !validation || !candidateIsCurrent || signal.aborted) return;
        const waiting = publicationWaiter.current;
        const publication = waiting?.generation === validation.generation ? waiting : null;
        const sameJob = finishedJob?.id === validation.jobId ? finishedJob : null;
        if (publication && finishedJob && !sameJob) {
            publication.reject(new Error("VALIDATION_JOB_MISMATCH"));
            return;
        }
        if (jobError && !jobFetching) {
            if (publication) {
                publication.reject(jobError);
                return;
            }
            dialog.complete("failure", requestErrorMessage(jobError), {
                message: t("queued"),
                onRetry: () => void reloadJob(),
            });
        } else if (sameJob) {
            dialog.update(<ValidationState job={sameJob} receipt={null} awaitingReceipt />);
        }
    }, [validation, candidateIsCurrent, signal, finishedJob, jobError, jobFetching, reloadJob, t]);
    // The success dialog relies on a verified receipt; on a failed or cancelled terminal state, publish the result
    // only once while keeping job diagnostics available for the user to inspect.
    useEffect(() => {
        if (
            !validation ||
            !candidateIsCurrent ||
            signal.aborted ||
            reportedValidation.current === validation.generation ||
            finishedJob?.id !== validation.jobId ||
            finishedJob.state !== "FINISHED"
        )
            return;
        if (finishedJob.outcome !== "PASSED") {
            reportedValidation.current = validation.generation;
            const message = t(finishedJob.outcome === "CANCELLED" ? "validationCancelled" : "validationFailed");
            if (standaloneSourceEditor) {
                validationDialog.current?.complete(
                    "failure",
                    <>
                        <p>{message}</p>
                        <ValidationState job={finishedJob} receipt={null} />
                    </>,
                );
            } else showFailure(finishedJob.errorCode ?? message);
            const waiting = publicationWaiter.current;
            if (waiting?.generation === validation.generation) waiting.reject(new Error(message));
            return;
        }
        // Reissue a failed receipt read only on an explicit user retry; switching Chinese/English or refreshing the
        // same terminal state does not repeatedly pop the failure dialog.
        const failed = reportedReceiptError.current;
        if (failed?.generation === validation.generation && failed.attempt === receiptRetry) return;
        const controller = new AbortController(),
            receiptSignal = AbortSignal.any([signal, controller.signal]);
        const generation = validation.generation;
        let active = true;
        receiptRequest.current = controller;
        void adapter
            .receipt(validation.jobId, receiptSignal)
            .then((r) => {
                if (!active || receiptSignal.aborted || validationGeneration.current !== generation) return;
                if (!receiptMatchesCandidate(r, validation)) throw new Error("VALIDATION_RECEIPT_MISMATCH");
                setReceipt(r);
                reportedValidation.current = generation;
                setReceiptError(null);
                const waiting = publicationWaiter.current;
                if (waiting?.generation === generation) waiting.resolve(r);
                else if (standaloneSourceEditor) {
                    validationDialog.current?.complete("success", t("success"));
                } else showSuccess(t("success"));
            })
            .catch((reason: unknown) => {
                if (!active || receiptSignal.aborted || validationGeneration.current !== generation) return;
                const waiting = publicationWaiter.current;
                if (waiting?.generation === generation) {
                    waiting.reject(reason);
                    return;
                }
                reportedReceiptError.current = { generation, attempt: receiptRetry };
                const message = requestErrorMessage(reason);
                if (standaloneSourceEditor) {
                    validationDialog.current?.complete(
                        "failure",
                        <>
                            <p>{t("validationReceiptFailed")}</p>
                            <p>{message}</p>
                            <ValidationState job={finishedJob} receipt={null} />
                        </>,
                        {
                            message: <ValidationState job={finishedJob} receipt={null} awaitingReceipt />,
                            onRetry: () => setReceiptRetry((attempt) => attempt + 1),
                        },
                    );
                } else {
                    setReceiptError(reason instanceof Error ? reason : new Error(message));
                    showFailure(message);
                }
            });
        return () => {
            active = false;
            controller.abort();
            if (receiptRequest.current === controller) receiptRequest.current = null;
        };
    }, [
        finishedJob,
        validation,
        candidateIsCurrent,
        signal,
        adapter,
        t,
        showFailure,
        showSuccess,
        receiptRetry,
        standaloneSourceEditor,
    ]);
    const run = (action: () => Promise<void>, feedback?: PendingOperation) => {
        setBusy(true);
        setError(null);
        const dismiss = () => feedback?.dismiss();
        signal.addEventListener("abort", dismiss, { once: true });
        void action()
            .catch(async (e) => {
                if (signal.aborted) return;
                let message = requestErrorMessage(e);
                if (!feedback) showFailure(message);
                if (e instanceof ApiError && e.status === 409 && e.code === "STALE_REVISION") {
                    try {
                        const remote = await adapter.draft(resource.id, signal);
                        if (!signal.aborted) setConflict(remote);
                    } catch (readError) {
                        if (feedback) message += `\n${requestErrorMessage(readError)}`;
                        else if (!signal.aborted) setError(readError as Error);
                    }
                }
                if (!signal.aborted) feedback?.complete("failure", message);
            })
            .finally(() => {
                signal.removeEventListener("abort", dismiss);
                if (!signal.aborted) setBusy(false);
            });
    };
    const guard = (requireSaved = false) => {
        if (jsonDirty) throw new Error(t("pendingJson"));
        if (issues.length) throw new Error(t("invalid"));
        if (requireSaved && dirty) throw new Error(t("dirty"));
    };
    const discardBuffer = () => {
        setBuffer(serialized);
        setJsonBaseline(serialized);
    };
    const restore = (remote: Draft) => {
        invalidateValidation();
        form.reset({ content: formJson(remote.content) });
        setFormLifetime((previous) => previous + 1);
        setSaved(remote);
        setBuffer(pretty(remote.content));
        setJsonBaseline(pretty(remote.content));
        setConflict(null);
    };
    const kindLabel =
        usesLocalizedHeading(resource.kind) || language === "zh" ? t(`kinds.${resource.kind}`) : resource.kind;
    const tabsId = useId();
    const renameId = useId();
    const staticDataset =
        content.kind === "DATASET" &&
        content.document.schemaVersion === "2.0" &&
        content.document.source.kind === "STATIC"
            ? (content.document as Extract<DatasetV2, { source: { kind: "STATIC" } }>)
            : undefined;
    const importDataset = standaloneDatasetSource ? staticDataset : undefined;
    const v2Dataset = content.kind === "DATASET" && content.document.schemaVersion === "2.0";
    // When the remote draft's source changes, return to a valid data tab; the source button is determined only by
    // the current tab, avoiding the mode left behind when leaving the source view.
    const selectedDatasetTab = datasetTab === "import" && !importDataset ? "form" : datasetTab;
    const showJsonDraftActions = standaloneSourceEditor && selectedDatasetTab === "json";
    const showDatasetRowActions = standaloneDatasetSource && v2Dataset && selectedDatasetTab === "form";
    const allowDatasetExport = canExportWorkspaceTable(workspace);
    const activateMode = (next: "form" | "json") => {
        if (next === "json" && !jsonDirty) discardBuffer();
        setMode(next);
    };
    // Leaving the data tab preserves the edit mode; after returning to JSON, keep using the not-yet-applied buffer
    // and the editor lifetime associated with the mode.
    function activateDatasetTab(next: typeof datasetTab) {
        if (next === "form" || next === "json") activateMode(next);
        setDatasetTab(next);
    }
    const importFields = importDataset && (
        <fieldset className="vq-editor-fields vq-dataset-import-fields" disabled={busy}>
            <ImportRows
                dataset={importDataset}
                readOnly={!writable}
                allowTableExport={allowDatasetExport}
                standalone
                apply={(rows, fields) => {
                    if (!writable || busy) return;
                    // Write imported fields and data rows to the draft together, then rebuild row controls, avoiding
                    // old rows' edit state carrying over to newly imported data.
                    invalidateValidation();
                    form.setValue(
                        "content.document",
                        formJson({ ...importDataset, fields, source: { kind: "STATIC", rows } }),
                        { shouldDirty: true },
                    );
                    setDatasetImportGeneration((previous) => previous + 1);
                    showSuccess(tx("Import applied to the draft. Save the draft to keep the changes."), () =>
                        importSaveButton.current?.focus(),
                    );
                }}
            />
        </fieldset>
    );
    const jsonActionsDisabled = !writable || busy;
    const discardJson = () => {
        discardBuffer();
        if (showJsonDraftActions) showSuccess(t("jsonDiscarded"));
    };
    // Valid source replaces the entire graphical draft at once, rebuilds field controls, and clears old validation
    // receipts; on failure, keep the original draft and the current source content.
    const applyJson = () => {
        try {
            const next: unknown = JSON.parse(buffer);
            const problems = validateSchema("ResourceDocumentV1", next);
            if (problems.length) throw new Error(problems.map((p) => `${p.path}: ${p.message}`).join("\n"));
            if ((next as ResourceDocumentV1).kind !== resource.kind) throw new Error("RESOURCE_KIND_IMMUTABLE");
            invalidateValidation();
            form.reset({ content: formJson(next as ResourceDocumentV1) });
            setFormLifetime((previous) => previous + 1);
            setJsonBaseline(buffer);
            if (showJsonDraftActions) showSuccess(t("jsonApplied"));
        } catch (e) {
            showFailure(requestErrorMessage(e));
        }
    };
    // The icon button's accessible name and hover hint share existing translations; when the source is read-only or
    // a write task is active, it still uses the native button's disabled semantics.
    const sourceAction = (label: string, icon: string, onClick: (event: MouseEvent<HTMLButtonElement>) => void) => (
        <Tooltip content={label}>
            <Button tone="ghost" size="compact" disabled={jsonActionsDisabled} aria-label={label} onClick={onClick}>
                <svg aria-hidden="true" width="16" height="16">
                    <use href={`${adminIcons}#${icon}`} />
                </svg>
            </Button>
        </Tooltip>
    );
    const jsonFields =
        mode === "json" ? (
            <fieldset className="vq-editor-fields" disabled={jsonActionsDisabled}>
                <Monaco
                    value={buffer}
                    onChange={setBuffer}
                    readOnly={!writable}
                    label="JSON source"
                    automaticTabNavigation={standaloneSourceEditor}
                    footer={
                        standaloneSourceEditor && (
                            <div className="vq-dataset-json-tools">
                                {sourceAction(t("discard"), "undo", discardJson)}
                                {sourceAction(t("apply"), "log-in", applyJson)}
                                {sourceAction(t("validate"), "code-check", compileDraft)}
                            </div>
                        )
                    }
                />
                {!standaloneSourceEditor && (
                    <div className="vq-actions">
                        <Button disabled={jsonActionsDisabled} onClick={applyJson}>
                            {t("apply")}
                        </Button>
                        <Button tone="secondary" disabled={jsonActionsDisabled} onClick={discardJson}>
                            {t("discard")}
                        </Button>
                    </div>
                )}
            </fieldset>
        ) : null;
    const draftFeedback = (
        <>
            {!writable && <p>{t("readonly")}</p>}
            {error && <ErrorState error={error} />}
            {references.map(
                (query, index) =>
                    query.error && (
                        <ErrorState key={referenceIds[index]} error={query.error} retry={() => void query.refetch()} />
                    ),
            )}
            {jsonDirty && <p role="alert">{t("pendingJson")}</p>}
            {issues.length > 0 && (
                <ul role="alert">
                    {diagnosticRows(issues).map(({ issue, key }) => (
                        <li key={key}>
                            {issue.path || "/"} · {issue.code}: {issue.message}
                        </li>
                    ))}
                </ul>
            )}
            {conflict && (
                <Section title={t("conflict")}>
                    <MonacoDiff original={pretty(conflict.content)} modified={serialized} />
                    <ConfirmDialog title={t("reload")} trigger={t("reload")} onConfirm={() => restore(conflict)}>
                        <p>{tx("远端内容将替换本地草稿 / Replace local content with the remote draft.")}</p>
                    </ConfirmDialog>
                    <Button
                        onClick={() => {
                            invalidateValidation();
                            setSaved(conflict);
                            setConflict(null);
                        }}
                    >
                        {t("keep")}
                    </Button>
                </Section>
            )}
        </>
    );
    // Closing the waiting window only ends page observation; the server still manages compilation and write execution
    // and cancellation, and receipt matching for the current candidate also continues.
    const startFeedback = (message: string, trigger: HTMLButtonElement) =>
        showPending(message, { trigger, onClose() {} });
    // The graphical editor and source entry share one compilation flow: first validate the draft state, then track
    // the receipt matching the current document digest and revision.
    function compileDraft(event: MouseEvent<HTMLButtonElement>) {
        const feedback = standaloneSourceEditor
            ? startFeedback(t("preparingValidation"), event.currentTarget)
            : undefined;
        run(async () => {
            guard(true);
            await queueDraftValidation(invalidateValidation(), feedback, signal);
        }, feedback);
    }
    // Both entries use the server preview to lock the document and compilation inputs, then bind the queue response
    // to a local compilation generation for unified polling and verification.
    async function queueDraftValidation(
        generation: number,
        feedback: PendingOperation | undefined,
        request: AbortSignal,
    ) {
        validationDialog.current = feedback ?? null;
        const preview = await adapter.preview(resource.id, request);
        request.throwIfAborted();
        if (preview.revision !== saved.revision || preview.documentHash !== saved.documentHash)
            throw new ApiError("STALE_REVISION", "Draft changed before validation", 409, "");
        const queued = await adapter.validate(
            resource.id,
            { revision: saved.revision, sourceHash: preview.sourceHash },
            request,
        );
        request.throwIfAborted();
        if (validationGeneration.current !== generation) return;
        feedback?.update(t("queued"));
        setValidation({
            workspaceId: workspace.id,
            resourceId: resource.id,
            jobId: queued.id,
            revision: preview.revision,
            documentHash: preview.documentHash,
            sourceHash: preview.sourceHash,
            engineVersion: preview.engineVersion,
            generation,
            // The entry used to start compilation decides receipt display; switching tabs after closing the waiting
            // window does not change that operation's display scope.
        });
    }
    // Publishing keeps a single waiting operation; after the same poll verifies the receipt, re-read the preview,
    // and if another session changed the draft or engine, do not send the publish request.
    async function waitForPublicationReceipt(feedback: PendingOperation, request: AbortSignal) {
        request.throwIfAborted();
        const generation = invalidateValidation();
        const completion = new Promise<Receipt>((resolve, reject) => {
            publicationWaiter.current = {
                resolve,
                reject,
                generation,
                revision: saved.revision,
                documentHash: saved.documentHash,
            };
        });
        const abort = () => {
            const waiting = publicationWaiter.current;
            if (waiting?.generation === generation) waiting.reject(request.reason);
        };
        request.addEventListener("abort", abort, { once: true });
        try {
            const [, validated] = await Promise.all([queueDraftValidation(generation, feedback, request), completion]);
            request.throwIfAborted();
            feedback.update(t("publishing"));
            const latest = await adapter.preview(resource.id, request);
            request.throwIfAborted();
            if (
                validationGeneration.current !== generation ||
                latest.revision !== saved.revision ||
                latest.documentHash !== saved.documentHash ||
                latest.sourceHash !== validated.sourceHash ||
                latest.engineVersion !== validated.engineVersion
            ) {
                throw new ApiError("STALE_REVISION", "Draft changed before publication", 409, "");
            }
            return validated;
        } finally {
            request.removeEventListener("abort", abort);
            if (publicationWaiter.current?.generation === generation) publicationWaiter.current = null;
            if (validationDialog.current === feedback) validationDialog.current = null;
        }
    }
    // A single click keeps the write lock between compilation and publishing; closing the waiting dialog can
    // prevent further submissions, while an already-issued publish is still handled by the server.
    function publishDraft(event: MouseEvent<HTMLButtonElement>) {
        if (!canPublish || busy || publicationRequest.current) return;
        const controller = new AbortController();
        publicationRequest.current = controller;
        const needsValidation = showJsonDraftActions && !currentReceipt;
        const feedback = standaloneSourceEditor
            ? showPending(t(needsValidation ? "preparingValidation" : "publishing"), {
                  trigger: event.currentTarget,
                  onClose: () => controller.abort(),
              })
            : undefined;
        const request = inheritAgentFormSignal(AbortSignal.any([signal, controller.signal]), signal);
        run(async () => {
            try {
                guard(true);
                const proof =
                    needsValidation && feedback ? await waitForPublicationReceipt(feedback, request) : currentReceipt;
                request.throwIfAborted();
                if (!proof) throw new Error("VALIDATION_NOT_COMPLETED");
                if (needsValidation) {
                    const state = publicationState.current;
                    if (!state.canPublish) throw new Error(t("readonly"));
                    if (
                        !state.clean ||
                        state.draft.revision !== saved.revision ||
                        state.draft.documentHash !== saved.documentHash
                    ) {
                        throw new ApiError("STALE_REVISION", "Draft changed before publication", 409, "");
                    }
                }
                const version = await adapter.publish(
                    resource.id,
                    { revision: saved.revision, validationReceiptId: proof.id },
                    signal,
                );
                signal.throwIfAborted();
                onResource({ ...resource, status: "PUBLISHED", latestVersionId: version.id });
                if (feedback) feedback.complete("success", t("published"));
                else showSuccess(t("published"));
                void refresh();
            } finally {
                publicationRequest.current = null;
            }
        }, feedback);
    }
    const draftButtons = (
        <>
            <Button
                size="compact"
                tone={showJsonDraftActions ? "secondary" : undefined}
                ref={selectedDatasetTab === "import" ? importSaveButton : undefined}
                disabled={!writable || busy}
                onClick={(event) => {
                    const feedback = standaloneSourceEditor
                        ? startFeedback(t("saving"), event.currentTarget)
                        : undefined;
                    run(async () => {
                        guard();
                        invalidateValidation();
                        const draft = await adapter.save(resource.id, { revision: saved.revision, content }, signal);
                        signal.throwIfAborted();
                        setSaved(draft);
                        if (feedback) feedback.complete("success", t("saved"));
                        else showSuccess(t("saved"));
                        // Read-back failures for the list and draft are handled by the query area; once a write
                        // receipt is confirmed, no contradictory operation result is shown to mislead the user into
                        // retrying.
                        void refresh();
                    }, feedback);
                }}
            >
                {t("save")}
            </Button>
            {!showJsonDraftActions && (
                <Button size="compact" disabled={!writable || busy} onClick={compileDraft}>
                    {t("validate")}
                </Button>
            )}
            <Button
                size="compact"
                disabled={!canPublish || busy || (!showJsonDraftActions && !currentReceipt)}
                onClick={publishDraft}
            >
                {t("publish")}
            </Button>
        </>
    );
    const draftActions = (
        <>
            {!((standaloneCatalog && selectedDatasetTab === "form") || showDatasetRowActions) && (
                <div
                    className={
                        showJsonDraftActions
                            ? "vq-actions vq-dataset-json-actions"
                            : standaloneDatasetSource
                              ? "vq-actions vq-dataset-draft-actions"
                              : "vq-actions"
                    }
                >
                    {draftButtons}
                </div>
            )}
            {!standaloneSourceEditor && (
                <>
                    {candidateIsCurrent && !finishedJob && jobPending && <p role="status">{t("queued")}</p>}
                    {candidateIsCurrent && finishedJob && (
                        <ValidationState job={finishedJob} receipt={currentReceipt} />
                    )}
                    {jobError && <ErrorState error={jobError} retry={() => void reloadJob()} />}
                    {candidateIsCurrent && receiptError && (
                        <ErrorState error={receiptError} retry={() => setReceiptRetry((attempt) => attempt + 1)} />
                    )}
                </>
            )}
        </>
    );
    const visualFields = (
        <fieldset
            className="vq-editor-fields"
            disabled={busy || (!writable && !v2Dataset && resource.kind !== "ELEMENT_CATALOG")}
        >
            <VersionSelectionScope workspaceId={workspace.id} adapter={adapter} signal={signal}>
                <ResourceForms
                    key={formLifetime}
                    kind={resource.kind}
                    versions={selectedVersions}
                    preview={(data, query) =>
                        adapter.httpPreview(resource.id, data, query ? AbortSignal.any([query, signal]) : signal)
                    }
                    lockDatasetEdits={busy || !writable}
                    lockCatalogEdits={busy || !writable}
                    catalogActions={standaloneCatalog && selectedDatasetTab === "form" ? draftButtons : undefined}
                    datasetActions={showDatasetRowActions ? draftButtons : undefined}
                    datasetDraftSource={
                        webConsole && staticDataset && !dirty && !jsonDirty
                            ? { resourceId: resource.id, revision: saved.revision }
                            : undefined
                    }
                    allowDatasetExport={allowDatasetExport}
                    datasetImportGeneration={standaloneDatasetSource ? datasetImportGeneration : undefined}
                    authenticationSettings={
                        hasRouter &&
                        resource.kind === "ENVIRONMENT" &&
                        writable &&
                        adapter instanceof CloudResourceAdapter ? (
                            <Link to={`/workspaces?tab=auth-credentials&workspaceId=${workspace.id}`}>
                                {tx("Manage authentication and credentials")}
                            </Link>
                        ) : undefined
                    }
                />
            </VersionSelectionScope>
        </fieldset>
    );
    // The standalone resource detail shares the tab layout, keeping fields mounted to preserve unsaved content; only
    // the current content tab shows draft feedback and action buttons.
    function renderDraft(editor: ReactNode, active = true) {
        return (
            <FormProvider {...form}>
                {active && draftFeedback}
                {editor}
                {active && draftActions}
            </FormProvider>
        );
    }
    const settings = (
        <Section title={tx("资源设置 / Resource settings")}>
            <div className="vq-field">
                <div className="vq-resource-settings-row">
                    <input
                        id={renameId}
                        aria-label={t("columnName")}
                        aria-describedby={`${renameId}-hint`}
                        value={rename}
                        disabled={!writable}
                        onChange={(e) => setRename(e.target.value)}
                    />
                    <Button
                        size={webConsole ? "compact" : undefined}
                        disabled={!writable || busy || !rename.trim()}
                        onClick={(event) => {
                            const feedback =
                                standalone && !dataset
                                    ? showPending(tx("Updating resource…"), {
                                          trigger: event.currentTarget,
                                          dismissible: false,
                                          onClose() {},
                                      })
                                    : undefined;
                            run(async () => {
                                const next = await adapter.update(resource.id, { name: rename }, signal);
                                signal.throwIfAborted();
                                onResource(next);
                                if (feedback) feedback.complete("success", t("renamed"));
                                else showSuccess(t("renamed"));
                                void refresh();
                            }, feedback);
                        }}
                    >
                        {tx("更新名称 / Rename")}
                    </Button>
                    {!adapter.readOnly && editableRole(workspace, resource.kind) && (
                        <Button
                            ref={archiveButton}
                            tone="secondary"
                            size={webConsole ? "compact" : undefined}
                            disabled={busy}
                            onClick={() => setArchivePrompt(true)}
                        >
                            {resource.status === "ARCHIVED" ? t("restore") : t("archive")}
                        </Button>
                    )}
                </div>
                <p className="vq-field-hint" id={`${renameId}-hint`}>
                    {t("renameHint")}
                </p>
            </div>
            <FormDialog
                open={archivePrompt}
                onOpenChange={setArchivePrompt}
                title={resource.status === "ARCHIVED" ? t("restore") : t("archive")}
                description={tx(
                    resource.status === "ARCHIVED" ? "Restore resource confirmation" : "Archive resource confirmation",
                    { name: resource.name },
                )}
                onAfterClose={() => {
                    if (!archiveConfirmed.current) return;
                    archiveConfirmed.current = false;
                    if (busy || signal.aborted || adapter.readOnly || !editableRole(workspace, resource.kind)) return;
                    const trigger = archiveButton.current;
                    const feedback =
                        standalone && !dataset && trigger
                            ? showPending(tx("Updating resource…"), {
                                  trigger,
                                  dismissible: false,
                                  onClose() {},
                              })
                            : undefined;
                    run(async () => {
                        const next = await adapter.update(
                            resource.id,
                            {
                                name: resource.name,
                                archived: resource.status !== "ARCHIVED",
                            },
                            signal,
                        );
                        signal.throwIfAborted();
                        onResource(next);
                        if (feedback)
                            feedback.complete("success", t(next.status === "ARCHIVED" ? "archived" : "restored"));
                        else showSuccess(t(next.status === "ARCHIVED" ? "archived" : "restored"));
                        void refresh();
                    }, feedback);
                }}
            >
                <div className="vq-workspace-form-actions">
                    <Button tone="secondary" onClick={() => setArchivePrompt(false)}>
                        {tx("Cancel")}
                    </Button>
                    <Button
                        onClick={() => {
                            archiveConfirmed.current = true;
                            setArchivePrompt(false);
                        }}
                    >
                        {resource.status === "ARCHIVED" ? t("restore") : t("archive")}
                    </Button>
                </div>
            </FormDialog>
        </Section>
    );
    const versions = (
        <VersionHistory
            key={resource.latestVersionId ?? "versions"}
            resource={resource}
            adapter={adapter}
            workspaceId={workspace.id}
            signal={signal}
            content={content}
            allowTableExport={allowDatasetExport}
        />
    );
    const impact = (
        <Impact
            resource={resource}
            adapter={adapter}
            workspaceId={workspace.id}
            signal={signal}
            allowTableExport={allowDatasetExport}
        />
    );
    return (
        <article
            className="vq-resource-editor"
            data-console={webConsole || undefined}
            data-standalone={standalone || undefined}
        >
            <div className="vq-actions vq-resource-editor-heading">
                {!standalone && (
                    <h2>
                        {resource.name} · {kindLabel}
                    </h2>
                )}
                <span>
                    {t("draftRevision", { revision: saved.revision })} · {t(`roles.${workspace.role}`)}
                </span>
            </div>
            {dataset || standalone ? (
                <>
                    <SettingsTabList
                        tabs={
                            [
                                {
                                    id: "form",
                                    label: tx(
                                        standaloneCatalog
                                            ? "Elements (Form)"
                                            : dataset
                                              ? "Data (Form)"
                                              : "Content (Form)",
                                    ),
                                    icon: "table",
                                },
                                {
                                    id: "json",
                                    label: tx(
                                        standaloneCatalog
                                            ? "Elements (JSON)"
                                            : dataset
                                              ? "Data (JSON)"
                                              : "Content (JSON)",
                                    ),
                                    icon: "code",
                                },
                                ...(importDataset
                                    ? [{ id: "import" as const, label: tx("Dataset import tab"), icon: "upload" }]
                                    : []),
                                { id: "versions", label: tx("Dataset tab versions"), icon: "reports" },
                                { id: "settings", label: tx("Settings & references"), icon: "settings" },
                            ] as const
                        }
                        selected={selectedDatasetTab}
                        prefix={tabsId}
                        activate={activateDatasetTab}
                        label={tx(
                            standaloneCatalog
                                ? "Element catalog editor"
                                : dataset
                                  ? "Dataset editor"
                                  : "Resource editor",
                        )}
                        className="vq-settings-tabs vq-dataset-tabs"
                    />
                    <div className="vq-dataset-panels">
                        <SettingsPanel tab="form" prefix={tabsId} selected={selectedDatasetTab}>
                            {renderDraft(visualFields, selectedDatasetTab === "form")}
                        </SettingsPanel>
                        <SettingsPanel tab="json" prefix={tabsId} selected={selectedDatasetTab}>
                            {renderDraft(jsonFields, selectedDatasetTab === "json")}
                        </SettingsPanel>
                        {importDataset && (
                            <SettingsPanel tab="import" prefix={tabsId} selected={selectedDatasetTab}>
                                {renderDraft(importFields, selectedDatasetTab === "import")}
                            </SettingsPanel>
                        )}
                        <SettingsPanel tab="versions" prefix={tabsId} selected={selectedDatasetTab}>
                            {versions}
                        </SettingsPanel>
                        <SettingsPanel tab="settings" prefix={tabsId} selected={selectedDatasetTab}>
                            {settings}
                            {impact}
                        </SettingsPanel>
                    </div>
                </>
            ) : (
                <>
                    {renderDraft(
                        <>
                            <div className="vq-actions">
                                <Button tone="secondary" onClick={() => activateMode("form")}>
                                    {t("form")}
                                </Button>
                                <Button tone="secondary" onClick={() => activateMode("json")}>
                                    {t("json")}
                                </Button>
                            </div>
                            {mode === "form" ? visualFields : jsonFields}
                        </>,
                    )}
                    {settings}
                    {versions}
                    {impact}
                </>
            )}
        </article>
    );
}
