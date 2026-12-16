/**
 * Static dataset fixtures are fed into frozen snapshot analysis to confirm that structurally acceptable drafts
 * still pass compile semantic checks, and that standalone libraries and execution matrices have different
 * requirements.
 */
import { requirePresent } from "@veriq/contracts/required";
import type { DatasetV1 } from "@veriq/contracts";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import remote from "../../contracts/fixtures/http-dataset.json" with { type: "json" };
import fixtures from "../../contracts/fixtures/datasets.json" with { type: "json" };
import { safeDiagnostics } from "../src/diagnostics.js";
import { analyze, validateDataset } from "../src/validate.js";
import { asset, id, rehash, snapshot } from "./helpers.js";

/**
 * Rebuilds standalone dataset publishing input with real asset digests and a validation target, so data row
 * diagnostics are not masked by source digest errors or validation errors for a case with no entries.
 */
function diagnostics(document: unknown) {
    const target = asset(1, "DATASET", document);
    return analyze(
        rehash({
            schemaVersion: "1.0",
            workspaceId: id(99),
            engineVersion: "0.1.0",
            sourceHash: "0".repeat(64),
            entryCaseVersionIds: [],
            assets: [target],
            validationTarget: { resourceId: target.resourceId, versionId: target.versionId, revision: 1 },
        }),
    ).issues;
}

test("datasetV2 validates sparse rows and typed values", () => {
    const sparse = structuredClone(requirePresent(fixtures[0]).document);
    const numeric = requirePresent(fixtures[1]);
    const x: Record<string, unknown> = requirePresent(sparse.source.rows[0]).values;
    expect(diagnostics(sparse)).toEqual([]);
    expect(diagnostics(numeric.document)).toEqual([
        expect.objectContaining({ ...numeric.issue, path: "/assets/0/document" + requirePresent(numeric.issue).path }),
    ]);
    Object.assign(x, { label: null });
    expect(diagnostics(sparse)).toEqual([]);
    Object.assign(x, { code: null });
    expect(diagnostics(sparse)).toEqual([
        expect.objectContaining({
            code: "DATASET_FIELD_NULL_FORBIDDEN",
            path: "/assets/0/document/source/rows/0/values/code",
        }),
    ]);
    delete x.code;
    expect(diagnostics(sparse)).toEqual([
        expect.objectContaining({
            code: "DATASET_REQUIRED_FIELD_MISSING",
            path: "/assets/0/document/source/rows/0/values/code",
        }),
    ]);
});

test("tree rejects unresolved and cyclic parent links", () => {
    for (const { document, issue } of fixtures.slice(2, 4)) {
        expect(diagnostics(document)).toEqual([
            expect.objectContaining({ ...issue, path: "/assets/0/document" + requirePresent(issue).path }),
        ]);
    }
});

test("legacy dataset validates with its original shape and semantics", () => {
    const sample = JSON.parse(
        readFileSync(new URL("../../../fixtures/sample-workspace/assets/dataset.json", import.meta.url), "utf8"),
    );
    expect(diagnostics(sample.document)).toEqual([]);
});

test("empty static dataset validates on its own", () => {
    expect(diagnostics(requirePresent(fixtures.at(-1)).document)).toEqual([]);
});

test("tree validates one hundred levels and rejects a deeper child", () => {
    const rows = Array.from({ length: 101 }, (_, i) => ({
        key: `node_${i}`,
        values: {},
        parentKey: i === 0 ? null : `node_${i - 1}`,
        order: 0,
    }));
    const document = { ...requirePresent(fixtures[2]).document, source: { kind: "STATIC", rows } };
    expect(diagnostics({ ...document, source: { kind: "STATIC", rows: rows.slice(0, 100) } })).toEqual([]);
    expect(diagnostics(document)).toEqual([
        expect.objectContaining({
            code: "DATASET_TREE_DEPTH_LIMIT",
            path: "/assets/0/document/source/rows/100/parentKey",
        }),
    ]);
});

