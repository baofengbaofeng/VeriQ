import { requirePresent } from "@veriq/contracts/required";
import definitions from "@veriq/contracts/schemas/platform-v1.schema.json" with { type: "json" };
import type { CaseDslV1, LocatorV1, StepV1 } from "@veriq/contracts";
import type { RecordingCandidate } from "./recording.js";

/**
 * Draft phases and cleanup outcomes are used by both the editing interface and the local query protocol, and queries
 * read recording candidates under the current revision by the same phase names.
 */
export const cleanupOutcomes = ["SUCCESS", "FAILURE", "CANCELLED"] as const;
export const stepPhases = ["prepare", "steps", ...cleanupOutcomes] as const;
export type StepPhase = (typeof stepPhases)[number];

export type MigrationState = { version: number; unreadable: number };
export type DraftMigrationCommand =
    | { action: "migration" }
    | { action: "complete"; version: 1 }
    | { action: "legacyHandled" | "legacyIssue"; id: string }
    | { action: "import"; draft: RecordingDraft };

export type PendingFill = Omit<Extract<StepV1, { action: "fill" }>, "value"> & { value?: never };
export type EditableStep = StepV1 | PendingFill;

export interface DraftStep {
    step: EditableStep;
    disabled?: boolean;
    note?: string;
    recording?: { catalogVersionId: string; candidates: RecordingCandidate[] };
    target?: { catalogVersionId: string; key: string };
}

export interface DraftReference {
    resourceId: string;
    revision: number;
}

export interface RecordingDraft {
    id: string;
    title: string;
    roleKey: string;
    kind: CaseDslV1["kind"];
    environmentVersionId: string;
    catalogVersionId: string;
    datasetVersionId: string;
    fixtureVersionId?: string;
    fixtureInput?: string;
    initialVariables?: string;
    persistenceCheckpointStepId?: string;
    dataRowKeys: string[];
    datasetBindings: NonNullable<CaseDslV1["datasetBindings"]>;
    prepare: DraftStep[];
    steps: DraftStep[];
    SUCCESS: DraftStep[];
    FAILURE: DraftStep[];
    CANCELLED: DraftStep[];
    annotations: { id: string; candidates: RecordingCandidate[] }[];
    proposals: { key: string; locator: LocatorV1 }[];
    existing?: DraftReference;
    pendingCaseCreate?: { name: string; document: CaseDslV1 };
    catalogClientId?: string;
    suiteClientId?: string;
    catalogDraft?: DraftReference & { clientDraftId: string; baseVersionId: string };
    suiteDraft?: DraftReference & { caseVersionId: string };
    casePublication?: { id: string; revision: number; documentSnapshot: string };
    suitePublication?: { id: string; caseVersionId: string };
    pendingTrial?: { key: string; jobId: string; revision: number; selection: string };
    plan?: { id: string; name: string; selection: string; launchKey: string; lastRunId?: string };
    run?: { runId: string; revision: number; validationJobId?: string };
    runtimeId?: string;
    browser?: "chromium" | "firefox" | "webkit";
    overlapPolicy?: "QUEUE" | "SKIP" | "REJECT";
    maxCaseRetries?: number;
    planVariables?: string;
}

type Check = (value: unknown) => boolean;
type Fields = Record<string, Check>;
const text: Check = (v) => typeof v === "string";
const integer: Check = (v) => Number.isSafeInteger(v);
const bool: Check = (v) => typeof v === "boolean";
const oneOf =
    (...values: string[]): Check =>
    (v) =>
        typeof v === "string" && values.includes(v);
const arrayOf =
    (check: Check): Check =>
    (v) =>
        Array.isArray(v) && Array.from(v).every(check);
