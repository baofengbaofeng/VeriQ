/**
 * Run semantic validation separately from the schema gate. A structurally
 * valid row can still break the data used by a compiled case. Keep the
 * diagnostic location relative to the original frozen snapshot throughout.
 */
import { expect, it } from "vitest";
import { datasetFieldTypes, validateDataset } from "../src/dataset.js";
import type { DatasetDocument, DatasetHttpSource, DatasetV1, DatasetV2 } from "../src/types.generated.js";
import fixtures from "../fixtures/datasets.json" with { type: "json" };

for (const sample of fixtures) {
    if (sample.invalidStructure) continue;
    it("preserves the shared dataset diagnostic for " + sample.name, () => {
        const frozen = structuredClone(sample.document);
        const issues = validateDataset(frozen as DatasetDocument, "/assets/2/document");
        expect(issues.map(({ code, path }) => ({ code, path }))).toEqual(
            sample.issue ? [{ code: sample.issue.code, path: "/assets/2/document" + sample.issue.path }] : [],
        );
        expect(frozen).toEqual(sample.document);
    });
}

it("keeps legacy key errors ahead of field diagnostics even when the caller caps the result", () => {
    const legacy: DatasetV1 = {
        schemaVersion: "1.0",
        columns: { amount: "number", code: "string" },
        rows: [
            { key: "one", values: { amount: 1, code: "A" } },
            { key: "one", values: { amount: "1", extra: false } },
        ],
    };
    const all = validateDataset(legacy);
    expect(all.map(({ code, path }) => [code, path])).toEqual([
        ["DUPLICATE_ID", "/rows"],
        ["DATA_TYPE_MISMATCH", "/rows/1/values/amount"],
        ["DATA_TYPE_MISMATCH", "/rows/1/values/code"],
        ["UNKNOWN_DATA_COLUMN", "/rows/1/values/extra"],
    ]);
    for (const limit of [1, 2, 3, 4]) expect(validateDataset(legacy, "", limit)).toEqual(all.slice(0, limit));
    for (const invalid of [0, -1, NaN]) expect(() => validateDataset(legacy, "", invalid)).toThrow(RangeError);
});

const field = { type: "integer", required: true, nullable: false } as const;
const label = { type: "string", required: false, nullable: true } as const;

it("distinguishes a missing column from explicit null and rejects inherited field names", () => {
    expect(datasetFieldTypes("number")).toEqual(["number"]);
    expect(datasetFieldTypes(field)).toEqual(["integer"]);
    expect(datasetFieldTypes(label)).toEqual(["string", "null"]);
    const sample: DatasetV2 = {
        schemaVersion: "2.0",
        shape: "TABLE",
        fields: { count: field, label },
        source: {
            kind: "STATIC",
            rows: [
                { key: "one", values: { count: 1, label: null } },
                { key: "two", values: { count: null } },
                { key: "two", values: { toString: 0, "bad~/key": false } },
                { key: "three", values: { count: 0.01 } },
            ],
        },
    };
    const errors = validateDataset(sample);
    expect(errors.map(({ code, path }) => [code, path])).toEqual([
        ["DATASET_FIELD_NULL_FORBIDDEN", "/source/rows/1/values/count"],
        ["DATASET_DUPLICATE_ROW_KEY", "/source/rows/2/key"],
        ["DATASET_UNKNOWN_FIELD", "/source/rows/2/values/toString"],
        ["DATASET_UNKNOWN_FIELD", "/source/rows/2/values/bad~0~1key"],
        ["DATASET_REQUIRED_FIELD_MISSING", "/source/rows/2/values/count"],
        ["DATASET_FIELD_TYPE_MISMATCH", "/source/rows/3/values/count"],
    ]);
    for (const limit of [1, 2, 3, 5]) expect(validateDataset(sample, "", limit)).toEqual(errors.slice(0, limit));
});

it.each([true, false])("reports only the first over-depth ancestor with reversed order %s", (reverse) => {
    // Put descendants before their parents as well as after them. Caching
    // an invalid ancestor must suppress repeated errors on its children.
    const chain = (length: number): DatasetV2 => {
        const rows = Array.from({ length }, (_, index) => ({
            key: "n" + index,
            order: index,
            parentKey: index === 0 ? null : "n" + (index - 1),
            values: {},
        }));
        return {
            schemaVersion: "2.0",
            shape: "TREE",
            fields: {},
            source: { kind: "STATIC", rows: reverse ? rows.reverse() : rows },
        };
    };
    expect(validateDataset(chain(100))).toEqual([]);
    expect(validateDataset(chain(103))).toEqual([
        expect.objectContaining({
            code: "DATASET_TREE_DEPTH_LIMIT",
            path: "/source/rows/" + (reverse ? 2 : 100) + "/parentKey",
        }),
    ]);
});

it("checks version binding and complete HTTP mappings before a dataset can be used", () => {
    const source: DatasetHttpSource = {
        kind: "HTTP",
        method: "GET",
        path: "/items",
        connectionRef: "ddefba17-1e45-49cd-ac51-74b50f0279ee",
        environmentVersionId: "6be6bc9b-6472-4610-9651-c15fe470bb7a",
        query: [],
        headers: {},
        parameters: {},
        body: null,
        auth: { kind: "NONE" },
        mapping: { rows: "/records", key: "/id", values: { count: "/total" } },
    };
    const check = (patch: Partial<DatasetHttpSource>, shape: "TABLE" | "TREE" = "TABLE") =>
        validateDataset({ schemaVersion: "2.0", shape, fields: { count: field }, source: { ...source, ...patch } })
            .map(({ code }) => code);
    expect(check({})).toEqual([]);
    expect(check({ auth: { kind: "BEARER", secretRef: "key", secretVersionId: null } }))
        .toEqual(["DATASET_CONNECTION_UNAVAILABLE"]);
    expect(check({ connectionRef: null, mapping: { ...source.mapping, values: {} } }))
        .toEqual(["DATASET_CONNECTION_UNAVAILABLE", "DATASET_MAPPING_INVALID"]);
    expect(check({ mapping: { ...source.mapping, values: { other: "/count" } } }))
        .toEqual(["DATASET_MAPPING_INVALID"]);
    const tree = { ...source.mapping, parentKey: "/parent", order: "/order" };
    expect(check({ mapping: tree }, "TREE")).toEqual([]);
    expect(check({ mapping: tree })).toEqual(["DATASET_MAPPING_INVALID"]);
    expect(check({ mapping: { ...source.mapping, parentKey: "/parent" } }, "TREE"))
        .toEqual(["DATASET_MAPPING_INVALID"]);
});