test("tree rejects duplicate row keys and undeclared value fields", () => {
    const rows = [
        { key: "node", values: {}, parentKey: null, order: 0 },
        { key: "node", values: { "unknown/key": true }, parentKey: null, order: 0 },
    ];
    const document = { ...requirePresent(fixtures[2]).document, source: { kind: "STATIC", rows } };
    expect(diagnostics(document)).toEqual([
        expect.objectContaining({ code: "DATASET_DUPLICATE_ROW_KEY", path: "/assets/0/document/source/rows/1/key" }),
        expect.objectContaining({
            code: "DATASET_UNKNOWN_FIELD",
            path: "/assets/0/document/source/rows/1/values/unknown~1key",
        }),
    ]);
});

test("the suite rejects an empty dataset used as its matrix driver", () => {
    const data = asset(3, "DATASET", requirePresent(fixtures.at(-1)).document);
    const suite = asset(4, "SUITE", { schemaVersion: "1.0", cases: [{ versionId: id(1), datasetVersionId: id(3) }] });
    expect(analyze(snapshot(undefined, [data, suite])).issues).toEqual([
        expect.objectContaining({ code: "DATASET_EMPTY_MATRIX", path: "/assets/3/document/cases/0/datasetVersionId" }),
    ]);
});

test("the case accepts a typed string from its matrix and detects sparse bindings", () => {
    const document = requirePresent(fixtures[0]).document;
    const data = asset(3, "DATASET", document);
    expect(
        analyze(
            snapshot([{ id: "fill", action: "fill", target: "name", value: "{{data.code}}" }], [data], {
                datasetVersionId: id(3),
            }),
        ).issues,
    ).toEqual([]);
    expect(
        analyze(
            snapshot([{ id: "fill", action: "fill", target: "name", value: "{{data.label}}" }], [data], {
                datasetVersionId: id(3),
            }),
        ).issues,
    ).toEqual(expect.arrayContaining([expect.objectContaining({ code: "POSSIBLY_MISSING_VARIABLE" })]));
});

test("published HTTP data defines named assertions and never drives an execution matrix", () => {
    expect(diagnostics(remote)).toEqual([]);
    const reference = asset(3, "DATASET", remote);
    const named = snapshot(
        [
            {
                id: "read",
                action: "apiRequest",
                method: "GET",
                path: "/one",
                observers: [
                    { id: "answer", method: "GET", path: "/one", window: { mode: "UNTIL_ACTION_SETTLED", quietMs: 0 } },
                ],
                afterAssertions: [
                    {
                        id: "match",
                        type: "responseField",
                        source: "response:answer",
                        pointer: "",
                        operator: "equals",
                        severity: "BLOCK",
                        expectedSource: "catalog",
                        datasetExpected: { op: "field", alias: "lookup", key: "one", field: "label" },
                    },
                ],
            },
        ],
        [reference],
        { datasetBindings: { lookup: id(3) } },
    );
    expect(analyze(named).issues).toEqual([]);
    const matrix = snapshot(undefined, [reference], { datasetVersionId: id(3) });
    expect(analyze(matrix).issues.map((issue) => issue.code)).toContain("DATASET_HTTP_MATRIX");
});

test("compiles typed HTTP parameters and rejects a missing or mismatched source argument", () => {
    const source = { ...remote, source: { ...remote.source, parameters: { search: "string" } } };
    const run = (parameters: import("@veriq/contracts").BindingJsonObject) =>
        analyze(
            snapshot(
                [
                    {
                        id: "go",
                        action: "goto",
                        path: "/",
                        afterAssertions: [
                            {
                                id: "a",
                                type: "url",
                                source: "page",
                                operator: "contains",
                                severity: "WARN",
                                expectedSource: "remote",
                                datasetExpected: { op: "field", alias: "r", field: "label", key: "one", parameters },
                            },
                        ],
                    },
                ],
                [asset(3, "DATASET", source)],
                { datasetBindings: { r: id(3) } },
            ),
        ).issues;
    expect(run({ search: "value" })).toEqual([]);
    expect(run({})).toEqual(expect.arrayContaining([expect.objectContaining({ code: "MISSING_PARAMETER" })]));
    expect(run({ search: false }).length).toBeGreaterThan(0);
});

