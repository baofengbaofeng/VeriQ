/**
 * The compilation entry needs to write analysis issues into structured results; here original messages are
 * replaced with fixed English descriptions, and whether to retain a path is decided by length and a segment whitelist.
 */

import type { ValidationIssue } from "./dependency.js";
/**
 * Only the schema property names enumerated here and bounded decimal index segments are retained; dynamic
 * object keys may contain credentials even when they come from a valid source document and must be hidden.
 */
const propertyWords =
    "assets document steps children beforeAssertions afterAssertions assertions observers target action path method " +
    "source pointer expected value type id catalogVersionId fixtureVersionId datasetVersionId flowVersionId " +
    "templateVersionId entryCaseVersionIds validationTarget sourceHash engineVersion workspaceId schemaVersion " +
    "elements locator by severity expectedSource parameters vars columns rows values timeoutMs roleKey browsers " +
    "kind versionId resourceId sha256 key parentKey fields shape cases order";
const properties = new Set(propertyWords.split(" "));
const messages: Record<string, string> = {
    SELF_REFERENTIAL_EXPECTED: "The expected value comes from the same observed field.",
    UNKNOWN_ELEMENT: "Element is not declared in the pinned catalog.",
    MISSING_REFERENCE: "Referenced version is missing from the dependency snapshot.",
    REFERENCE_KIND_MISMATCH: "Referenced version has an incompatible resource kind.",
    SOURCE_HASH_MISMATCH: "Source snapshot integrity check failed.",
    DOCUMENT_HASH_MISMATCH: "Resource document integrity check failed.",
    INVALID_ENTRY_CASE: "Selected entry is not a case version.",
    DATASET_EMPTY_MATRIX: "A matrix dataset requires at least one row.",
    DATASET_DUPLICATE_ROW_KEY: "Dataset row keys must be unique.",
    DATASET_ORPHAN_NODE: "Tree row parent does not exist in the dataset.",
    DATASET_TREE_CYCLE: "Dataset parent links contain a cycle.",
    DATASET_TREE_DEPTH_LIMIT: "Dataset tree exceeds the maximum depth of 100.",
    DATASET_UNKNOWN_FIELD: "Dataset row includes a field without a declaration.",
    DATASET_REQUIRED_FIELD_MISSING: "A required dataset field is missing.",
    DATASET_FIELD_NULL_FORBIDDEN: "Dataset field does not allow explicit null.",
    DATASET_FIELD_TYPE_MISMATCH: "Dataset field value does not match its declared type.",
};
/**
 * Projects at most the first one hundred analysis issues; a path that fails the local whitelist check is blanked;
 * messages take only fixed English mappings or generic descriptions and never copy the original message.
 * The path check limits length to 512 string units, and non-empty values must start with an ASCII slash; subsequent
 * segments accept only whitelisted names, 0, or integers of at most six digits without leading zeros.
 * EXACT means the original path passed the checks above and is retained verbatim, REDACTED means the path is
 * hidden; the code validates only the uppercase identifier shape.
 */
export function safeDiagnostics(issues: ValidationIssue[]) {
    return issues.slice(0, 100).map((issue) => {
        const exact =
            issue.path.length <= 512 &&
            (issue.path === "" || issue.path.startsWith("/")) &&
            issue.path
                .split("/")
                .slice(1)
                .every((part) => /^(0|[1-9][0-9]{0,5})$/.test(part) || properties.has(part));
        const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(issue.code) ? issue.code : "SCHEMA_VALIDATION_FAILED";
        return {
            code,
            path: exact ? issue.path : "",
            pathStatus: exact ? ("EXACT" as const) : ("REDACTED" as const),
            message: messages[code] ?? "Source validation failed; review the indicated field and its schema.",
        };
    });
}
