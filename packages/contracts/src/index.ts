/**
 * This file is the contracts package entry: it provides strict Ajv validation, portable JSON serialization,
 * JCS canonical bytes, and the asset source projection hash input, so callers can understand the `as` path.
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
 * Public interface ValidationIssue describes a contract validation issue: code is only SCHEMA_VIOLATION or
 * INVALID_JSON. Each layer maps it stably.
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

function portableJson(value: unknown, ancestors = new Set<object>()): boolean {
    if (value === null || typeof value === "string" || typeof value === "boolean") return true;
    if (typeof value === "number")
        return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
    if (typeof value !== "object" || ancestors.has(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
    ancestors.add(value);
    try {
        if (Object.getOwnPropertySymbols(value).length) return false;
        if (Array.isArray(value)) return Array.from(value).every((item) => portableJson(item, ancestors));
        return Object.values(value).every((item) => portableJson(item, ancestors));
    } finally {
        ancestors.delete(value);
    }
}

/**
 * Performs no coercion, default filling, field removal, or semantic reference resolution, and only reports
 * schema violations. Public function validateSchema strictly validates a value by schema name. When the caller
 * explicitly requests property paths, missing and extra property names are escaped and appended to the error pointer.
 */
export function validateSchema(schemaName: string, value: unknown, propertyPaths = false): ValidationIssue[] {
    if (!Object.hasOwn(schema.$defs, schemaName)) throw new Error(`Unknown contract schema: ${schemaName}`);
    if (!portableJson(value))
        return [{ path: "", code: "INVALID_JSON", message: "Expected finite, portable JSON values" }];
    // A valid large dataset need not collect a whole batch of errors for other unmatched branches; failures
    // still go through the original validator, preserving all diagnostics and property paths.
    if (["DatasetDocument", "ResourceDocumentV1"].includes(schemaName) && schemaValidator(schemaName, true)(value))
        return [];
    const validate = schemaValidator(schemaName);
    if (validate(value)) return [];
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
 * Public function validateCaseSchema specializes validation for CaseDslV1: equivalent to
 * validateSchema("CaseDslV1", value).
 */
export function validateCaseSchema(value: unknown): ValidationIssue[] {
    return validateSchema("CaseDslV1", value);
}

/**
 * Public function serializeContract first validates and then JSON-serializes the contract object: when there
 * are issues, it throws the JSON text of issues.
 */
export function serializeContract(schemaName: string, value: unknown): string {
    const issues = validateSchema(schemaName, value);
    if (issues.length) throw new Error(JSON.stringify(issues));
    return JSON.stringify(value);
}

/**
 * Public function parseContract parses text and validates it by schema name: returns the unknown value; on
 * failure throws the issues JSON.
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
