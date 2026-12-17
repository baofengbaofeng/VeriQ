import { isAllowedOrigin, validOriginRule } from "@veriq/contracts";
/**
 * Merges schema, digest, and dependency semantic checks for asset snapshots into an issue list, and
 * builds the typed execution plan used for source emission.
 * Analysis may continue building the plan after reporting issues; emitters must first confirm the issue list is empty.
 */

import { requireDefined, requirePresent } from "@veriq/contracts/required";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
    assertionExpectedTypes,
    isStaticLocatorSelector,
    datasetFieldTypes,
    type DatasetDocument,
    assetSourceBytes,
    canonicalBytes,
    resolveBinding,
    NAMESPACE_VARIABLE,
    TOKEN_VARIABLE,
    isAttemptVariable,
    validateSchema,
    type AssetSnapshotV1,
    type AssetVersionV1,
    type AssertionV1,
    type StepV1,
    type ValueType,
    type ParameterTypes,
    type JsonValue,
} from "@veriq/contracts";
import { validateDataset } from "./dataset.js";
import { accepts, pointerKey, sha256, valueType, wireId, resolvePointer, type ValidationIssue } from "./dependency.js";
/**
 * The assertion expansion budget counts both template invocations and leaf nodes, accumulating across
 * analysis of each case or standalone library, limiting visits to repeated template graphs.
 */
export const MAX_EXPANDED_ASSERTIONS = 5000;
import type { CompiledAssertion, CompiledStep, CompiledCase } from "@veriq/contracts";
/**
 * Re-exports compilation plan types from the contracts package so compiler callers and the execution
 * side share the structural definitions of step phases, source paths, and template parameter stacks.
 */
export type { CompiledAssertion, CompiledStep, CompiledCase } from "@veriq/contracts";
export { validateDataset };
/**
 * Symbols describe only static types and property visibility; union candidates and optional markers
 * propagated along paths reject bindings that may be missing values or have incompatible types.
 * properties holds inferable object properties; it carries no actual data and does not replace the
 * runtime existence and schema checks.
 */
interface SymbolType {
    type: ValueType;
    alternatives?: ValueType[];
    optional?: boolean;
    properties?: Map<string, SymbolType>;
}
/**
 * A scope carries data and variable symbols, catalog bindings, and page names; recursive calls copy or
 * share this analysis state according to each field's visible range.
 * Parameter calls copy data, while flows share vars and the assertion budget; step recursion additionally
 * copies pages, and child-flow page declarations do not propagate to the parent layer.
 * Standalone libraries use library to let the caller supply external names, while localDefinitions still
 * constrains the definition order of variables extracted inside the library.
 * externalObservers defers checking observer origins for standalone templates until a concrete case
 * expands and validates them against the current step.
 */
interface Scope {
    cleanupExtracts?: Set<string>;
    dependencies?: Set<string>;
    pages?: Set<string>;
    data: Map<string, SymbolType>;
    vars: Map<string, SymbolType>;
    datasets?: Map<string, DatasetDocument>;
    catalog?: Set<string>;
    locatorBindings?: Map<string, unknown[]>;
    library?: boolean;
    localDefinitions?: Set<string>;
    externalObservers?: boolean;
    observedFields?: Map<SymbolType, { source: string; pointer: string }>;
    assertionBudget?: {
        count: number;
    };
}
function attemptSymbols(): Map<string, SymbolType> {
    return new Map([
        [NAMESPACE_VARIABLE, { type: "string" }],
        [TOKEN_VARIABLE, { type: "string" }],
    ]);
}
/**
 * The analysis result stores both issues and constructed case plans; when issues exist the plan may be
 * incomplete, so callers must not emit executable artifacts from it.
 */
export interface Analysis {
    issues: ValidationIssue[];
    cases: CompiledCase[];
}
/**
 * First validates the snapshot schema, then verifies source and document digests and analyzes all assets;
 * returns issues and the execution plan for both compilation emission and diagnostic projection.
 * Schema errors or source canonicalization exceptions return early; a digest mismatch is recorded as an
 * issue before continuing to collect semantic errors.
 */
