import { PageLoading } from "../../components/PageLoading";
import { Spinner } from "../../components/Spinner";
import { ErrorState, requestErrorMessage } from "../../components/ErrorState";
import { parseInputJson } from "../../components/inline-form-validation";
import { canExportWorkspaceTable, canPreviewStepFiles, hasWorkspacePermission } from "../workspaces/workspace-access";
import { VersionSelectionScope } from "./version-selection";
import { useQueries } from "@tanstack/react-query";
import { TemporaryTableScope } from "../temporary-tables/temporary-table";
import { tx, useAppLocale } from "../../i18n/locale";
import { useId, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { FormProvider, get, useForm, useWatch, type FieldPath } from "react-hook-form";
import { useTranslation } from "react-i18next";
import {
    writableDatasetField,
    validateSchema,
    type DatasetV2,
    type ResourceDocumentV1,
    type ResourceKind,
} from "@veriq/contracts";
import { DialogActions, Section } from "@veriq/ui";
import { ConfirmDialog } from "../../i18n/locale-ui";
import type { Workspace } from "../workspaces/adapters";
import { ApiError, inheritAgentFormSignal } from "../../transport/api";
import { Button, Tooltip } from "../../components";
import adminIcons from "../../styles/admin-icons.svg?no-inline";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { useTabAlignedWidth } from "./useTabAlignedWidth";
import { useOperationFeedback, type PendingOperation } from "../../components/operation-feedback";
import {
    CloudResourceAdapter,
    resourceDraftQueryKey,
    type ResourceAdapter,
    type Resource,
    type Draft,
    type Receipt,
    type Version,
} from "./adapters";
import { publicationCandidate, publishCandidate, type Preview } from "./candidate";
import { formJson } from "./datasets/dataset-import";
import { ImportRows } from "./datasets/DatasetImportRows";
import { BoundedFields } from "./BindingFields";
import { ResourceForms } from "./ResourceForms";
import { additionalResourceKinds } from "./resource-routes";
import { SourceEditor, SourceDiff } from "../../components/SourceEditor";
import { FormDialog } from "../../components/FormDialog";
import { useEditorTranslationOptions } from "./i18n";
import { sameDocument } from "./same-document";
import type { EditorValues, VersionOption } from "./fields";
import "./resources.css";
import "./resource-console.css";
import {
    type ValidationCandidate,
    type PublicationWaiter,
    receiptMatchesCandidate,
    ValidationDiagnostics,
    ValidationState,
} from "./publication";
import { VersionHistory } from "./VersionHistory";
import { Impact, SuitePlanImpact } from "./GeneratedSources";
import {
    clean,
    pretty,
    editableRole,
    ResourceLifetime,
    resourceNamePattern,
    usesLocalizedHeading,
    diagnosticRows,
    invalidInlineJson,
} from "./editor-support";

function checkDatasetWrites(content: ResourceDocumentV1) {
    if (content.kind === "DATASET" && content.document.schemaVersion === "2.0") {
        const invalid = Object.keys(content.document.fields).find((key) => !writableDatasetField(key));
        if (invalid !== undefined) throw new Error(tx("Dataset field name format") + " · " + invalid);
    }
}

// Keep validation authoritative, but report the invalid signed input instead of all failed oneOf alternatives.
function invalidSignatureInput(content: ResourceDocumentV1 | undefined) {
    if (content?.kind !== "DATASET" || content.document?.schemaVersion !== "2.0") return false;
    const source = content.document.source;
    return (
        source?.kind === "HTTP" &&
        source.auth?.kind === "SIGNED" &&
        validateSchema("DatasetSignatureInput", source.auth.input).length > 0
    );
}

const schemas: Record<ResourceKind, string> = {
    CASE: "CaseDslV1",
    ELEMENT_CATALOG: "ElementCatalogV1",
    ASSERTION: "AssertionTemplateV1",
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
    inResourceDrawer?: boolean;
};

export function DraftLoader(props: DraftLoaderProps) {
    return (
        <ResourceLifetime
            parent={props.signal}
            fallback={props.standalone ? <PageLoading /> : <Spinner label={tx("正在加载草稿 / Loading draft…")} />}
        >
            {(signal) => <DraftQuery {...props} signal={signal} />}
        </ResourceLifetime>
    );
}

function DraftQuery(props: DraftLoaderProps) {
    useAppLocale();
    const draft = useQuery({
        queryKey: resourceDraftQueryKey(props.workspace.id, props.resource.id),
        queryFn: ({ signal: querySignal }) =>
            props.adapter.draft(props.resource.id, AbortSignal.any([props.signal, querySignal])),
    });
    const denied = draft.error instanceof ApiError && [401, 403, 404].includes(draft.error.status);
    const feedback = draft.error && <ErrorState error={draft.error} retry={() => void draft.refetch()} />;
    if (!draft.data || denied)
        return (
            feedback ?? (props.standalone ? <PageLoading /> : <Spinner label={tx("正在加载草稿 / Loading draft…")} />)
        );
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
    inResourceDrawer?: boolean;
};

/**
 * The single-resource editor unifies graphical forms, JSON, revision restore, and version history; only the same
 * saved draft and a matching receipt can participate in publishing.
 * AI and the desktop host still obtain drafts, immutable versions, and read-only generated source through
 * ResourceAdapter, and admin-console styling can be enabled separately.
 */
export function ResourceEditorView(props: ResourceEditorViewProps) {
    return (
        <ResourceLifetime
            parent={props.signal}
            fallback={props.standalone ? <PageLoading /> : <Spinner label={tx("正在加载草稿 / Loading draft…")} />}
        >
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
    inResourceDrawer = false,
}: ResourceEditorViewProps & { signal: AbortSignal }) {
    const hasRouter = useInRouterContext();
    const { language } = useAppLocale();
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    const { showSuccess, showFailure, showPending } = useOperationFeedback();
    const dataset = resource.kind === "DATASET";
    const standaloneDatasetSource = dataset && standalone;
    const standaloneCatalog = standalone && resource.kind === "ELEMENT_CATALOG";
    const standaloneFixture = standalone && webConsole && resource.kind === "FIXTURE";
    const tableDetail = standaloneCatalog || standaloneDatasetSource || standaloneFixture;
    const standaloneSuite = webConsole && standalone && resource.kind === "SUITE";
    const stepEditor = webConsole && standalone && (resource.kind === "CASE" || resource.kind === "FLOW");
    const compileOnPublish =
        tableDetail || (webConsole && standalone && (resource.kind === "CASE" || resource.kind === "SUITE"));
    const standaloneSourceEditor = standalone;
    const dialogFeedback = standalone || inResourceDrawer;
    const inlineDraftValidation =
        webConsole && standalone && additionalResourceKinds.some((kind) => kind === resource.kind);
    const [defaultValues] = useState(() => ({ content: formJson(initial.content) }));
    const form = useForm<EditorValues>({
        defaultValues,
        shouldUnregister: false,
    });
    const dirtyFields = inlineDraftValidation ? form.formState.dirtyFields : undefined;
    const watched = useWatch({ control: form.control, name: "content" });
    const content = useMemo(() => clean(watched) as ResourceDocumentV1, [watched]);
    const serialized = useMemo(() => pretty(content), [content]);
    const [initialText] = useState(serialized);

    const [saved, setSaved] = useState(initial),
        [mode, setMode] = useState<"form" | "json">("form"),
        [datasetTab, setDatasetTab] = useState<"form" | "json" | "import" | "versions" | "settings">("form"),
        [settingsTab, setSettingsTab] = useState<"resource" | "references">("resource"),
        [formLifetime, setFormLifetime] = useState(0),
        [datasetImportGeneration, setDatasetImportGeneration] = useState(0),
        [buffer, setBuffer] = useState(initialText),
        [jsonBaseline, setJsonBaseline] = useState(initialText),
        [error, setError] = useState<Error | null>(null),
        [busy, setBusy] = useState(false),
        [bindingPending, setBindingPending] = useState(false),
        [conflict, setConflict] = useState<Draft | null>(null),
        [validation, setValidation] = useState<ValidationCandidate | null>(null),
        [receipt, setReceipt] = useState<Receipt | null>(null),
        [receiptError, setReceiptError] = useState<Error | null>(null),
        [receiptRetry, setReceiptRetry] = useState(0),
        [rename, setRename] = useState(resource.name),
        [archivePrompt, setArchivePrompt] = useState(false);
    const renameInput = useRef<HTMLInputElement>(null);
    const archiveButton = useRef<HTMLButtonElement>(null);
    const archiveConfirmed = useRef(false);
    const validationGeneration = useRef(0),
        receiptRequest = useRef<AbortController | null>(null);
    const validationDialog = useRef<PendingOperation | null>(null);
    const publicationRequest = useRef<AbortController | null>(null);
    const publicationWaiter = useRef<PublicationWaiter | null>(null);
    const saveButton = useRef<HTMLButtonElement>(null);
    const reloadDraftButton = useRef<HTMLButtonElement>(null);
    const resolvingConflict = useRef(false);
    useLayoutEffect(() => {
        if (conflict || !resolvingConflict.current) return;
        resolvingConflict.current = false;
        if (document.activeElement === document.body) saveButton.current?.focus();
    }, [conflict]);
    const formFields = useRef<HTMLFieldSetElement>(null);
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
    // MySQL and the API may reorder object keys on a successful write. Compare
    // JSON values with the editor contract, preserving array order and scalar types.
    const dirty = useMemo(() => !sameDocument(content, saved.content), [content, saved.content]);
    const jsonDirty = buffer !== jsonBaseline,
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
            waiting.reject(new ApiError("STALE_REVISION", "STALE_REVISION", 409, ""));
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
    const issues = useMemo(() => {
        return validateSchema(schemas[resource.kind], content.document, inlineDraftValidation);
    }, [resource.kind, content, inlineDraftValidation]);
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
        refetchOnWindowFocus: !dialogFeedback,
        refetchOnReconnect: !dialogFeedback,
        refetchInterval: (query) =>
            query.state.data?.state === "FINISHED" || (dialogFeedback && query.state.status === "error") ? false : 1000,
    });
    // The detail page and drawer share one result dialog. A failed job read pauses polling until the user retries.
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
                message: t("validationStates.QUEUED"),
                onRetry: () => void reloadJob(),
            });
        } else if (sameJob) {
            if (sameJob.state !== "FINISHED") {
                dialog.update(
                    [
                        t(`validationStates.${sameJob.state}`),
                        sameJob.waitReason && t(`validationWaitReasons.${sameJob.waitReason}`),
                    ]
                        .filter(Boolean)
                        .join(" · "),
                );
            } else if (sameJob.outcome === "PASSED") {
                dialog.update(t("checkingValidationReceipt"));
            }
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
            if (dialogFeedback) {
                const diagnostics = finishedJob.diagnostics;
                validationDialog.current?.complete(
                    "failure",
                    diagnostics?.length
                        ? { text: message, details: <ValidationDiagnostics diagnostics={diagnostics} /> }
                        : finishedJob.errorCode
                          ? `${message.replace(/[.。]$/u, "")} · ${finishedJob.errorCode}`
                          : message,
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
                else if (dialogFeedback) {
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
                if (dialogFeedback) {
                    const text = t("validationReceiptFailed");
                    validationDialog.current?.complete(
                        "failure",
                        reason instanceof ApiError ? { text, details: message } : text,
                        {
                            message: t("checkingValidationReceipt"),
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
        dialogFeedback,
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
                let afterDismiss: (() => void) | undefined;
                if (!feedback) showFailure(message);
                if (
                    e instanceof ApiError &&
                    e.status === 409 &&
                    ["STALE_REVISION", "REVISION_CONFLICT"].includes(e.code)
                ) {
                    try {
                        const remote = await adapter.draft(resource.id, signal);
                        if (signal.aborted) return;
                        setConflict(remote);
                        // The comparison can be above the visible drawer. Wait for the error dialog to release focus.
                        if (inResourceDrawer) afterDismiss = () => reloadDraftButton.current?.focus();
                    } catch (readError) {
                        if (feedback) message += `\n${requestErrorMessage(readError)}`;
                        else if (!signal.aborted) setError(readError as Error);
                    }
                }
                if (!signal.aborted) feedback?.complete("failure", message, undefined, afterDismiss);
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
        resolvingConflict.current = true;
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
    const settingsTabsId = useId();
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
    const alignSettingsRow = webConsole && selectedDatasetTab === "settings" && settingsTab === "resource";
    const settingsRow = useTabAlignedWidth(alignSettingsRow ? `${tabsId}-settings-tab` : undefined, !!importDataset);
    const showJsonDraftActions = standaloneSourceEditor && selectedDatasetTab === "json";
    const autoValidatePublication = compileOnPublish || showJsonDraftActions;
    const readOnlyAuthoringForm = inlineDraftValidation && selectedDatasetTab === "form" && !writable;
    const showFieldValidation = inlineDraftValidation && selectedDatasetTab === "form";
    function checkInlineJson() {
        const invalid = invalidInlineJson(formFields.current);
        if (!invalid) return true;
        if (selectedDatasetTab !== "form") activateDatasetTab("form");
        requestAnimationFrame(() => {
            if (!invalid.isConnected || invalidInlineJson(formFields.current) !== invalid) return;
            invalid.scrollIntoView({ block: "center" });
            invalid.focus({ preventScroll: true });
        });
        return false;
    }
    function checkDraftFields() {
        if (!checkInlineJson()) return false;
        if (!showFieldValidation || !issues.length) return true;
        const paths = new Set(
            issues.map(({ path }) =>
                [
                    "content",
                    "document",
                    ...path
                        .slice(1)
                        .split("/")
                        .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~")),
                ].join("."),
            ),
        );
        form.clearErrors();
        const targets = new Map<string, HTMLElement>();
        for (const target of formFields.current?.querySelectorAll<HTMLElement>("[data-resource-field]") ?? []) {
            if (target.dataset.resourceField) targets.set(target.dataset.resourceField, target);
        }
        if (content.kind === "CASE" && content.document.fixtureInput && !content.document.fixtureVersionId)
            paths.add("content.document.fixtureVersionId");
        const affected = new Set<string>();
        for (const issuePath of paths) {
            let path = issuePath;
            while (path.startsWith("content.document.")) {
                const target = targets.get(path);
                if (target && (path === issuePath || target.dataset.resourceFieldGroup)) {
                    affected.add(path);
                    break;
                }
                path = path.slice(0, path.lastIndexOf("."));
            }
        }
        const editedFields = [...affected].filter((path) => get(dirtyFields, path));
        const pathMatches = editedFields.length ? editedFields : [...affected];
        // A failed union can also report paths from another variant. Prefer affected edited values, and highlight
        // the collection itself only if its visible children cannot show the error.
        const visibleIssues = new Set(
            pathMatches.filter((path) => !pathMatches.some((other) => other.startsWith(`${path}.`))),
        );
        let first: Element | undefined;
        for (const [path, target] of targets) {
            if (!visibleIssues.has(path)) continue;
            form.setError(path as FieldPath<EditorValues>, { type: "schema" });
            first ??= target.querySelector("input:not([type=hidden]), textarea, [role=combobox]") ?? target;
        }
        if (first) first.scrollIntoView({ block: "center" });
        else showFailure(t("invalid"));
        return false;
    }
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
    const jsonActionsDisabled = !writable || busy || bindingPending;
    const discardJson = () => {
        discardBuffer();
        if (showJsonDraftActions) showSuccess(t("jsonDiscarded"));
    };
    // Valid source replaces the entire graphical draft at once, rebuilds field controls, and clears old validation
    // receipts; on failure, keep the original draft and the current source content.
    const applyJson = () => {
        try {
            const next = parseInputJson(buffer);
            if (next === undefined) {
                showFailure(tx("Schema object required"));
                return;
            }
            const problems = validateSchema("ResourceDocumentV1", next);
            if (problems.length && invalidSignatureInput(next as ResourceDocumentV1)) {
                throw new Error(tx("Signature invalid"));
            }
            if (problems.length) throw new Error(problems.map((p) => `${p.path}: ${p.message}`).join("\n"));
            if ((next as ResourceDocumentV1).kind !== resource.kind) throw new Error("RESOURCE_KIND_IMMUTABLE");
            checkDatasetWrites(next as ResourceDocumentV1);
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
            <Button
                tone="ghost"
                disabled={jsonActionsDisabled}
                aria-label={label}
                data-vq-icon-only=""
                onClick={onClick}
            >
                <svg aria-hidden="true" width="16" height="16">
                    <use href={`${adminIcons}#${icon}`} />
                </svg>
            </Button>
        </Tooltip>
    );
    const jsonFields =
        mode === "json" ? (
            <fieldset className="vq-editor-fields" disabled={jsonActionsDisabled}>
                <SourceEditor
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
                                {!compileOnPublish && sourceAction(t("validate"), "code-check", compileDraft)}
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
            {!showFieldValidation &&
                issues.length > 0 &&
                (invalidSignatureInput(content) ? (
                    <p role="alert">{tx("Signature invalid")}</p>
                ) : (
                    <ul role="alert">
                        {diagnosticRows(issues).map(({ issue, key }) => (
                            <li key={key}>
                                {issue.path || "/"} · {issue.code}: {issue.message}
                            </li>
                        ))}
                    </ul>
                ))}
            {conflict && (
                <Section title={t("conflict")}>
                    <SourceDiff original={pretty(conflict.content)} modified={serialized} />
                    <ConfirmDialog
                        title={t("reload")}
                        trigger={
                            <Button ref={reloadDraftButton} tone="secondary">
                                {t("reload")}
                            </Button>
                        }
                        confirmAfterClose
                        onConfirm={() => restore(conflict)}
                    >
                        <p>{tx("远端内容将替换本地草稿 / Replace local content with the remote draft.")}</p>
                    </ConfirmDialog>
                    <Button
                        onClick={() => {
                            resolvingConflict.current = true;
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
        if (!checkDraftFields()) return;
        const feedback = dialogFeedback ? startFeedback(t("preparingValidation"), event.currentTarget) : undefined;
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
        prepared?: Preview,
    ) {
        validationDialog.current = feedback ?? null;
        const preview = prepared ?? (await adapter.preview(resource.id, request));
        request.throwIfAborted();
        if (preview.revision !== saved.revision || preview.documentHash !== saved.documentHash)
            throw new ApiError("STALE_REVISION", "STALE_REVISION", 409, "");
        const queued = await adapter.validate(
            resource.id,
            { revision: saved.revision, sourceHash: preview.sourceHash },
            request,
        );
        request.throwIfAborted();
        if (validationGeneration.current !== generation) return;
        feedback?.update(t("validationStates.QUEUED"));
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
    async function waitForPublicationReceipt(
        feedback: PendingOperation,
        request: AbortSignal,
        preview: Preview,
        generation: number,
    ) {
        request.throwIfAborted();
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
            const [, validated] = await Promise.all([
                queueDraftValidation(generation, feedback, request, preview),
                completion,
            ]);
            request.throwIfAborted();
            feedback.update(t("publishing"));
            const latest = await adapter.preview(resource.id, request);
            request.throwIfAborted();
            if (
                validationGeneration.current !== generation ||
                latest.resourceId !== resource.id ||
                latest.candidateVersionId !== preview.candidateVersionId ||
                latest.revision !== saved.revision ||
                latest.documentHash !== saved.documentHash ||
                latest.sourceHash !== validated.sourceHash ||
                latest.engineVersion !== validated.engineVersion
            ) {
                throw new ApiError("STALE_REVISION", "STALE_REVISION", 409, "");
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
        if (!canPublish || busy || publicationRequest.current || !checkInlineJson()) return;
        const controller = new AbortController();
        publicationRequest.current = controller;
        const needsValidation = compileOnPublish || (showJsonDraftActions && !currentReceipt);
        const feedback = dialogFeedback
            ? showPending(t(needsValidation ? "preparingValidation" : "publishing"), {
                  trigger: event.currentTarget,
                  onClose: () => controller.abort(),
              })
            : undefined;
        const request = inheritAgentFormSignal(AbortSignal.any([signal, controller.signal]), signal);
        run(async () => {
            try {
                guard(true);
                let generation = validationGeneration.current;
                const check = () => {
                    const state = publicationState.current;
                    if (!state.canPublish) throw new Error(t("readonly"));
                    if (
                        !state.clean ||
                        state.draft.resourceId !== resource.id ||
                        resource.workspaceId !== workspace.id ||
                        validationGeneration.current !== generation ||
                        state.draft.revision !== saved.revision ||
                        state.draft.documentHash !== saved.documentHash
                    )
                        throw new ApiError("STALE_REVISION", "STALE_REVISION", 409, "");
                };
                const alreadyPublished = () => {
                    if (feedback) feedback.complete("success", t("alreadyPublished"));
                    else showSuccess(t("alreadyPublished"));
                    void refresh();
                };
                let version: Version;
                if (needsValidation && feedback) {
                    const { preview, exists } = await publicationCandidate(
                        adapter,
                        workspace.id,
                        saved,
                        request,
                        check,
                    );
                    request.throwIfAborted();
                    check();
                    if (exists) return alreadyPublished();
                    generation = invalidateValidation();
                    const proof = await waitForPublicationReceipt(feedback, request, preview, generation);
                    const result = await publishCandidate(adapter, workspace.id, preview, proof.id, request, check);
                    request.throwIfAborted();
                    check();
                    if (result.existing) return alreadyPublished();
                    version = result.version;
                } else {
                    request.throwIfAborted();
                    check();
                    if (!currentReceipt) throw new Error("VALIDATION_NOT_COMPLETED");
                    version = await adapter.publish(
                        resource.id,
                        { revision: saved.revision, validationReceiptId: currentReceipt.id },
                        signal,
                    );
                    signal.throwIfAborted();
                }
                onResource({ ...resource, status: "PUBLISHED", latestVersionId: version.id });
                if (feedback) feedback.complete("success", t("published"));
                else showSuccess(t("published"));
                void refresh();
            } finally {
                publicationRequest.current = null;
            }
        }, feedback);
    }
    const draftButtons = (active: boolean) => (
        <>
            <Button
                tone="secondary"
                ref={active ? saveButton : undefined}
                disabled={!writable || busy || bindingPending}
                onClick={(event) => {
                    if (!checkDraftFields()) return;
                    const feedback = dialogFeedback ? startFeedback(t("saving"), event.currentTarget) : undefined;
                    run(async () => {
                        guard();
                        checkDatasetWrites(content);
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
            {!autoValidatePublication && (
                <Button tone="secondary" disabled={!writable || busy || bindingPending} onClick={compileDraft}>
                    {t("validate")}
                </Button>
            )}
            <Button
                disabled={!canPublish || busy || bindingPending || (!autoValidatePublication && !currentReceipt)}
                onClick={publishDraft}
            >
                {t("publish")}
            </Button>
        </>
    );
    const importFields = importDataset && (
        <fieldset className="vq-editor-fields vq-dataset-import-fields" disabled={busy}>
            <ImportRows
                dataset={importDataset}
                readOnly={!writable}
                allowTableExport={allowDatasetExport}
                standalone
                draftActions={draftButtons(selectedDatasetTab === "import")}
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
                        saveButton.current?.focus(),
                    );
                }}
            />
        </fieldset>
    );
    const draftActions = (
        <>
            {selectedDatasetTab !== "import" && !readOnlyAuthoringForm && (
                <div
                    className={
                        showJsonDraftActions
                            ? "vq-actions vq-dataset-json-actions"
                            : tableDetail
                              ? "vq-actions vq-dataset-draft-actions"
                              : inlineDraftValidation
                                ? "vq-actions vq-ordered-draft-actions"
                                : "vq-actions"
                    }
                >
                    {draftButtons(true)}
                </div>
            )}
            {!dialogFeedback && (
                <>
                    {candidateIsCurrent && !finishedJob && jobPending && <Spinner label={t("queued")} />}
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
            ref={formFields}
            className="vq-editor-fields"
            disabled={
                busy ||
                (!writable &&
                    !stepEditor &&
                    !(inlineDraftValidation && resource.kind === "ASSERTION") &&
                    !v2Dataset &&
                    resource.kind !== "ELEMENT_CATALOG")
            }
        >
            <VersionSelectionScope
                canPreviewFiles={canPreviewStepFiles(workspace)}
                onBindingPendingChange={setBindingPending}
                workspaceId={workspace.id}
                adapter={adapter}
                signal={signal}
                searchable={v2Dataset || stepEditor || (inlineDraftValidation && resource.kind === "ASSERTION")}
                filters={v2Dataset ? { excludeArchived: true } : undefined}
            >
                <BoundedFields.Provider value={inlineDraftValidation}>
                    <ResourceForms
                        key={formLifetime}
                        kind={resource.kind}
                        versions={selectedVersions}
                        preview={(data, query) =>
                            adapter.httpPreview(resource.id, data, query ? AbortSignal.any([query, signal]) : signal)
                        }
                        lockDatasetEdits={busy || !writable}
                        lockCatalogEdits={busy || !writable}
                        standalone={standalone}
                        datasetDraftSource={
                            webConsole && staticDataset && !dirty && !jsonDirty
                                ? { resourceId: resource.id, revision: saved.revision }
                                : undefined
                        }
                        allowDatasetExport={allowDatasetExport}
                        datasetImportGeneration={standaloneDatasetSource ? datasetImportGeneration : undefined}
                        authoring={inlineDraftValidation ? { readOnly: !writable, busy } : undefined}
                        suiteFlow={standaloneSuite ? { adapter, readOnly: !writable, busy } : undefined}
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
                </BoundedFields.Provider>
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
    const canRename = writable && !busy && rename !== resource.name;
    const settings = (
        <>
            <form
                className="vq-field vq-resource-rename-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!canRename) return;
                    const feedback =
                        (standalone && !dataset) || inResourceDrawer
                            ? showPending(tx("Updating resource…"), {
                                  trigger: renameInput.current ?? event.currentTarget,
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
                <div className="vq-resource-settings-row" ref={settingsRow}>
                    <input
                        id={renameId}
                        ref={renameInput}
                        aria-label={t("columnName")}
                        aria-describedby={`${renameId}-hint`}
                        value={rename}
                        disabled={!writable}
                        required
                        pattern={resourceNamePattern.source}
                        onChange={(e) => setRename(e.target.value)}
                    />
                    <Button disabled={!canRename} type="submit">
                        {tx("更新名称 / Rename")}
                    </Button>
                    {!adapter.readOnly && editableRole(workspace, resource.kind) && (
                        <Button
                            ref={archiveButton}
                            tone="secondary"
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
            </form>
            <FormDialog
                confirmation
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
                        ((standalone && !dataset) || inResourceDrawer) && trigger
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
                <DialogActions>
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
                </DialogActions>
            </FormDialog>
        </>
    );
    const versions = (
        <VersionHistory
            key={resource.latestVersionId ?? "versions"}
            active={!(dataset || standalone) || selectedDatasetTab === "versions"}
            resource={resource}
            adapter={adapter}
            workspaceId={workspace.id}
            signal={signal}
            content={content}
            allowTableExport={allowDatasetExport}
        />
    );
    const impact =
        standaloneSuite && adapter.suitePlans ? (
            <SuitePlanImpact
                resourceId={resource.id}
                workspaceId={workspace.id}
                read={adapter.suitePlans}
                signal={signal}
                allowTableExport={allowDatasetExport}
                active={selectedDatasetTab === "settings" && settingsTab === "references"}
            />
        ) : (
            <Impact
                resource={resource}
                adapter={adapter}
                workspaceId={workspace.id}
                signal={signal}
                allowTableExport={allowDatasetExport}
                active={!(dataset || standalone) || (selectedDatasetTab === "settings" && settingsTab === "references")}
            />
        );
    return (
        <article
            className="vq-resource-editor"
            data-console={webConsole || undefined}
            data-standalone={standalone || undefined}
        >
            {!inlineDraftValidation && !tableDetail && (
                <div className="vq-actions vq-resource-editor-heading">
                    {!standalone && (
                        <h2>{inResourceDrawer ? t(`kinds.${resource.kind}`) : `${resource.name} · ${kindLabel}`}</h2>
                    )}
                    <span>
                        {t("draftRevision", { revision: saved.revision })} · {t(`roles.${workspace.role}`)}
                    </span>
                </div>
            )}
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
                                { id: "versions", label: tx("Dataset tab versions"), icon: "nav-history" },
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
                        variant="scroll"
                    />
                    <div className="vq-dataset-panels" data-table-detail={tableDetail || undefined}>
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
                        <SettingsPanel
                            tab="settings"
                            prefix={tabsId}
                            selected={selectedDatasetTab}
                            className="vq-resource-settings-panel"
                        >
                            <div className="vq-resource-settings-layout">
                                <SettingsTabList
                                    tabs={[
                                        { id: "resource", label: tx("资源设置 / Resource settings"), icon: "settings" },
                                        {
                                            id: "references",
                                            label: tx("引用影响 / Reference impact"),
                                            icon: "nav-workflow",
                                        },
                                    ]}
                                    selected={settingsTab}
                                    activate={setSettingsTab}
                                    prefix={settingsTabsId}
                                    label={tx("Settings & references")}
                                    variant="default"
                                />
                                <SettingsPanel tab="resource" prefix={settingsTabsId} selected={settingsTab}>
                                    {settings}
                                </SettingsPanel>
                                <SettingsPanel tab="references" prefix={settingsTabsId} selected={settingsTab}>
                                    {impact}
                                </SettingsPanel>
                            </div>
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
                    <div className="vq-resource-version-sections">
                        <Section title={tx("资源设置 / Resource settings")}>{settings}</Section>
                    </div>
                    {versions}
                    <div className="vq-resource-version-sections">
                        <Section title={tx("引用影响 / Reference impact")}>{impact}</Section>
                    </div>
                </>
            )}
        </article>
    );
}
