import {
    cleanupOutcomes,
    stepPhases,
    parseRecordingDraft,
    type DraftMigrationCommand,
    type MigrationState,
    type RecordingDraft,
    type EditableStep,
    type DraftStep,
    type PendingFill,
} from "../../../shared/recording-draft.js";
export type { RecordingDraft, DraftStep, DraftReference } from "../../../shared/recording-draft.js";
import type { CaseDslV1, ElementCatalogV1, LocatorV1, StepV1, ValidationIssue } from "@veriq/contracts";
import type { RecordingEvent } from "../../../shared/recording.js";

export interface CatalogVersion {
    versionId: string;
    document: ElementCatalogV1;
}

/**
 * Generate keys only for new resources. Never rewrite a pending request.
 */
export function recordingResourceKey(kind: "CASE" | "CATALOG" | "CAPTURE" | "SUITE", id: string) {
    return kind + "_" + id.replaceAll("-", "").toUpperCase();
}

export function newRecordingDraft(): RecordingDraft {
    return {
        id: crypto.randomUUID(),
        title: "",
        roleKey: "",
        kind: "READ",
        environmentVersionId: "",
        catalogVersionId: "",
        datasetVersionId: "",
        dataRowKeys: [],
        datasetBindings: {},
        prepare: [],
        steps: [],
        SUCCESS: [],
        FAILURE: [],
        CANCELLED: [],
        annotations: [],
        proposals: [],
    };
}

export function copyRecordingDraft(draft: RecordingDraft): RecordingDraft {
    const {
        existing: _existing,
        pendingCaseCreate: _pendingCase,
        catalogClientId: _catalogClientId,
        suiteClientId: _suiteClientId,
        catalogDraft: _catalogDraft,
        suiteDraft: _suiteDraft,
        casePublication: _casePublication,
        suitePublication: _suitePublication,
        pendingTrial: _pendingTrial,
        plan: _plan,
        run: _run,
        ...editing
    } = draft;
    return { ...editing, id: crypto.randomUUID() };
}

export function applyRecordingEvent(draft: RecordingDraft, event: RecordingEvent): RecordingDraft {
    if (event.type === "annotation") {
        if (draft.annotations.some(({ id }) => id === event.id) || draft.annotations.length >= 500) return draft;
        return { ...draft, annotations: [...draft.annotations, { id: event.id, candidates: event.candidates }] };
    }
    const id = `step_${event.id}`;
    if (draft.steps.some(({ step }) => step.id === id) || draft.steps.length >= 500) return draft;
    if (
        event.type === "navigation" &&
        (event.cause === "explicit" || (event.cause === "initial" && !draft.steps.length))
    ) {
        return { ...draft, steps: [...draft.steps, { step: { id, action: "goto", path: event.path } }] };
    }
    if (event.type === "annotation-action" && (event.action === "fill" || event.action === "click")) {
        event = { ...event, type: event.action === "fill" ? "fill-pending" : "click" };
    }
    if (event.type !== "click" && event.type !== "fill" && event.type !== "fill-pending") return draft;
    const step: EditableStep =
        event.type === "click"
            ? { id, action: "click", target: "" }
            : event.type === "fill"
              ? { id, action: "fill", target: "", value: event.value }
              : { id, action: "fill", target: "" };
    return {
        ...draft,
        steps: [
            ...draft.steps,
            {
                step,
                recording: { catalogVersionId: draft.catalogVersionId, candidates: event.candidates },
            },
        ],
    };
}

export function confirmTarget(
    draft: RecordingDraft,
    stepId: string,
    catalogVersionId: string,
    key: string,
): RecordingDraft {
    const updated = { ...draft };
    for (const phase of stepPhases) {
        updated[phase] = draft[phase].map((item) =>
            item.step.id === stepId ? { ...item, target: { catalogVersionId, key } } : item,
        );
    }
    return updated;
}

/**
 * Locator identity includes the engine, text, and match mode; new text types default to exact, and the legacy role type
 * follows the historical default behavior.
 */
export function sameLocator(left: LocatorV1, right: LocatorV1): boolean {
    if (left.by !== right.by) return false;
    if (left.by === "role")
        return (
            right.by === "role" &&
            left.role === right.role &&
            left.name === right.name &&
            (!left.name || !!left.exact === !!right.exact)
        );
    if (right.by === "role" || left.value !== right.value) return false;
    if (left.by === "text" || left.by === "label" || left.by === "placeholder")
        return (left.exact ?? true) === ((right as typeof left).exact ?? true);
    return true;
}

interface Diagnostic {
    code: string;
    stepId?: string;
    detail?: string;
}

export function missingFillValue(step: EditableStep): step is PendingFill {
    return step.action === "fill" && typeof step.value !== "string";
}

export function editorStep(step: EditableStep): StepV1 {
    return missingFillValue(step) ? { ...step, value: "" } : step;
}

/**
 * The form shows pending-value items as an empty string. Adjusting other settings preserves the missing-value state,
 * and the fill step is completed only by entering a business value or explicitly choosing the empty string.
 */