test("HTTP validation includes only the selected environment and still requires its adapter", () => {
    const target = asset(3, "DATASET", remote);
    const environment = {
        schemaVersion: "1.0",
        baseURL: "https://one.test",
        apiBaseURL: "https://one.test",
        allowedOrigins: ["https://one.test"],
        locale: "en-US",
        timezone: "UTC",
        roles: [{ roleKey: "reader", secretRef: "ref", secretVersionId: id(90), authAdapterVersionId: id(91) }],
    };
    const graph = snapshot();
    graph.entryCaseVersionIds = [];
    graph.validationTarget = { resourceId: target.resourceId, versionId: target.versionId, revision: 1 };
    graph.assets = [target, asset(2, "ENVIRONMENT", environment)];
    const codes = () => analyze(rehash(graph)).issues.map((issue) => issue.code);
    expect(codes()).toEqual(["AUTH_ADAPTER_REQUIRED"]);
    graph.assets.push(asset(8, "ENVIRONMENT", environment));
    expect(codes()).toContain("UNREACHABLE_ASSET");
});

function legacy(count: number): DatasetV1 {
    return {
        schemaVersion: "1.0" as const,
        columns: { label: "string" as const },
        rows: [
            { key: "row_0", values: {} },
            ...Array.from({ length: count - 1 }, (_, i) => ({ key: "row_" + (i + 1), values: {} })),
        ],
    };
}

test("managed legacy issues retain original ordering across datasets without skipping other checks", () => {
    for (const count of [11, 12, 13, 15]) {
        const data = asset(3, "DATASET", legacy(count));
        const extra = asset(4, "DATASET", legacy(5));
        const v2 = asset(5, "DATASET", requirePresent(fixtures[1]).document);
        const input = snapshot(undefined, [data, extra, v2]);
        const all = analyze(input).issues;
        const limited = analyze(input, 12).issues;
        expect(all.filter(({ code }) => code === "DATA_TYPE_MISMATCH")).toHaveLength(count + 5);
        expect(limited.filter(({ code }) => code === "DATA_TYPE_MISMATCH")).toHaveLength(12);
        expect(limited.slice(0, 12)).toEqual(all.slice(0, 12));
        expect(safeDiagnostics(limited.slice(0, 12))).toEqual(safeDiagnostics(all.slice(0, 12)));
        expect(limited.some(({ path }) => path.startsWith("/assets/4/document"))).toBe(true);
        expect(limited.at(-1)).toEqual(all.at(-1));
    }
    for (const invalid of [0, NaN, Infinity, -1, 1.5]) expect(() => analyze(snapshot(), invalid)).toThrow(RangeError);
});

test("legacy diagnostics stop touching values at the limit, with duplicate keys first", () => {
    const data = legacy(15);
    requirePresent(data.rows.at(-1)).key = "row_0";
    const first = validateDataset(data).slice(0, 12);
    expect(first[0]?.code).toBe("DUPLICATE_ID");
    Object.defineProperty(requirePresent(data.rows[11]), "values", {
        get() {
            throw new Error("Read past limit");
        },
    });
    expect(validateDataset(data, "", 12)).toEqual(first);
    expect(validateDataset(data, "", 1)).toEqual(first.slice(0, 1));
});

test("an earlier digest error leaves eleven slots for legacy diagnostics", () => {
    const input = snapshot(undefined, [asset(3, "DATASET", legacy(15))]);
    input.sourceHash = "0".repeat(64);
    const managed = analyze(input, 12).issues;
    expect(managed[0]?.code).toBe("SOURCE_HASH_MISMATCH");
    expect(managed.filter(({ code }) => code === "DATA_TYPE_MISMATCH")).toHaveLength(11);
    expect(managed.slice(0, 12)).toEqual(analyze(input).issues.slice(0, 12));
});
