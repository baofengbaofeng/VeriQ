/**
 * Validates dataset values and tree relationships after the structural gate, preserving legacy data column
 * diagnostics and letting standalone resources and the same version in a closure share one semantic entry.
 * Only static data and its metadata are checked here; frozen row order is not changed, values are not converted,
 * and no data source is loaded.
 */

import { requirePresent } from "./required.js";
import type { DataFieldV2, DatasetDocument, TreeDataRowV2, ValueType } from "./types.generated.js";
import { accepts, pointerKey, valueType } from "./bindings.js";

/**
 * Reuses the one-hundred-level depth budget of the resource dependency closure; the root node occupies one
 * level, so the root to the deepest child passes through at most ninety-nine parent-child links.
 * The tree traversal caches the depth of completed nodes; invalid branches are marked with zero so later
 * children do not repeatedly emit errors for the same ancestor.
 */
const MAX_TREE_DEPTH = 100;

/**
 * The compiler and execution side share the set of types accepted by a field; the legacy version uses the column
 * type directly, while the new version adds the null type only according to explicit declarations.
 */
export function datasetFieldTypes(field: ValueType | DataFieldV2): ValueType[] {
    return typeof field === "string" ? [field] : field.nullable ? [field.type, "null"] : [field.type];
}

/**
 * Projects a structurally validated dataset into located compile diagnostics. Optional fields may be missing and
 * retain the independent semantics of explicit null, and row keys are scoped to the frozen version.
 * path is the document pointer within the outer snapshot; when called standalone it returns pointers relative to
 * the dataset document by default.
 */
export function validateDataset(document: DatasetDocument, path = "", issueLimit = Infinity) {
    // A zero diagnostic budget could return an empty issue list for invalid input. Require space for at
    // least one failure before the caller may interpret an empty list as success.
    if (!(issueLimit >= 1)) throw new RangeError("Expected a positive diagnostic limit");
    const issues: { code: string; path: string; message: string }[] = [];
    const fail = (code: string, suffix: string, message = code) => {
        if (issues.length < issueLimit) issues.push({ code, path: path + suffix, message });
    };

    /**
     * Published legacy datasets continue to apply all original column-required and type rules, preserving legacy
     * validation codes and array-level issue locations for duplicate keys.
     * Default and null rules for new fields are read only from new declarations and are not inferred from
     * legacy columns.
     */
    if (document.schemaVersion === "1.0") {
        const seen = new Set<string>();
        for (const row of document.rows) {
            if (seen.has(row.key)) fail("DUPLICATE_ID", "/rows", row.key);
            if (issues.length >= issueLimit) return issues;
            seen.add(row.key);
        }
        const columns = Object.entries(document.columns);
        for (const [index, row] of document.rows.entries()) {
            const valuesPath = `/rows/${index}/values/`;
            for (const [key, type] of columns) {
                if (!Object.hasOwn(row.values, key) || !accepts(type, valueType(row.values[key])))
                    fail("DATA_TYPE_MISMATCH", valuesPath + pointerKey(key));
                if (issues.length >= issueLimit) return issues;
            }
            for (const key of Object.keys(row.values)) {
                if (!Object.hasOwn(document.columns, key)) fail("UNKNOWN_DATA_COLUMN", valuesPath + pointerKey(key));
                if (issues.length >= issueLimit) return issues;
            }
        }
        return issues;
    }

    /**
     * Matches fields and values by own properties, avoiding treating names on the object prototype as real fields.
     * The row key index both detects duplicate keys and serves tree parent link lookup.
     * For invalid duplicate rows, the first key location is kept as the diagnostic basis; tree relationships cannot
     * be evaluated when keys are ambiguous.
     */
    if (document.source.kind === "HTTP") {
        // For an HTTP source validate the frozen connection and mapping, without requesting a sample. A
        // structurally complete mapping must cover every declared field and match the selected tree
        // shape.
        const { mapping, auth, environmentVersionId, connectionRef } = document.source;
        if (
            !connectionRef ||
            !environmentVersionId ||
            (auth.kind !== "NONE" && (!auth.secretRef || !auth.secretVersionId))
        )
            fail("DATASET_CONNECTION_UNAVAILABLE", "/source");
        if (
            Object.keys(mapping.values).length !== Object.keys(document.fields).length ||
            Object.keys(mapping.values).some((key) => !Object.hasOwn(document.fields, key)) ||
            (document.shape === "TREE") !== Object.hasOwn(mapping, "parentKey") ||
            (document.shape === "TREE") !== Object.hasOwn(mapping, "order")
        )
            fail("DATASET_MAPPING_INVALID", "/source/mapping");
        return issues;
    }
    const rows = document.source.rows;
    // Store physical positions independently of logical row keys. Parent references use keys, whereas
    // correction pointers must point to the original array positions even for unsorted input.
    const indexes = new Map<string, number>();
    const required = Object.keys(document.fields).filter((key) => requirePresent(document.fields[key]).required);
    for (const [index, row] of rows.entries()) {
        if (issues.length >= issueLimit) return issues;
        const rowPath = `/source/rows/${index}`;
        if (indexes.has(row.key)) fail("DATASET_DUPLICATE_ROW_KEY", rowPath + "/key");
        else indexes.set(row.key, index);

        /**
         * Counts by actual values and locates the first missing field only when required fields are insufficient.
         * Sparse tables need not scan the entire declaration row by row and do not produce many diagnostics for
         * empty rows.
         * An explicit null still counts as a provided field; whether to accept it is decided separately by
         * nullable, and numbers and strings are never converted to each other.
         */
        let presentRequired = 0;
        for (const [key, value] of Object.entries(row.values)) {
            if (issues.length >= issueLimit) return issues;
            const valuePath = rowPath + "/values/" + pointerKey(key);
            const field = Object.hasOwn(document.fields, key) ? document.fields[key] : undefined;
            if (!field) {
                fail("DATASET_UNKNOWN_FIELD", valuePath);
                continue;
            }
            if (field.required) presentRequired++;
            if (value === null) {
                if (!field.nullable) fail("DATASET_FIELD_NULL_FORBIDDEN", valuePath);
            } else if (!accepts(field.type, valueType(value))) fail("DATASET_FIELD_TYPE_MISMATCH", valuePath);
        }
        if (presentRequired < required.length) {
            const missing = requirePresent(required.find((key) => !Object.hasOwn(row.values, key)));
            fail("DATASET_REQUIRED_FIELD_MISSING", rowPath + "/values/" + pointerKey(missing));
        }
    }

    // Duplicate keys make parent selection ambiguous. Report those key errors first and defer ancestry
    // diagnostics until every reference can identify at most one row.
    if (document.shape === "TREE" && indexes.size === rows.length)
        validateTreeLinks(document.source.rows, indexes, fail);
    return issues;
}