function record(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object") return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
function shape(required: Fields, optional: Fields = {}): Check {
    return (value) =>
        record(value) &&
        Object.entries(required).every(([key, check]) => Object.hasOwn(value, key) && check(value[key])) &&
        Object.keys(value).every(
            (key) =>
                Object.hasOwn(required, key) ||
                (Object.hasOwn(optional, key) &&
                    (value[key] === undefined || requirePresent(optional[key])(value[key]))),
        );
}
type Structure = {
    $ref?: string;
    oneOf?: Structure[];
    anyOf?: Structure[];
    enum?: unknown[];
    const?: unknown;
    type?: string;
    properties?: Record<string, Structure>;
    additionalProperties?: boolean | Structure;
    required?: string[];
    items?: Structure;
};
const contracts: Record<string, Structure> = definitions.$defs as Record<string, Structure>;
const discriminators = new Set(["id", "action", "type", "kind", "by", "op", "mode", "on", "schemaVersion"]);
/**
 * Edited DSLs follow the contract's fields, container types, and variant identifiers, so unfinished business values
 * and unbound references can be restored in place.
 */
function editingValue(spec: Structure, value: unknown, frozen: boolean): boolean {
    if (spec.$ref)
        return editingValue(requirePresent(contracts[requirePresent(spec.$ref.split("/").at(-1))]), value, frozen);
    const variants = spec.oneOf ?? spec.anyOf;
    if (variants) return variants.some((variant) => editingValue(variant, value, frozen));
    if (Object.hasOwn(spec, "const")) return spec.const === value;
    if (spec.enum) return spec.enum.includes(value);
    switch (spec.type) {
        case "object": {
            if (!record(value)) return false;
            const properties = spec.properties ?? {};
            if (spec.required?.some((key) => (frozen || discriminators.has(key)) && !Object.hasOwn(value, key)))
                return false;
            return Object.entries(value).every(([key, field]) => {
                if (Object.hasOwn(properties, key))
                    return field === undefined
                        ? !(discriminators.has(key) || (frozen && spec.required?.includes(key)))
                        : editingValue(requirePresent(properties[key]), field, frozen);
                return (
                    typeof spec.additionalProperties === "object" &&
                    editingValue(spec.additionalProperties, field, frozen)
                );
            });
        }
        case "array":
            return (
                Array.isArray(value) &&
                !!spec.items &&
                Array.from(value).every((item) => editingValue(requirePresent(spec.items), item, frozen))
            );
        case "string":
            return typeof value === "string";
        case "boolean":
            return typeof value === "boolean";
        case "integer":
            return Number.isSafeInteger(value);
        case "number":
            return typeof value === "number" && Number.isFinite(value);
        case "null":
            return value === null;
        default:
            return false;
    }
}
const contract =
    (name: string, frozen = false): Check =>
    (v) =>
        editingValue(requirePresent(contracts[name]), v, frozen);
const currentLocator = contract("LocatorV1", true);
// Old draft reads preserve retired role names; users can change them to a valid role in the editor, and publishing
// still validates against the current public contract.
const historicalRole = shape({ by: oneOf("role"), role: text }, { name: text, exact: bool });
const locator: Check = (v) => currentLocator(v) || historicalRole(v);
const candidates = arrayOf(shape({ locator, matches: (v) => integer(v) && Number(v) >= 0 }));
const ref = { resourceId: text, revision: integer };
const step = arrayOf(
    shape(
        { step: contract("StepV1") },
        {
            disabled: bool,
            note: text,
            recording: shape({ catalogVersionId: text, candidates }),
            target: shape({ catalogVersionId: text, key: text }),
        },
    ),
);
const uuid = new RegExp(definitions.$defs.Id.pattern, "u");
const required = {
    id: (v: unknown) => typeof v === "string" && uuid.test(v),
    title: text,
    roleKey: text,
    kind: oneOf("READ", "WRITE"),
    environmentVersionId: text,
    catalogVersionId: text,
    datasetVersionId: text,
    dataRowKeys: arrayOf(text),
    datasetBindings: (v: unknown) => record(v) && Object.values(v).every(text),
    steps: step,
    prepare: step,
    SUCCESS: step,
    FAILURE: step,
    CANCELLED: step,
    annotations: arrayOf(shape({ id: text, candidates })),
    proposals: arrayOf(shape({ key: text, locator })),
} satisfies Partial<Record<keyof RecordingDraft, Check>>;
const optional = {
    fixtureVersionId: text,
    fixtureInput: text,
    initialVariables: text,
    persistenceCheckpointStepId: text,
    existing: shape(ref),
    pendingCaseCreate: shape({ name: text, document: contract("CaseDslV1", true) }),
    catalogClientId: text,
    suiteClientId: text,
    catalogDraft: shape({ ...ref, clientDraftId: text, baseVersionId: text }),
    suiteDraft: shape({ ...ref, caseVersionId: text }),
    casePublication: shape({ id: text, revision: integer, documentSnapshot: text }),
    suitePublication: shape({ id: text, caseVersionId: text }),
    pendingTrial: shape({ key: text, jobId: text, revision: integer, selection: text }),
    plan: shape({ id: text, name: text, selection: text, launchKey: text }, { lastRunId: text }),
    run: shape({ runId: text, revision: integer }, { validationJobId: text }),
    runtimeId: text,
    browser: oneOf("chromium", "firefox", "webkit"),
    overlapPolicy: oneOf("QUEUE", "SKIP", "REJECT"),
    maxCaseRetries: integer,
    planVariables: text,
} satisfies Record<Exclude<keyof RecordingDraft, keyof typeof required>, Check>;
const draft = shape(required, optional);

/**
 * Writes, old-archive imports, and exact reads share the same persistence boundary; identifiers in the table must
 * match the payload, and a single damaged record can be reported independently.
 */
export function recordingDraft(value: unknown, expectedId?: string): RecordingDraft {
    try {
        if (record(value) && draft(value) && (expectedId === undefined || value.id === expectedId))
            return value as unknown as RecordingDraft;
    } catch {
        throw new Error("INVALID_RECORDING_DRAFT");
    }
    throw new Error("INVALID_RECORDING_DRAFT");
}
export function parseRecordingDraft(body: string, expectedId: string): RecordingDraft {
    try {
        return recordingDraft(JSON.parse(body), expectedId);
    } catch {
        throw new Error("INVALID_RECORDING_DRAFT");
    }
}