export function analyze(snapshot: AssetSnapshotV1, legacyDiagnosticLimit?: number): Analysis {
    if (
        legacyDiagnosticLimit !== undefined &&
        (!Number.isSafeInteger(legacyDiagnosticLimit) || legacyDiagnosticLimit < 1)
    )
        throw new RangeError("Expected a positive diagnostic limit");
    const issues: ValidationIssue[] = validateSchema("AssetSnapshotV1", snapshot);
    const cases: CompiledCase[] = [];
    const jsonSchemas = new Ajv2020({ strict: false, allErrors: true });
    addFormats.default(jsonSchemas);
    const fail = (code: string, path: string, message = code) => {
        issues.push({ code, path, message });
    };
    if (issues.length) return { issues, cases };
    try {
        if (sha256(assetSourceBytes(snapshot)) !== snapshot.sourceHash) fail("SOURCE_HASH_MISMATCH", "/sourceHash");
    } catch {
        fail("INVALID_JSON", "");
        return { issues, cases };
    }
    /**
     * The source digest covers the contract-defined source projection, while each document digest additionally
     * binds the asset kind and document; both are verified separately and keep their own issue locations.
     */
    const assets = new Map<string, AssetVersionV1>();
    const edges = new Map<string, Set<string>>();
    const paths = new Map<string, string>();
    for (const [i, a] of snapshot.assets.entries()) {
        const p = `/assets/${i}`;
        paths.set(a.versionId, p);
        if (assets.has(a.versionId)) fail("DUPLICATE_VERSION", p);
        assets.set(a.versionId, a);
        edges.set(a.versionId, new Set());
        if (sha256(canonicalBytes({ kind: a.kind, document: a.document })) !== a.sha256)
            fail("DOCUMENT_HASH_MISMATCH", p + "/sha256");
    }
    /**
     * Reference checks also register directed dependency edges; a missing version or kind mismatch still keeps
     * the edge record, and at the end the root nodes determine whether snapshot assets are reachable.
     */
    function ref(owner: string, id: string, kind: AssetVersionV1["kind"], p: string): AssetVersionV1 | undefined {
        edges.get(owner)?.add(id);
        const found = assets.get(id);
        if (!found) fail("MISSING_REFERENCE", p, id);
        else if (found.kind !== kind) fail("REFERENCE_KIND_MISMATCH", p, `Expected ${kind}`);
        else return found;
    }
    /**
     * Standalone publishing allows an empty reference dataset. When a CASE default reference or SUITE override is
     * actually used as the matrix, zero rows make execution tasks disappear, so it must be rejected explicitly.
     * Missing references and kind mismatches are handled by reference validation; here only the problem that a
     * valid dataset cannot drive the matrix is reported.
     */
    function checkMatrixDataset(dataset: AssetVersionV1 | undefined, path: string) {
        if (
            dataset?.kind === "DATASET" &&
            dataset.document.schemaVersion === "2.0" &&
            (dataset.document.source.kind === "HTTP" || dataset.document.source.rows.length === 0)
        )
            fail(dataset.document.source.kind === "HTTP" ? "DATASET_HTTP_MATRIX" : "DATASET_EMPTY_MATRIX", path);
    }

    const unique = (values: string[], p: string, code = "DUPLICATE_ID") => {
        const seen = new Set<string>();
        for (const v of values) {
            if (seen.has(v)) fail(code, p, v);
            seen.add(v);
        }
    };
    unique(snapshot.entryCaseVersionIds, "/entryCaseVersionIds", "DUPLICATE_ENTRY_CASE");
    for (const id of snapshot.entryCaseVersionIds)
        if (assets.get(id)?.kind !== "CASE") fail("INVALID_ENTRY_CASE", "/entryCaseVersionIds", id);
    /**
     * The validation target associates the root resource with the entry set: cases require exactly one matching
     * entry, suites compare the deduplicated case set, and library targets require zero entries.
     */
    if (snapshot.validationTarget) {
        const t = snapshot.validationTarget;
        const a = assets.get(t.versionId);
        if (
            !a ||
            a.resourceId !== t.resourceId ||
            (a.kind === "CASE" &&
                (snapshot.entryCaseVersionIds.length !== 1 || snapshot.entryCaseVersionIds[0] !== a.versionId)) ||
            (a.kind === "SUITE" &&
                (new Set(a.document.cases.map((c) => c.versionId)).size !== snapshot.entryCaseVersionIds.length ||
                    a.document.cases.some((c) => !snapshot.entryCaseVersionIds.includes(c.versionId)))) ||
            (a.kind !== "CASE" && a.kind !== "SUITE" && snapshot.entryCaseVersionIds.length !== 0)
        )
            fail("INVALID_VALIDATION_TARGET", "/validationTarget");
    }
    /**
     * Without an explicit validation target, only one suite root corresponding to the entry set is accepted, and
     * its variant data is used to analyze cases; an explicit case target keeps its own data context.
     */
    let suiteRoot: Extract<AssetVersionV1, { kind: "SUITE" }> | undefined;
    if (snapshot.validationTarget) {
        const root = assets.get(snapshot.validationTarget.versionId);
        if (root?.kind === "SUITE") suiteRoot = root;
    } else {
        const roots = snapshot.assets.filter(
            (a): a is Extract<AssetVersionV1, { kind: "SUITE" }> =>
                a.kind === "SUITE" &&
                new Set(a.document.cases.map((c) => c.versionId)).size === snapshot.entryCaseVersionIds.length &&
                a.document.cases.every((c) => snapshot.entryCaseVersionIds.includes(c.versionId)),
        );
        if (roots.length > 1) fail("AMBIGUOUS_SUITE_ROOT", "/assets");
        else suiteRoot = roots[0];
    }
    /**
     * Pre-collects extraction names inside flows and bounded nested flows, so a standalone library can distinguish
     * local variables not yet defined from variables that a future caller may supply.
     */
    function localDefinitions(list: StepV1[], seen = new Set<string>()): Set<string> {
        const names = new Set(list.flatMap((step) => (step.extract ?? []).map((e) => e.to)));
        if (seen.size >= 5) return names;
        for (const step of list)
            if (step.action === "callFlow" && !seen.has(step.versionId)) {
                const flow = assets.get(step.versionId);
                if (flow?.kind === "FLOW")
                    for (const name of localDefinitions(flow.document.steps, new Set([...seen, step.versionId])))
                        names.add(name);
            }
        return names;
    }
    function sym(type: ValueType): SymbolType {
        return { type };
    }
    /**
     * Infers value types from schema declarations and local references, preserving type unions and required object
     * properties; when no type is written, all candidate types express the uncertainty.
     */
    function schemaSymbol(schema: unknown, root: unknown = schema, seen = new Set<string>()): SymbolType | undefined {
        if (!schema || typeof schema !== "object" || Array.isArray(schema)) return;
        const s = schema as Record<string, unknown>;
        if (typeof s.$ref === "string" && s.$ref.startsWith("#/") && !seen.has(s.$ref)) {
            const resolved = resolvePointer(root as JsonValue, s.$ref.slice(1));
            if (resolved.present) return schemaSymbol(resolved.value, root, new Set([...seen, s.$ref]));
        }
        const types = ["string", "number", "integer", "boolean", "object", "array", "null"];
        const declared = Array.isArray(s.type) ? s.type : typeof s.type === "string" ? [s.type] : types;
        if (!declared.length || declared.some((t) => typeof t !== "string" || !types.includes(t))) return;
        const out: SymbolType = {
            type: declared[0] as ValueType,
            ...(declared.length > 1 ? { alternatives: declared as ValueType[] } : {}),
        };
        if (s.type === "object" && s.properties && typeof s.properties === "object") {
            out.properties = new Map();
            for (const [k, v] of Object.entries(s.properties)) {
                const child = schemaSymbol(v, root, seen);
                if (child) {
                    child.optional = !Array.isArray(s.required) || !s.required.includes(k);
                    out.properties.set(k, child);
                }
            }
        }
        return out;
    }
    /**
     * Merges nested property types of actual dataset values row by row, marking properties present in only some
     * rows as optional so a single-row sample cannot mask missing values in other frozen rows.
     */
    function dataSymbol(values: JsonValue[]): SymbolType {
        const types = [...new Set(values.map(valueType))];
        const result: SymbolType = {
            type: types[0] ?? "null",
            ...(types.length > 1 ? { alternatives: types } : {}),
        };
        if (values.every((v) => v !== null && typeof v === "object" && !Array.isArray(v))) {
            const objects = values as Record<string, JsonValue>[];
            result.properties = new Map();
            for (const key of new Set(objects.flatMap(Object.keys))) {
                const present = objects.filter((v) => Object.hasOwn(v, key));
                const child = dataSymbol(present.map((v) => requireDefined(v[key])));
                child.optional = present.length !== objects.length;
                result.properties.set(key, child);
            }
        }
        return result;
    }
    /**
     * Full placeholders preserve the original type of the symbol path, while embedded text rejects objects,
     * arrays, and null; optional ancestors propagate missing-value risk, and the expected type must accept all
     * candidates.
     * Arrays and objects only recursively check explicit binding values; no expressions are evaluated here, and
     * no runtime variable contents are read.
     */
    function binding(v: unknown, scope: Scope, p: string, expected?: ValueType): SymbolType | undefined {
        if (typeof v === "string") {
            const matches = [
                ...v.matchAll(/\{\{(data|vars)\.([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\}\}/gu),
            ];
            let full: SymbolType | undefined;
            for (const m of matches) {
                const keys = requirePresent(m[2]).split(".");
                const root = requirePresent(keys.shift());
                let found = scope[m[1] as "data" | "vars"].get(root);
                const guarded = m[1] === "vars" && scope.cleanupExtracts?.has(root);
                if (guarded) scope.dependencies?.add(root);
                let optional = found?.optional ?? false;
                for (const k of keys) {
                    found = found?.properties?.get(k);
                    optional ||= found?.optional ?? false;
                }
                if (!found) {
                    if (
                        !scope.library ||
                        (m[1] === "vars" &&
                            scope.localDefinitions?.has(requirePresent(requirePresent(m[2]).split(".")[0])))
                    )
                        fail(m[1] === "vars" ? "VARIABLE_USED_BEFORE_DEFINED" : "UNKNOWN_DATA_BINDING", p, m[0]);
                    continue;
                }
                if (optional && !guarded) fail("POSSIBLY_MISSING_VARIABLE", p, m[0]);
                if (m[0] === v) full = guarded ? { ...found, optional: false } : found;
                else if ((found.alternatives ?? [found.type]).some((t) => ["object", "array", "null"].includes(t)))
                    fail("BINDING_TYPE_MISMATCH", p);
            }
            const result = full ?? sym("string");
            if (expected && !(result.alternatives ?? [result.type]).every((t) => accepts(expected, t)))
                fail("BINDING_TYPE_MISMATCH", p, `Expected ${expected}, got ${result.type}`);
            return result;
        }
        if (Array.isArray(v))
            v.forEach((x, i) => {
                binding(x, scope, `${p}/${i}`);
            });
        const result = sym(valueType(v));
        if (v && typeof v === "object" && !Array.isArray(v)) {
            result.properties = new Map();
            for (const [k, x] of Object.entries(v)) {
                const child = binding(x, scope, `${p}/${pointerKey(k)}`);
                if (child) result.properties.set(k, child);
            }
        }
        if (expected && !(result.alternatives ?? [result.type]).every((t) => accepts(expected, t)))
            fail("BINDING_TYPE_MISMATCH", p);
        return result;
    }
    /**
     * Variable values in fixture input are not yet known here, so only determinable types and structure are
     * checked; subtrees without variables, combined with frozen data rows, are verified at the original schema
     * position.
     * Local references stay under the same schema root; complete constraints that depend on unknown values remain
     * for assembly and the execution side to verify with actual values.
     */
    function fixtureInput(
        input: JsonValue,
        schema: JsonValue,
        data: Record<string, JsonValue>,
        scope: Scope,
        path: string,
    ): void {
        const dynamic = (value: JsonValue): boolean =>
            typeof value === "string"
                ? /\{\{vars\./u.test(value)
                : value !== null && typeof value === "object" && Object.values(value).some(dynamic);
        const schemas = new Ajv2020({ strict: false, allErrors: true });
        addFormats.default(schemas);
        const rootId = "urn:veriq:fixture-input";
        schemas.addSchema(schema as object, rootId);
        const visit = (
            value: JsonValue,
            definition: JsonValue,
            pointer: string,
            p: string,
            seen = new Set<string>(),
        ): void => {
            if (!dynamic(value)) {
                if (!schemas.compile({ $ref: rootId + "#" + pointer })(resolveBinding(value, { data, vars: {} })))
                    fail("FIXTURE_INPUT_INVALID", p);
                return;
            }
            if (definition === false) {
                fail("FIXTURE_INPUT_INVALID", p);
                return;
            }
            if (!definition || typeof definition !== "object" || Array.isArray(definition)) return;
            const expected = schemaSymbol(definition, schema);
            const actual = binding(value, scope, p);
            if (
                expected &&
                actual &&
                !(actual.alternatives ?? [actual.type]).every((t) =>
                    (expected.alternatives ?? [expected.type]).some((e) => accepts(e, t)),
                )
            )
                fail("BINDING_TYPE_MISMATCH", p);
            const ref = definition.$ref;
            if (typeof ref === "string" && ref.startsWith("#/") && !seen.has(ref)) {
                const target = resolvePointer(schema, ref.slice(1));
                if (target.present) visit(value, target.value, ref.slice(1), p, new Set([...seen, ref]));
            }
            if (Array.isArray(definition.allOf))
                definition.allOf.forEach((child, i) => {
                    visit(value, child, `${pointer}/allOf/${i}`, p, seen);
                });
            if (value !== null && typeof value === "object" && !Array.isArray(value)) {
                const properties = definition.properties;
                const declared =
                    properties && typeof properties === "object" && !Array.isArray(properties) ? properties : {};
                /**
                 * Object keys are determined by the input literal structure, so even when some property values still
                 * depend on variables, structural constraints such as required keys, property count, and key names
                 * can be verified immediately.
                 */
                const shape = Object.fromEntries(
                    ["required", "minProperties", "maxProperties", "propertyNames", "dependentRequired"]
                        .filter((k) => Object.hasOwn(definition, k))
                        .map((k) => [
                            k,
                            k === "propertyNames" ? { $ref: rootId + "#" + pointer + "/propertyNames" } : definition[k],
                        ]),
                );
                /**
                 * Whether extra keys are allowed is also affected by schema property matching; this is delegated to
                 * the schema validator here, and each matched property value constraint is verified in the subsequent
                 * recursion.
                 */
                const patterns = definition.patternProperties;
                const patternKeys =
                    patterns && typeof patterns === "object" && !Array.isArray(patterns) ? Object.keys(patterns) : [];
                if (
                    !schemas.compile({
                        ...shape,
                        type: "object",
                        properties: Object.fromEntries(Object.keys(declared).map((k) => [k, true])),
                        patternProperties: Object.fromEntries(patternKeys.map((k) => [k, true])),
                        ...(definition.additionalProperties === false ? { additionalProperties: false } : {}),
                    })(value)
                )
                    fail("FIXTURE_INPUT_INVALID", p);
                for (const [key, child] of Object.entries(value)) {
                    if (Object.hasOwn(declared, key))
                        visit(
                            child,
                            requireDefined(declared[key]),
                            `${pointer}/properties/${pointerKey(key)}`,
                            `${p}/${pointerKey(key)}`,
                        );
                    for (const pattern of patternKeys)
                        if (new RegExp(pattern, "u").test(key))
                            visit(
                                child,
                                requireDefined((patterns as Record<string, JsonValue>)[pattern]),
                                `${pointer}/patternProperties/${pointerKey(pattern)}`,
                                `${p}/${pointerKey(key)}`,
                            );
                    if (
                        !Object.hasOwn(declared, key) &&
                        !patternKeys.some((pattern) => new RegExp(pattern, "u").test(key)) &&
                        typeof definition.additionalProperties === "object"
                    )
                        visit(
                            child,
                            requirePresent(definition.additionalProperties),
                            `${pointer}/additionalProperties`,
                            `${p}/${pointerKey(key)}`,
                        );
                }
            } else if (Array.isArray(value)) {
                const shape = Object.fromEntries(
                    ["minItems", "maxItems"].filter((k) => Object.hasOwn(definition, k)).map((k) => [k, definition[k]]),
                );
                if (!schemas.compile({ type: "array", ...shape })(value)) fail("FIXTURE_INPUT_INVALID", p);
                value.forEach((child, i) => {
                    const prefix = definition.prefixItems;
                    if (Array.isArray(prefix) && i < prefix.length)
                        visit(child, requireDefined(prefix[i]), `${pointer}/prefixItems/${i}`, `${p}/${i}`);
                    else if (definition.items !== undefined)
                        visit(child, definition.items, `${pointer}/items`, `${p}/${i}`);
                });
            }
        };
        visit(input, schema, "", path);
    }
    /**
     * Parameter arguments are checked in the caller's current scope, then only the data name table is copied and
     * declared parameters are overridden, preserving the pre-call variable table and shared budget.
     */
    function params(
        declared: ParameterTypes | undefined,
        supplied: Record<string, JsonValue> | undefined,
        scope: Scope,
        p: string,
    ): Scope {
        const data = new Map(scope.data);
        for (const [key, type] of Object.entries(declared ?? {})) {
            if (!Object.hasOwn(supplied ?? {}, key)) fail("MISSING_PARAMETER", p, key);
            else {
                const found = binding(requirePresent(supplied)[key], scope, p + "/" + pointerKey(key), type);
                data.set(key, found ?? sym(type));
            }
        }
        for (const key of Object.keys(supplied ?? {}))
            if (!Object.hasOwn(declared ?? {}, key)) fail("UNKNOWN_PARAMETER", p, key);
        return { ...scope, data };
    }
    function checkJsonSchema(schema: unknown, path: string): void {
        try {
            jsonSchemas.compile(schema as object);
        } catch (error) {
            fail("INVALID_JSON_SCHEMA", path, String(error));
        }
    }
    /**
     * Target keys are first constrained by the visible set of the fixed catalog, then the dynamic record keys and
     * role names of that element and its ancestor scopes are verified to resolve to strings.
     */
    function target(key: string, scope: Scope, p: string): void {
        if (scope.catalog && !scope.catalog.has(key)) fail("UNKNOWN_ELEMENT", p);
        for (const v of scope.locatorBindings?.get(key) ?? []) binding(v, scope, p, "string");
    }
    function source(source: string, observers: Set<string>, p: string) {
        if (source !== "page" && !observers.has(source.slice(source.indexOf(":") + 1)))
            fail("UNKNOWN_OBSERVER", p, source);
    }
    /**
     * Template expansion preserves the argument stack from outer to inner layers and the leaf source path, so the
     * execution side can restore the assertion data scope; template warning severity propagates to leaves.
     * The recursion stack separately limits template cycles and five-level depth, and all invocations and leaves
     * consume the same assertion budget before being visited.
     */
    function assertions(
        list: AssertionV1[],
        owner: string,
        scope: Scope,
        observers: Set<string>,
        p: string,
        stack: string[] = [],
        bindings: Record<string, JsonValue>[] = [],
    ): CompiledAssertion[] {
        scope = {
            ...scope,
            assertionBudget: scope.assertionBudget ?? { count: 0 },
        };
        unique(
            list.map((a) => a.id),
            p,
        );
        const result: CompiledAssertion[] = [];
        for (const [i, a] of list.entries()) {
            const path = `${p}/${i}`;
            if (requirePresent(scope.assertionBudget).count++ >= MAX_EXPANDED_ASSERTIONS) {
                if (requirePresent(scope.assertionBudget).count === MAX_EXPANDED_ASSERTIONS + 1)
                    fail(
                        "EXPANDED_ASSERTION_LIMIT",
                        path,
                        `At most ${MAX_EXPANDED_ASSERTIONS} expanded assertion nodes per case/library`,
                    );
                break;
            }
            if (a.type === "template") {
                const t = ref(owner, a.versionId, "ASSERTION_TEMPLATE", path + "/versionId");
                if (stack.includes(a.versionId)) {
                    fail("TEMPLATE_CYCLE", path);
                    continue;
                }
                if (stack.length >= 5) {
                    fail("TEMPLATE_DEPTH_LIMIT", path);
                    continue;
                }
                if (t?.kind === "ASSERTION_TEMPLATE")
                    result.push(
                        ...assertions(
                            t.document.assertions,
                            t.versionId,
                            params(t.document.parameters, a.parameters, scope, path),
                            observers,
                            path + "/template",
                            [...stack, a.versionId],
                            [...bindings, a.parameters ?? {}],
                        ).map((x) => ({
                            ...x,
                            assertion: {
                                ...x.assertion,
                                severity: a.severity === "WARN" ? "WARN" : x.assertion.severity,
                            },
                        })),
                    );
                continue;
            }
            if ("source" in a && !scope.externalObservers) source(a.source, observers, path + "/source");
            if ("pageKey" in a && a.pageKey && !scope.pages?.has(a.pageKey) && !scope.library)
                fail("UNKNOWN_PAGE_KEY", path + "/pageKey");
            if ("target" in a) target(a.target, scope, path + "/target");
            if (a.type === "responseSchema") checkJsonSchema(a.expected, path + "/expected");
            if ("expected" in a && a.type !== "responseSchema") {
                const field = a.type === "responseField" || a.type === "requestField" ? a : undefined;
                const candidates = field?.operator === "in" && Array.isArray(a.expected) ? a.expected : undefined;
                for (const [index, value] of (candidates ?? [a.expected]).entries()) {
                    const at = path + "/expected" + (candidates ? "/" + index : "");
                    const expected = binding(
                        value,
                        scope,
                        at,
                        (a.type === "ui" && ["textEquals", "textContains", "valueEquals"].includes(a.operator)) ||
                            a.type === "url"
                            ? "string"
                            : undefined,
                    );
                    const observed = expected && scope.observedFields?.get(expected);
                    if (field && observed?.source === field.source && observed.pointer === field.pointer)
                        fail("SELF_REFERENTIAL_EXPECTED", at);
                }
            }
            if ("datasetExpected" in a) {
                const q = a.datasetExpected;
                const at = path + "/datasetExpected";
                const dataset = scope.datasets?.get(q.alias);
                if (!dataset && !scope.library) fail("UNKNOWN_DATASET_ALIAS", at + "/alias");
                const argument = q.op === "filter" ? "equals" : q.op === "children" ? "parentKey" : "key";
                const input = binding(
                    q.op === "filter" ? q.equals : q.op === "children" ? q.parentKey : q.key,
                    scope,
                    at + "/" + argument,
                );
                const argumentTypes = input?.alternatives ?? (input ? [input.type] : []);
                if (
                    q.op !== "filter" &&
                    argumentTypes.some((t) => t !== "string" && !(q.op === "children" && t === "null"))
                )
                    fail("DATASET_KEY_TYPE", at + "/" + argument);
                if (dataset) {
                    const http =
                        dataset.schemaVersion === "2.0" && dataset.source.kind === "HTTP" ? dataset.source : undefined;
                    params(http?.parameters, q.parameters, scope, at + "/parameters");
                    const fields = dataset.schemaVersion === "1.0" ? dataset.columns : dataset.fields;
                    const types = (field: string, key: string): ValueType[] => {
                        if (!Object.hasOwn(fields, field)) {
                            fail("UNKNOWN_DATASET_FIELD", at + "/" + key);
                            return [];
                        }
                        return datasetFieldTypes(requirePresent(fields[field]));
                    };
                    let output: ValueType[] = ["array"];
                    if (q.op === "filter") {
                        const match = types(q.field, "field");
                        types(q.select, "select");
                        if (!argumentTypes.every((t) => match.some((m) => accepts(m, t))))
                            fail("DATASET_FILTER_TYPE", at);
                    } else if (q.op === "field") output = types(q.field, "field");
                    else if (q.op === "contains") output = ["boolean"];
                    else if (dataset.schemaVersion === "1.0" || dataset.shape !== "TREE")
                        fail("DATASET_TREE_REQUIRED", at);
                    const accepted = assertionExpectedTypes(a);
                    if (!output.every((t) => accepted.some((e) => accepts(e, t)))) fail("DATASET_EXPECTED_TYPE", at);
                }
            }
            if (a.type === "eventually") binding(a.query, scope, path + "/query");
            result.push({
                assertion: { ...a, id: wireId(path) },
                sourceId: a.id,
                sourcePath: path,
                parameters: bindings,
            });
        }
        return result;
    }
    /**
     * Step expansion keeps a wrapper node and sub-plan for each flow invocation, and call boundaries also consume
     * the five-hundred-step budget; flow cycles and five-level depth are checked separately.
     * Pre-assertions are analyzed first, flow child steps then share the variable table, the current step's
     * extractions are added to the symbol table, and post-assertions are analyzed last.
     */
    function steps(
        list: StepV1[],
        owner: string,
        scope: Scope,
        p: string,
        stack: string[],
        budget: {
            count: number;
        },
        write: boolean,
    ): CompiledStep[] {
        scope = {
            ...scope,
            assertionBudget: scope.assertionBudget ?? { count: 0 },
            pages: scope.pages ?? new Set(),
        };
        unique(
            list.map((s) => s.id),
            p,
        );
        const out: CompiledStep[] = [];
        for (const [i, s] of list.entries()) {
            if (scope.cleanupExtracts) scope.dependencies = new Set();
            const path = `${p}/${i}`;
            if (++budget.count > 500) {
                fail(
                    "EXPANDED_STEP_LIMIT",
                    path,
                    `Expanded step count ${budget.count} exceeds 500 including callFlow boundaries`,
                );
                break;
            }
            /**
             * Only network observers can serve as request or response sources, and event listeners are checked for
             * duplicate names alongside them; pre-assertions use an empty set of not-yet-registered observers.
             */
            const obs = new Set((s.observers ?? []).filter((o) => "method" in o).map((o) => o.id));
            unique([...(s.observers ?? []).map((o) => o.id)], path + "/observers");
            const before = assertions(s.beforeAssertions ?? [], owner, scope, new Set(), path + "/beforeAssertions");
            /**
             * The page selected by an action must have been declared earlier; new page listener names from the
             * current step are then added to the scope for its post-assertions and later steps to reference.
             */
            if (s.pageKey && !scope.pages?.has(s.pageKey) && !scope.library)
                fail("UNKNOWN_PAGE_KEY", path + "/pageKey");
            for (const o of s.observers ?? [])
                if ("kind" in o && o.kind === "newPage" && typeof o.pageKey === "string") {
                    if (requirePresent(scope.pages).has(o.pageKey)) fail("DUPLICATE_PAGE_KEY", path + "/observers");
                    requirePresent(scope.pages).add(o.pageKey);
                }
            if ("target" in s) target(s.target, scope, path + "/target");
            for (const k of ["path", "value", "body", "query"] as const)
                if (k in s)
                    binding(
                        (s as unknown as Record<string, unknown>)[k],
                        scope,
                        path + "/" + k,
                        k === "value" &&
                            (s.action === "fill" ||
                                s.action === "press" ||
                                (s.action === "selectOption" && typeof s.value === "string"))
                            ? "string"
                            : undefined,
                    );
            if (s.action === "apiRequest")
                for (const [name, value] of Object.entries(s.headers ?? {}))
                    binding(value, scope, path + "/headers/" + pointerKey(name), "string");
            if (s.action === "selectOption" && Array.isArray(s.value))
                s.value.forEach((v, i) => {
                    binding(v, scope, path + "/value/" + i, "string");
                });
            for (const o of s.observers ?? [])
                for (const k of ["path", "bodyMatch", "queryMatch", "message", "promptText"] as const)
                    if (k in o)
                        binding(
                            (o as unknown as Record<string, unknown>)[k],
                            scope,
                            path + "/observers/" + o.id + "/" + k,
                            k === "message" || k === "promptText" ? "string" : undefined,
                        );
            let children: CompiledStep[] | undefined;
            if (s.action === "callFlow") {
                const f = ref(owner, s.versionId, "FLOW", path + "/versionId");
                if (stack.includes(s.versionId)) fail("FLOW_CYCLE", path);
                else if (stack.length >= 5) fail("FLOW_DEPTH_LIMIT", path);
                else if (f?.kind === "FLOW")
                    children = steps(
                        f.document.steps,
                        f.versionId,
                        {
                            ...params(f.document.parameters, s.parameters, scope, path + "/parameters"),
                            pages: new Set(scope.pages),
                        },
                        path + "/flow",
                        [...stack, s.versionId],
                        budget,
                        write,
                    );
            }
            /**
             * Extractions inside a flow are already visible to later analysis through the shared variable table;
             * wrapper-step extractions are registered after the child flow and marked as possibly missing according
             * to the required declaration.
             * The currently expanded step exposes only its own extraction symbols to post-assertions; complete
             * template arguments reuse the same symbol, while literals or inner overrides create a separate symbol.
             */
            const observedFields = new Map<SymbolType, { source: string; pointer: string }>();
            for (const [j, e] of (s.extract ?? []).entries()) {
                source(e.source, obs, path + "/extract/" + j);
                if (scope.vars.has(e.to)) fail("DUPLICATE_VARIABLE", path + "/extract/" + j, e.to);
                const symbol = { type: e.valueType, optional: !e.required };
                scope.vars.set(e.to, symbol);
                observedFields.set(symbol, e);
            }
            const after = assertions(
                s.afterAssertions ?? [],
                owner,
                { ...scope, observedFields },
                obs,
                path + "/afterAssertions",
            );
            /**
             * A critical step in a write case must have a non-warning response-field business assertion, allowing
             * equality, set membership, or containment operations; status-code or UI assertions do not satisfy this.
             */
            if (
                write &&
                s.critical &&
                !after.some(
                    (a) =>
                        a.assertion.type === "responseField" &&
                        ["equals", "in", "contains"].includes(a.assertion.operator) &&
                        a.assertion.severity !== "WARN",
                )
            )
                fail("MISSING_BUSINESS_ASSERTION", path);
            /**
             * Post-assertions are split by whether they depend on variables new in this step; the argument stack,
             * expected values, queries, and inherited catalog bindings all participate in the check, while response
             * schema content stays literal.
             * Independent items go into responseAssertions, where the execution side validates the response before
             * extraction; dependent items go into after, executed after extraction assignment.
             */
            const extracts = new Set((s.extract ?? []).map((e) => e.to));
            const usesExtract = (value: unknown): boolean =>
                typeof value === "string"
                    ? [...value.matchAll(/\{\{vars\.([A-Za-z_][A-Za-z0-9_]*)/gu)].some((m) =>
                          extracts.has(requirePresent(m[1])),
                      )
                    : Array.isArray(value)
                      ? value.some(usesExtract)
                      : !!value && typeof value === "object" && Object.values(value).some(usesExtract);
            const dependent = (a: CompiledAssertion): boolean =>
                usesExtract(a.parameters) ||
                ("datasetExpected" in a.assertion && usesExtract(a.assertion.datasetExpected)) ||
                (a.assertion.type !== "responseSchema" &&
                    "expected" in a.assertion &&
                    usesExtract(a.assertion.expected)) ||
                (a.assertion.type === "eventually" && usesExtract(a.assertion.query)) ||
                ("target" in a.assertion && usesExtract(scope.locatorBindings?.get(a.assertion.target) ?? []));
            /**
             * The action payload removes the original assertion lists to avoid duplicate execution; step and
             * assertion wire identifiers are both derived from the expansion path, preserving the original
             * identifiers for report mapping.
             */
            const { beforeAssertions: _before, afterAssertions: _after, ...action } = s;
            out.push({
                step: { ...action, id: wireId(path) },
                ...(scope.dependencies?.size ? { requiredVariables: [...scope.dependencies] } : {}),
                sourceId: s.id,
                sourcePath: path,
                before,
                responseAssertions: after.filter((a) => !dependent(a)),
                after: after.filter(dependent),
                ...(children ? { children } : {}),
            });
            // A skipped cleanup action cannot supply its own outputs to later cleanup steps.
            for (const name of extracts) scope.cleanupExtracts?.add(name);
        }
        return out;
    }
    for (const a of snapshot.assets) {
        const p = requirePresent(paths.get(a.versionId)) + "/document";
        if (a.kind === "CASE") {
            const d = a.document;
            const c = ref(a.versionId, d.catalogVersionId, "ELEMENT_CATALOG", p + "/catalogVersionId");
            /**
             * The same case may be overridden by a suite into multiple data contexts, and each valid dataset
             * re-analyzes types and variables; only the first case plan is ultimately kept.
             */
            const variants = suiteRoot?.document.cases.filter((c) => c.versionId === a.versionId);
            if (d.datasetVersionId) {
                const inputPath = p + "/datasetVersionId";
                const dataset = ref(a.versionId, d.datasetVersionId, "DATASET", inputPath);
                if (!variants?.length || variants.some((variant) => !variant.datasetVersionId))
                    checkMatrixDataset(dataset, inputPath);
            }
            const named = new Map<string, DatasetDocument>();
            for (const [alias, id] of Object.entries(d.datasetBindings ?? {})) {
                const version = ref(a.versionId, id, "DATASET", p + "/datasetBindings/" + pointerKey(alias));
                if (version?.kind === "DATASET") named.set(alias, version.document);
            }
            const datasets = variants?.length
                ? [...new Set(variants.map((c) => c.datasetVersionId ?? d.datasetVersionId))]
                : [d.datasetVersionId];
            let compiled: CompiledCase | undefined;
            for (const datasetVersionId of datasets) {
                const scope: Scope = {
                    datasets: named,
                    data: new Map(),
                    vars: attemptSymbols(),
                    ...(c?.kind === "ELEMENT_CATALOG"
                        ? { catalog: new Set(c.document.elements.map((e) => e.key)) }
                        : {}),
                };
                for (const [key, type] of Object.entries(d.initialVariables ?? {})) {
                    if (isAttemptVariable(key))
                        fail("DUPLICATE_VARIABLE", p + "/initialVariables/" + pointerKey(key), key);
                    else scope.vars.set(key, { type });
                }
                if (c?.kind === "ELEMENT_CATALOG") {
                    scope.locatorBindings = new Map();
                    const elements = new Map(c.document.elements.map((e) => [e.key, e]));
                    for (const e of c.document.elements) {
                        const values: unknown[] = [];
                        const seen = new Set<string>();
                        let current: typeof e | undefined = e;
                        while (current && !seen.has(current.key)) {
                            seen.add(current.key);
                            if (current.recordKey) values.push(current.recordKey);
                            if (current.locator.by === "role" && current.locator.name)
                                values.push(current.locator.name);
                            if (
                                ["text", "label", "placeholder"].includes(current.locator.by) &&
                                "value" in current.locator
                            )
                                values.push(current.locator.value);
                            current = current.scope ? elements.get(current.scope) : undefined;
                        }
                        scope.locatorBindings.set(e.key, values);
                    }
                }
                const selected = datasetVersionId ? assets.get(datasetVersionId) : undefined;
                const dataset = selected?.kind === "DATASET" ? selected.document : undefined;
                const rows =
                    dataset?.schemaVersion === "1.0"
                        ? dataset.rows
                        : dataset?.source.kind === "STATIC"
                          ? dataset.source.rows
                          : undefined;
                if (dataset?.schemaVersion === "1.0") {
                    for (const [key, type] of Object.entries(dataset.columns)) {
                        const present = dataset.rows.filter((row) => Object.hasOwn(row.values, key));
                        scope.data.set(key, {
                            ...dataSymbol(present.map((row) => requireDefined(row.values[key]))),
                            type,
                        });
                    }
                } else if (dataset?.source.kind === "STATIC") {
                    /**
                     * Frozen rows determine possible values in the matrix: a missing field makes the binding possibly
                     * missing, an explicit null remains a union member, and the declared type still constrains values.
                     * Columns are collected by actual value to avoid repeatedly scanning the entire row array for
                     * many sparse fields.
                     */
                    const columns = new Map<string, JsonValue[]>();
                    for (const row of dataset.source.rows)
                        for (const [key, value] of Object.entries(row.values)) {
                            const column = columns.get(key);
                            if (column) column.push(value);
                            else columns.set(key, [value]);
                        }
                    for (const [key, field] of Object.entries(dataset.fields)) {
                        const values = columns.get(key) ?? [];
                        scope.data.set(key, {
                            ...dataSymbol(values),
                            type: field.type,
                            optional: values.length !== dataset.source.rows.length,
                            ...(values.includes(null) ? { alternatives: [field.type, "null"] } : {}),
                        });
                    }
                }
                /**
                 * Fixture input may use only data rows and declared initial variables; check the input first before
                 * introducing output properties; the output schema must declare a single object type.
                 */
                if (d.fixtureVersionId) {
                    const f = ref(a.versionId, d.fixtureVersionId, "FIXTURE", p + "/fixtureVersionId");
                    if (f?.kind === "FIXTURE") {
                        binding(d.fixtureInput ?? {}, scope, p + "/fixtureInput");
                        try {
                            const values = rows?.map((row) => row.values) ?? [{}];
                            for (const data of values)
                                fixtureInput(
                                    d.fixtureInput ?? {},
                                    f.document.inputSchema,
                                    data,
                                    scope,
                                    p + "/fixtureInput",
                                );
                        } catch {
                            fail("FIXTURE_INPUT_INVALID", p + "/fixtureInput");
                        }
                        const declared = schemaSymbol(f.document.outputSchema);
                        if (declared?.type !== "object" || declared.alternatives)
                            fail("FIXTURE_OUTPUT_DECLARATIONS_REQUIRED", p);
                        else
                            for (const [key, symbol] of declared.properties ?? []) {
                                if (isAttemptVariable(key)) continue;
                                if (scope.vars.has(key))
                                    fail(
                                        "DUPLICATE_VARIABLE",
                                        p + "/initialVariables/" + pointerKey(key),
                                        "Initial variable collides with fixture output: " + key,
                                    );
                                else scope.vars.set(key, symbol);
                            }
                    }
                }
                const budget = { count: 0 };
                scope.assertionBudget = { count: 0 };
                scope.pages = new Set();
                const initialNames = new Set(scope.vars.keys());
                const write = d.kind === "WRITE";
                const prepare = steps(
                    d.lifecycle?.prepare ?? [],
                    a.versionId,
                    scope,
                    p + "/lifecycle/prepare",
                    [],
                    budget,
                    write,
                );
                const expanded = steps(d.steps, a.versionId, scope, p + "/steps", [], budget, write);
                // A failure or cancellation may interrupt even a required extraction.
                const cleanupExtracts = new Set([...scope.vars.keys()].filter((key) => !initialNames.has(key)));
                const cleanupVars = new Map(scope.vars);
                for (const name of cleanupExtracts)
                    cleanupVars.set(name, { ...requirePresent(scope.vars.get(name)), optional: true });
                const conditions = d.lifecycle?.cleanup ?? [];
                unique(
                    conditions.map((branch) => branch.on),
                    p + "/lifecycle/cleanup",
                );
                const cleanup = conditions.map(({ on, steps: list }, index) => ({
                    on,
                    steps: steps(
                        list,
                        a.versionId,
                        {
                            ...scope,
                            cleanupExtracts: new Set(cleanupExtracts),
                            vars: new Map(cleanupVars),
                            pages: new Set(),
                        },
                        p + "/lifecycle/cleanup/" + index + "/steps",
                        [],
                        budget,
                        write,
                    ),
                }));
                /**
                 * Persistence checkpoints are located at the top level, and nested critical writes are folded into
                 * wrapper-step ordering; a checkpoint must not precede the last write, and the same position must
                 * contain the final query.
                 * Valid evidence requires a non-warning assertion: a UI check after navigation or reload, a response
                 * field of a GET request, or a contract-limited eventual-consistency query.
                 */
                if (d.kind === "WRITE") {
                    const index = d.steps.findIndex((s) => s.id === d.persistenceCheckpointStepId);
                    const checkpoint = expanded[index];
                    const critical = (s: CompiledStep): boolean => !!s.step.critical || !!s.children?.some(critical);
                    const lastWrite = expanded.reduce((last, s, i) => (critical(s) ? i : last), -1);
                    const observed =
                        checkpoint &&
                        [...checkpoint.responseAssertions, ...checkpoint.after].some(
                            (x) =>
                                x.assertion.severity !== "WARN" &&
                                (x.assertion.type === "eventually" ||
                                    (["reload", "goto"].includes(checkpoint.step.action) &&
                                        x.assertion.type === "ui") ||
                                    (checkpoint.step.action === "apiRequest" &&
                                        checkpoint.step.method === "GET" &&
                                        x.assertion.type === "responseField")),
                        );
                    if (
                        index < 0 ||
                        index < lastWrite ||
                        (index === lastWrite &&
                            !(
                                checkpoint &&
                                [...checkpoint.responseAssertions, ...checkpoint.after].some(
                                    (x) => x.assertion.type === "eventually" && x.assertion.severity !== "WARN",
                                )
                            )) ||
                        !observed
                    )
                        fail("MISSING_PERSISTENCE_CHECKPOINT", p + "/persistenceCheckpointStepId");
                }
                const checkpoint = expanded.find(
                    (_, i) => requirePresent(d.steps[i]).id === d.persistenceCheckpointStepId,
                );
                compiled ??= {
                    caseVersionId: a.versionId,
                    document: d,
                    steps: expanded,
                    ...(prepare.length ? { prepare } : {}),
                    ...(cleanup.length ? { cleanup } : {}),
                    ...(checkpoint ? { persistenceCheckpointStepId: checkpoint.step.id } : {}),
                };
            }
            if (compiled) cases.push(compiled);
        } else if (a.kind === "DATASET") {
            // Only legacy row diagnostics may stop when earlier errors fill
            // the editor's display budget. Still check every dependency.
            const remaining =
                a.document.schemaVersion === "1.0" && legacyDiagnosticLimit !== undefined
                    ? legacyDiagnosticLimit - issues.length
                    : Infinity;
            if (remaining > 0) for (const issue of validateDataset(a.document, p, remaining)) issues.push(issue);
            // Published HTTP datasets pin their environment in the version
            // closure. Standalone authoring snapshots can omit that inventory.
            if (a.document.schemaVersion === "2.0" && a.document.source.kind === "HTTP") {
                const environment = a.document.source.environmentVersionId;
                if (environment && assets.get(environment)?.kind === "ENVIRONMENT")
                    ref(a.versionId, environment, "ENVIRONMENT", p + "/source/environmentVersionId");
            }
        } else if (a.kind === "ELEMENT_CATALOG") {
            const entries = new Map(a.document.elements.map((e) => [e.key, e]));
            unique(
                a.document.elements.map((e) => e.key),
                p + "/elements",
            );
            for (const e of a.document.elements) {
                if ((e.locator.by === "css" || e.locator.by === "xpath") && !isStaticLocatorSelector(e.locator.value))
                    fail("INVALID_LOCATOR", p + "/elements");
                const seen = new Set<string>();
                let cursor: typeof e | undefined = e;
                while (cursor?.scope) {
                    if (seen.has(cursor.key)) {
                        fail("CATALOG_SCOPE_CYCLE", p);
                        break;
                    }
                    seen.add(cursor.key);
                    if (!entries.has(cursor.scope)) fail("UNKNOWN_ELEMENT", p, cursor.scope);
                    cursor = entries.get(cursor.scope);
                }
            }
        } else if (a.kind === "FLOW") {
            /**
             * A standalone flow builds data symbols from declared parameters, while the catalog and non-local
             * variables may come from the caller; when a concrete case expands, it is validated again against the
             * actual invocation context.
             */
            const scope: Scope = {
                data: new Map(Object.entries(a.document.parameters ?? {}).map(([k, v]) => [k, sym(v)])),
                vars: attemptSymbols(),
                library: true,
                localDefinitions: localDefinitions(a.document.steps, new Set([a.versionId])),
            };
            steps(a.document.steps, a.versionId, scope, p + "/steps", [a.versionId], { count: 0 }, false);
        } else if (a.kind === "ASSERTION_TEMPLATE") {
            assertions(
                a.document.assertions,
                a.versionId,
                {
                    data: new Map(Object.entries(a.document.parameters ?? {}).map(([k, v]) => [k, sym(v)])),
                    vars: attemptSymbols(),
                    library: true,
                    externalObservers: true,
                },
                new Set(
                    a.document.assertions.flatMap((x) =>
                        "source" in x ? [x.source.slice(x.source.indexOf(":") + 1)] : [],
                    ),
                ),
                p + "/assertions",
                [a.versionId],
            );
        } else if (a.kind === "SUITE") {
            for (const [index, c] of a.document.cases.entries()) {
                ref(a.versionId, c.versionId, "CASE", p + "/cases");
                if (c.datasetVersionId) {
                    const dataset = ref(a.versionId, c.datasetVersionId, "DATASET", p + "/cases");
                    checkMatrixDataset(dataset, `${p}/cases/${index}/datasetVersionId`);
                }
            }
        } else if (a.kind === "ENVIRONMENT") {
            unique(
                a.document.roles.map((r) => r.roleKey),
                p + "/roles",
            );
            const allowed = new Set(a.document.allowedOrigins);
            for (const origin of allowed)
                if (!validOriginRule(origin)) fail("INVALID_ALLOWED_ORIGIN", p + "/allowedOrigins");
            for (const base of [a.document.baseURL, a.document.apiBaseURL, a.document.fixtureBaseURL].filter(
                (v): v is string => !!v,
            ))
                if (!isAllowedOrigin(allowed, new URL(base).origin)) fail("UNAUTHORIZED_ORIGIN", p);
            for (const role of a.document.roles) {
                const config = snapshot.authAdapters?.find(
                    (item) => item.versionId === role.authAdapterVersionId,
                )?.configuration;
                if (
                    config?.kind === "BROWSER_SSO" &&
                    (!isAllowedOrigin(allowed, config.idpOrigin) ||
                        (config.callbackOrigin && !isAllowedOrigin(allowed, config.callbackOrigin)))
                )
                    fail("UNAUTHORIZED_ORIGIN", p + "/allowedOrigins");
            }
            try {
                new Intl.DateTimeFormat(a.document.locale, {
                    timeZone: a.document.timezone,
                });
            } catch {
                fail("INVALID_LOCALE_TIMEZONE", p);
            }
        } else if (a.kind === "FIXTURE") {
            for (const [key, s] of [
                ["inputSchema", a.document.inputSchema],
                ["outputSchema", a.document.outputSchema],
            ] as const) {
                checkJsonSchema(s, p + "/" + key);
                const symbol = schemaSymbol(s);
                if (!symbol) fail("FIXTURE_SCHEMA_TYPE_REQUIRED", p + "/" + key);
                if (key === "outputSchema")
                    for (const name of symbol?.properties?.keys() ?? [])
                        if (isAttemptVariable(name))
                            fail("DUPLICATE_VARIABLE", p + "/outputSchema/properties/" + pointerKey(name), name);
            }
        }
    }
    /**
     * The identity configuration inventory must exactly correspond to the adapter versions declared by the
     * environment, and the owning space and configuration digest are also verified; secrets are not parsed here and
     * external accounts are not checked.
     */
    const expectedAdapters = new Set(
        snapshot.assets.flatMap((a) =>
            a.kind === "ENVIRONMENT"
                ? [...a.document.roles, ...(a.document.fixtureIdentity ? [a.document.fixtureIdentity] : [])].map(
                      (r) => r.authAdapterVersionId,
                  )
                : [],
        ),
    );
    const adapters = snapshot.authAdapters ?? [];
    unique(
        adapters.map((a) => a.versionId),
        "/authAdapters",
    );
    for (const adapter of adapters) {
        if (!expectedAdapters.has(adapter.versionId)) fail("UNRELATED_AUTH_ADAPTER", "/authAdapters");
        if (adapter.workspaceId !== snapshot.workspaceId) fail("AUTH_ADAPTER_WORKSPACE_MISMATCH", "/authAdapters");
        if (sha256(canonicalBytes(adapter.configuration)) !== adapter.contentHash)
            fail("AUTH_ADAPTER_HASH_MISMATCH", "/authAdapters");
    }
    for (const id of expectedAdapters)
        if (!adapters.some((a) => a.versionId === id)) fail("AUTH_ADAPTER_REQUIRED", "/authAdapters");
    /**
     * Traverses registered references from the validation target or the selected case entries and includes the
     * uniquely inferred suite root; assets not reached by any root are reported as excess closure content.
     */
    const reachable = new Set<string>();
    const visit = (id: string) => {
        if (reachable.has(id)) return;
        reachable.add(id);
        for (const dep of edges.get(id) ?? []) visit(dep);
    };
    for (const id of snapshot.validationTarget ? [snapshot.validationTarget.versionId] : snapshot.entryCaseVersionIds)
        visit(id);
    if (!snapshot.validationTarget && suiteRoot) visit(suiteRoot.versionId);
    for (const a of snapshot.assets)
        if (!reachable.has(a.versionId)) fail("UNREACHABLE_ASSET", requirePresent(paths.get(a.versionId)));
    return { issues, cases };
}
/**
 * Callers that only need the issue list use this entry, which directly returns the issues from the full analysis;
 * compilation emission separately takes the same analysis plan and rejects any non-empty issues.
 */
export function validate(snapshot: AssetSnapshotV1): ValidationIssue[] {
    return analyze(snapshot).issues;
}
