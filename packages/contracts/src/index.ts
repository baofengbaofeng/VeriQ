/**
 * Validate JSON values at the shared contract boundary before serialization or source comparison.
 * Structural validation and canonical byte encoding have separate responsibilities. Callers still own
 * resource resolution, authorization and business invariants.
 */

import canonicalizeModule from "canonicalize";
// canonicalize 2.x provides an ESM default declaration for its CommonJS export; here the default import is
// narrowed to the call signature used by the contracts layer.
const canonicalize = canonicalizeModule as unknown as (value: unknown) => string | undefined;
import { pointerKey } from "./bindings.js";
import { schemaValidator } from "./validators.js";
import schema from "../schemas/platform-v1.schema.json" with { type: "json" };

export { isAllowedOrigin, validOriginRule } from "./origins.js";
export type * from "./types.generated.js";
export type { paths as PlatformPaths, components as PlatformComponents } from "./api.generated.js";
export {
    attachmentBatchCount,
    attachmentBodyBytes,
    attachmentFileBytes,
    attachmentNameCharacters,
} from "./attachment-limits.js";

/**
 * Locate a rejected value using a JSON Pointer relative to the submitted document. Distinguish a
 * nonportable JavaScript value from a structurally valid JSON value that violates the selected schema.
 */
export interface ValidationIssue {
    path: string;
    code: "SCHEMA_VIOLATION" | "INVALID_JSON";
    message: string;
}

/**
 * Only new V2 field names have this shorter server-side write limit.
 */
export const datasetFieldNameLimit = 100;

/**
 * Keep historical reads and independent row keys on the full Key schema.
 */
export function writableDatasetField(name: string): boolean {
    return name.length <= datasetFieldNameLimit && validateSchema("Key", name).length === 0;
}

/**
 * Reject values that cannot travel through the shared JSON representation without losing essential
 * information. The ancestor set tracks the current path so two siblings may reference the same acyclic
 * object.
 */
function portableJson(value: unknown, ancestors = new Set<object>()): boolean {
    if (value === null || typeof value === "string" || typeof value === "boolean") return true;
    // JSON cannot represent infinities or NaN. Integers outside the safe range can also collapse
    // distinct IDs or revisions into the same JavaScript number.
    if (typeof value === "number")
        return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
    if (typeof value !== "object" || ancestors.has(value)) return false;
    // Allow plain records and dictionaries with no prototype. Class instances can carry state or
    // serialization behavior that differs from their enumerable fields.
    const prototype = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
    ancestors.add(value);
    try {
        if (Object.getOwnPropertySymbols(value).length) return false;
        // Materialize holes as undefined so sparse arrays fail validation. Calling every directly would
        // skip those slots even though serialization would turn them into null values.
        if (Array.isArray(value)) return Array.from(value).every((item) => portableJson(item, ancestors));
        return Object.values(value).every((item) => portableJson(item, ancestors));
    } finally {
        // Remove the node on every return path. Tracking all previously seen objects globally would
        // reject a shared subtree even when it creates no cycle.
        ancestors.delete(value);
    }
}

/**
 * Validate a known contract without coercion, default insertion or field removal. An unknown schema
 * name is a programming error. For field-level feedback, request property paths to append missing or
 * extra names to their enclosing object's pointer.
 */
export function validateSchema(schemaName: string, value: unknown, propertyPaths = false): ValidationIssue[] {
    // Resolve names only in the bundled definition table before constructing a schema reference.
    // Inherited object properties are never valid contract names.
    if (!Object.hasOwn(schema.$defs, schemaName)) throw new Error(`Unknown contract schema: ${schemaName}`);
    if (!portableJson(value))
        return [{ path: "", code: "INVALID_JSON", message: "Expected finite, portable JSON values" }];
    // A valid large dataset need not collect a whole batch of errors for other unmatched branches; failures
    // still go through the original validator, preserving all diagnostics and property paths.
    if (["DatasetDocument", "ResourceDocumentV1"].includes(schemaName) && schemaValidator(schemaName, true)(value))
        return [];
    const validate = schemaValidator(schemaName);
    if (validate(value)) return [];
    // Read diagnostics immediately from this validator invocation. Ajv reuses compiled functions and
    // replaces their errors when the next value is checked.
    return (validate.errors ?? []).map((error) => ({
        path:
            error.instancePath +
            (propertyPaths && (error.keyword === "required" || error.keyword === "additionalProperties")
                ? "/" + pointerKey(error.params.missingProperty ?? error.params.additionalProperty)
                : ""),
        code: "SCHEMA_VIOLATION",
        message: error.message ?? error.keyword,
    }));
}