/**
 * Uses an iterative path to check parent links, so deep trees and cycles do not consume the call stack. After each
 * chain visits a cached ancestor or first discovers an endpoint, it backfills depth in the reverse direction.
 * A local visited set identifies cycles in the current chain, while the depth cache lets other branches read the
 * result only once when visiting the same ancestor.
 */
function validateTreeLinks(
    rows: TreeDataRowV2[],
    indexes: Map<string, number>,
    fail: (code: string, suffix: string) => void,
) {
    const depths = new Map<number, number>();
    const parentPath = (index: number) => `/source/rows/${index}/parentKey`;

    /**
     * Frozen array order only determines the order in which problems are encountered. A parent node may come after
     * its child, and equal sibling order does not make parent links ambiguous.
     * The chain ends when a known invalid ancestor is hit; locating a cycle or orphan always points to the parent
     * link that actually needs correction.
     */
    for (const start of indexes.values()) {
        if (depths.has(start)) continue;
        const chain = new Set<number>();
        let current = start;
        while (!depths.has(current)) {
            if (chain.has(current)) {
                fail("DATASET_TREE_CYCLE", parentPath(current));
                break;
            }
            const key = requirePresent(rows[current]).parentKey;
            if (key === null) {
                depths.set(current, 1);
                break;
            }
            chain.add(current);
            const next = indexes.get(key);
            if (next === undefined) {
                fail("DATASET_ORPHAN_NODE", parentPath(current));
                break;
            }
            current = next;
        }
        let depth = depths.get(current) ?? 0;

        /**
         * Accumulates level by level for successfully linked parent chains; the first node that exceeds the limit
         * reports an error and is marked invalid, and descendants do not repeat the same depth error for that chain.
         * Orphaned or cyclic chains are always cached as invalid to avoid traversing their shared failing
         * branches again.
         */
        for (const index of [...chain].reverse()) {
            if (depth > 0 && ++depth > MAX_TREE_DEPTH) {
                fail("DATASET_TREE_DEPTH_LIMIT", parentPath(index));
                depth = 0;
            }
            depths.set(index, depth);
        }
    }
}