export function editRecordingStep(previous: EditableStep, next: StepV1): EditableStep {
    if (next.action === "fill" && next.value === "" && (previous.action !== "fill" || missingFillValue(previous))) {
        const { value: _placeholder, ...pending } = next;
        return pending;
    }
    return next;
}

export function requiresTarget(step: EditableStep): step is Extract<EditableStep, { target: string }> {
    return "target" in step;
}

export function parseDraftObject(value: string | undefined): Record<string, unknown> | undefined {
    try {
        const parsed: unknown = JSON.parse(value?.trim() || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
        // While freely edited JSON has not yet formed a valid object, keep the local input and return an unparsed
        // state, letting later diagnostics report the problem without losing the user's draft.
    }
}

export function buildCaseDraft(
    draft: RecordingDraft,
    catalog: CatalogVersion | undefined,
    validate: (value: CaseDslV1) => ValidationIssue[],
): { content?: { kind: "CASE"; document: CaseDslV1 }; diagnostics: Diagnostic[] } {
    const diagnostics: Diagnostic[] = [];
    if (!catalog || catalog.versionId !== draft.catalogVersionId)
        return { diagnostics: [{ code: "SELECT_PUBLISHED_CATALOG" }] };

    const resolveTarget = ({ step, target, recording }: DraftStep): string | undefined => {
        const stepId = step.id;
        if (target) {
            if (target.catalogVersionId !== catalog.versionId) diagnostics.push({ code: "CATALOG_CHANGED", stepId });
            else {
                const element = catalog.document.elements.find(({ key }) => key === target.key);
                if (
                    element &&
                    (element.scope ||
                        element.recordKey !== undefined ||
                        !recording?.candidates.some(
                            ({ locator, matches }) => matches !== 1 && sameLocator(locator, element.locator),
                        ))
                )
                    return element.key;
                diagnostics.push({ code: element ? "AMBIGUOUS_LOCATOR" : "UNKNOWN_ELEMENT_KEY", stepId });
            }
            return;
        }
        if (recording && recording.catalogVersionId !== catalog.versionId) {
            diagnostics.push({ code: "CATALOG_CHANGED", stepId });
            return;
        }
        const valid = recording?.candidates.filter(({ matches }) => matches === 1) ?? [];
        const keys = catalog.document.elements.filter(
            (element) =>
                !element.scope &&
                element.recordKey === undefined &&
                valid.some(({ locator }) => sameLocator(locator, element.locator)),
        );
        if (keys.length === 1) return keys[0]?.key;
        diagnostics.push({
            code:
                keys.length > 1 || recording?.candidates.some(({ matches }) => matches > 1)
                    ? "AMBIGUOUS_LOCATOR"
                    : "SELECT_ELEMENT_KEY",
            stepId,
        });
    };

    const knownKeys = new Set(catalog.document.elements.map(({ key }) => key));
    const ids = new Set<string>();
    const disabledValues = new Set<string>();
    const enabledValues = new Set<string>();
    for (const phase of stepPhases) {
        for (const { step, disabled } of draft[phase]) {
            for (const item of step.extract ?? []) (disabled ? disabledValues : enabledValues).add(item.to);
        }
    }
    function convert(items: DraftStep[], inheritedPages: ReadonlySet<string> = new Set()) {
        const pages = new Set(inheritedPages);
        const converted: StepV1[] = [];
        for (const item of items) {
            if (item.disabled) continue;
            if (missingFillValue(item.step)) {
                diagnostics.push({ code: "MISSING_FILL_VALUE", stepId: item.step.id });
                continue;
            }
            let step = item.step;
            if (ids.has(step.id)) diagnostics.push({ code: "DUPLICATE_STEP_ID", stepId: step.id });
            ids.add(step.id);
            if (requiresTarget(step)) {
                const key = resolveTarget(item);
                if (key) step = { ...step, target: key };
            }
            const checkPage = (key: string | undefined) => {
                if (key && !pages.has(key))
                    diagnostics.push({ code: "MISSING_PAGE_DEPENDENCY", stepId: step.id, detail: key });
            };
            function checkAssertions(assertions: StepV1["beforeAssertions"]) {
                for (const assertion of assertions ?? []) {
                    if ("target" in assertion && !knownKeys.has(assertion.target))
                        diagnostics.push({ code: "UNKNOWN_ASSERTION_KEY", stepId: step.id, detail: assertion.target });
                    if ("pageKey" in assertion) checkPage(assertion.pageKey);
                }
            }
            checkPage(step.pageKey);
            checkAssertions(step.beforeAssertions);
            for (const observer of step.observers ?? [])
                if ("kind" in observer && observer.kind === "newPage" && typeof observer.pageKey === "string")
                    pages.add(observer.pageKey);
            checkAssertions(step.afterAssertions);
            for (const binding of JSON.stringify(step).matchAll(/\{\{vars\.([A-Za-z_][A-Za-z0-9_.-]*)\}\}/g)) {
                const key = binding[1];
                if (key && disabledValues.has(key) && !enabledValues.has(key))
                    diagnostics.push({ code: "DISABLED_VARIABLE_DEPENDENCY", stepId: step.id, detail: key });
            }
            converted.push(step);
        }
        return { converted, pages };
    }
    const prepare = convert(draft.prepare);
    const main = convert(draft.steps, prepare.pages);
    type Cleanup = NonNullable<NonNullable<CaseDslV1["lifecycle"]>["cleanup"]>;
    const [success, failure, cancelled] = cleanupOutcomes.flatMap<Cleanup[number]>((on) => {
        const { converted } = convert(draft[on]);
        const [first, ...rest] = converted;
        return first ? [{ on, steps: [first, ...rest] }] : [];
    });
    const cleanup: Cleanup = !success
        ? []
        : !failure
          ? [success]
          : !cancelled
            ? [success, failure]
            : [success, failure, cancelled];
    const [first, ...rest] = main.converted;
    if (draft.steps.every((item) => item.disabled)) diagnostics.push({ code: "NO_ENABLED_ACTIONS" });
    if (draft.kind === "WRITE" && !main.converted.some(({ id }) => id === draft.persistenceCheckpointStepId))
        diagnostics.push({ code: "MISSING_PERSISTENCE_CHECKPOINT" });
    const fixtureInput = parseDraftObject(draft.fixtureInput) as CaseDslV1["fixtureInput"];
    const initialVariables = parseDraftObject(draft.initialVariables) as CaseDslV1["initialVariables"];
    if (!fixtureInput && draft.fixtureVersionId) diagnostics.push({ code: "FIXTURE_INPUT_REQUIRES_JSON_OBJECT" });
    if (!initialVariables) diagnostics.push({ code: "INITIAL_VARIABLES_REQUIRE_JSON_OBJECT" });
    if (diagnostics.length || !first) return { diagnostics };

    const document: CaseDslV1 = {
        schemaVersion: "1.0",
        caseKey: draft.pendingCaseCreate?.document.caseKey ?? recordingResourceKey("CASE", draft.id),
        title: draft.title,
        kind: draft.kind,
        roleKey: draft.roleKey,
        catalogVersionId: catalog.versionId,
        ...(draft.datasetVersionId ? { datasetVersionId: draft.datasetVersionId } : {}),
        ...(draft.fixtureVersionId ? { fixtureVersionId: draft.fixtureVersionId } : {}),
        ...(draft.fixtureVersionId && fixtureInput && Object.keys(fixtureInput).length ? { fixtureInput } : {}),
        ...(initialVariables && Object.keys(initialVariables).length ? { initialVariables } : {}),
        ...(draft.persistenceCheckpointStepId
            ? { persistenceCheckpointStepId: draft.persistenceCheckpointStepId }
            : {}),
        ...(Object.keys(draft.datasetBindings).length ? { datasetBindings: draft.datasetBindings } : {}),
        ...(prepare.converted.length || cleanup.length ? { lifecycle: { prepare: prepare.converted, cleanup } } : {}),
        steps: [first, ...rest],
    };
    const issues = validate(document);
    return issues.length
        ? { diagnostics: issues.map((issue) => ({ code: issue.code, detail: issue.path })) }
        : { content: { kind: "CASE", document }, diagnostics };
}

const draftId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/**
 * Compatible migration reads historical browser payloads by the current sign-in scope and draft identifier, retaining
 * the original records for recovery and retry after interruption.
 */
export function readRecordingDraft(storage: Storage, scope: string, id: string): RecordingDraft | undefined {
    if (!draftId.test(id)) return;
    const body = storage.getItem(`veriq:recording:1:${scope}:${id}`);
    if (body === null) throw new Error("LEGACY_DRAFT_UNAVAILABLE");
    try {
        return parseRecordingDraft(body, id);
    } catch {
        return;
    }
}
export async function migrateRecordingDrafts(
    storage: Storage,
    scope: string,
    send: (command: DraftMigrationCommand) => Promise<unknown>,
    signal: AbortSignal,
): Promise<MigrationState> {
    signal.throwIfAborted();
    const status = (await send({ action: "migration" })) as MigrationState;
    if (status.version === 1) return status;
    const prefix = `veriq:recording:1:${scope}:`;
    for (let i = 0; i < storage.length; i++) {
        signal.throwIfAborted();
        const key = storage.key(i);
        if (!key?.startsWith(prefix)) continue;
        const id = key.slice(prefix.length);
        if (!draftId.test(id) || (await send({ action: "legacyHandled", id }))) continue;
        signal.throwIfAborted();
        const draft = readRecordingDraft(storage, scope, id);
        if (!draft) await send({ action: "legacyIssue", id });
        else await send({ action: "import", draft });
    }
    signal.throwIfAborted();
    return (await send({ action: "complete", version: 1 })) as MigrationState;
}