/**
 * Check the structure of a case document before resolving its referenced versions. An empty issue list
 * does not establish that the referenced assets exist or can be published together.
 */
export function validateCaseSchema(value: unknown): ValidationIssue[] {
    return validateSchema("CaseDslV1", value);
}

/**
 * Validate before stringification so a missing field, unsafe number or unsupported value cannot
 * silently change during encoding. Validation failures carry the serialized issue list for callers that
 * need field locations.
 */
export function serializeContract(schemaName: string, value: unknown): string {
    const issues = validateSchema(schemaName, value);
    if (issues.length) throw new Error(JSON.stringify(issues));
    return JSON.stringify(value);
}

/**
 * Parse a JSON document and check it against a named schema. Syntax errors originate in JSON.parse.
 * Schema failures contain the serialized issues, and the return type stays unknown until the caller
 * narrows it.
 */
export function parseContract(schemaName: string, text: string): unknown {
    const value: unknown = JSON.parse(text);
    const issues = validateSchema(schemaName, value);
    if (issues.length) throw new Error(JSON.stringify(issues));
    return value;
}

/**
 * Generates RFC8785/JCS canonical bytes and rejects non-portable JSON and lone surrogates; callers must still
 * independently verify the exact byte signature of manifest members.
 */
export function canonicalBytes(value: unknown): Uint8Array {
    if (!portableJson(value)) throw new Error("Expected portable JSON");
    const result = canonicalize(value);
    if (result === undefined) throw new Error("Expected JSON");
    // JCS rejects lone surrogates while JSON.stringify escapes them, so string values and object keys must be
    // recursively checked before encoding.
    function unicode(v: unknown): void {
        if (typeof v === "string" && /[\uD800-\uDFFF]/u.test(v)) throw new Error("Invalid Unicode");
        if (Array.isArray(v)) v.forEach(unicode);
        else if (v !== null && typeof v === "object")
            for (const [k, x] of Object.entries(v)) {
                unicode(k);
                unicode(x);
            }
    }
    unicode(value);
    return new TextEncoder().encode(result);
}

/**
 * Canonical source projection shared with the Rust publication service. Callers hash these bytes with SHA-256.
 * Validation targets, receipts, jobs and the claimed source hash are excluded.
 */
/**
 * Preserve absence of the optional adapter list for older publications. When present, sort a copy by
 * immutable version ID so discovery order cannot change the source identity or mutate the caller's
 * snapshot.
 */
export function assetSourceBytes(snapshot: Record<string, unknown>): Uint8Array {
    return canonicalBytes(
        Object.fromEntries(
            [
                "schemaVersion",
                "workspaceId",
                "engineVersion",
                "entryCaseVersionIds",
                "assets",
                ...(Object.hasOwn(snapshot, "authAdapters") ? ["authAdapters"] : []),
            ].map((key) => [
                key,
                key === "authAdapters"
                    ? [...(snapshot[key] as { versionId: string }[])].sort((a, b) =>
                          a.versionId < b.versionId ? -1 : a.versionId > b.versionId ? 1 : 0,
                      )
                    : snapshot[key],
            ]),
        ),
    );
}

export * from "./bindings.js";
export * from "./compiled.js";
export { datasetFieldTypes, validateDataset } from "./dataset.js";

export { ariaRoles, isStaticLocatorSelector } from "./locators.js";
