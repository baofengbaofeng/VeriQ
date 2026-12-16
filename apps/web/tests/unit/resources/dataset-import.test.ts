import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import { canonicalBytes, type DatasetV2 } from "@veriq/contracts";
import {
    formJson,
    parseDatasetImport,
    parseDatasetSpreadsheet,
    renameDatasetImportField,
} from "../../../src/features/resources/datasets/dataset-import";

const dataset: DatasetV2 = {
    schemaVersion: "2.0",
    shape: "TABLE",
    fields: Object.fromEntries([
        ["__proto__", { type: "string", required: true, nullable: false }],
        ["a.b", { type: "integer", required: false, nullable: true }],
    ]),
    source: { kind: "STATIC", rows: [] },
};

/**
 * * All non-empty cells in the same column jointly decide the type; mixed values keep the original literal
 * * text, and an identifier column both keeps the business value and produces a contract-conforming row key.
 */
test("CSV infers fields from full columns and keeps identifier lexemes as business data", () => {
    const starter: DatasetV2 = {
        schemaVersion: "2.0",
        shape: "TABLE",
        fields: { name: { type: "string", required: true, nullable: false } },
        source: { kind: "STATIC", rows: [{ key: "row_1", values: { name: "" } }] },
    };
    const result = parseDatasetImport(
        "CSV",
        [
            "employee_code,Employee Name,enabled,score,department,empty",
            "001,Ada,true,2,operations,",
            "010,Bo,false,3.5,42,",
        ].join("\r\n"),
        starter,
    );
    assert.deepEqual(result.issues, []);
    assert.equal(result.plan?.rowKey, "employee_code");
    assert.equal(result.plan?.removedStarter, true);
    assert.deepEqual(result.plan?.fields, {
        employee_code: { type: "string", required: true, nullable: false },
        Employee_Name: { type: "string", required: true, nullable: false },
        enabled: { type: "boolean", required: true, nullable: false },
        score: { type: "number", required: true, nullable: false },
        department: { type: "string", required: true, nullable: false },
        empty: { type: "string", required: false, nullable: false },
    });
    assert.deepEqual(result.rows, [
        {
            key: "id_001",
            values: {
                employee_code: "001",
                Employee_Name: "Ada",
                enabled: true,
                score: 2,
                department: "operations",
                empty: "",
            },
        },
        {
            key: "id_010",
            values: {
                employee_code: "010",
                Employee_Name: "Bo",
                enabled: false,
                score: 3.5,
                department: "42",
                empty: "",
            },
        },
    ]);
    assert.deepEqual(starter.fields, { name: { type: "string", required: true, nullable: false } });
    assert.deepEqual(starter.source.rows, [{ key: "row_1", values: { name: "" } }]);
});

/**
 * * Workbook explicit text and actual numbers use different inference evidence; dates keep standard text and a
 * * missing cell is not filled in as numeric zero.
 */
test("Excel infers typed cells without recasting worksheet text and dates", () => {
    const empty = { ...dataset, fields: {} };
    const result = parseDatasetSpreadsheet(
        [
            ["ID", "number", "text", "日期", "enabled"],
            [1, 2, "003", new Date("2026-01-05T00:00:00.000Z"), true],
            [2, null, "42", null, false],
        ],
        empty,
    );
    assert.deepEqual(result.issues, []);
    assert.equal(result.plan?.rowKey, "ID");
    assert.deepEqual(
        result.plan?.columns.find(({ header }) => header === "日期"),
        {
            header: "日期",
            field: "column_4",
            type: "string",
        },
    );
    assert.deepEqual(result.plan?.fields.number, { type: "integer", required: false, nullable: false });
    assert.deepEqual(result.rows, [
        {
            key: "id_1",
            values: { ID: "1", number: 2, text: "003", column_4: "2026-01-05T00:00:00.000Z", enabled: true },
        },
        { key: "id_2", values: { ID: "2", text: "42", column_4: "", enabled: false } },
    ]);
});

/**
 * * Explicit metadata takes precedence over inference; ambiguous candidate columns generate stable keys, and
 * * duplicate, blank, or illegal keys after selection must block application.
 */
test("tabular imports prefer explicit keys and reject unusable inferred keys", () => {
    const empty = { ...dataset, fields: {} };
    const explicit = parseDatasetImport("CSV", "key,ID,employee_code\nmanual,001,002", empty);
    assert.equal(explicit.plan?.rowKey, "key");
    assert.deepEqual(explicit.rows, [{ key: "manual", values: { ID: "001", employee_code: "002" } }]);
    const ambiguous = parseDatasetImport("CSV", "user_id,team_id\nu,t\nv,s", empty);
    assert.equal(ambiguous.plan?.rowKey, null);
    assert.deepEqual(
        ambiguous.rows.map(({ key }) => key),
        ["row_1", "row_2"],
    );
    for (const text of ["id,label\n001,first\n001,second", "id,label\n,missing", "id,label\na/b,illegal"]) {
        const rejected = parseDatasetImport("CSV", text, empty);
        assert.equal(rejected.plan, undefined);
        assert.deepEqual(rejected.rows, []);
        assert.ok(rejected.issues.length);
    }
});

/**
 * * Structured values are inferred as objects or arrays only after faithful round-trip; duplicate properties,
 * * oversized integers, and decimal rounding fall back to text and keep the original spelling.
 */
test("CSV inference preserves ambiguous numbers and JSON as strings", () => {
    const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
    const data = [
        '["first",false]',
        '{"active":true}',
        '{"active":true,"active":false}',
        "[9007199254740992]",
        "0.12345678901234567890",
        "1.5E-3",
    ];
    const result = parseDatasetImport(
        "CSV",
        `list,object,duplicate,big,precision,scientific\n${data.map(quote).join(",")}`,
        { ...dataset, fields: {} },
    );
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.rows, [
        {
            key: "row_1",
            values: {
                list: ["first", false],
                object: { active: true },
                duplicate: data[2],
                big: data[3],
                precision: data[4],
                scientific: 0.0015,
            },
        },
    ]);
});

/**
 * * Inference only fills in new fields; it does not rewrite existing types from file content or ignore
 * * required fields, and it disables the whole import for columns that would conflict after normalization.
 */
test("CSV inference preserves declared fields and rejects normalized header collisions", () => {
    const declared = {
        ...dataset,
        fields: { name: { type: "string" as const, required: true, nullable: false } },
    };
    const existing = parseDatasetImport("CSV", "name,score\n123,4", declared);
    assert.deepEqual(existing.plan?.fields.name, declared.fields.name);
    assert.deepEqual(existing.rows, [{ key: "row_1", values: { name: "123", score: 4 } }]);
    const absent = parseDatasetImport("CSV", "score\n4", declared);
    assert.equal(absent.plan, undefined);
    assert.deepEqual(absent.issues, [{ row: 2, field: "name", code: "DATASET_REQUIRED_FIELD_MISSING" }]);
    const collision = parseDatasetImport("CSV", "Employee Name,Employee_Name\nAda,Bo", declared);
    assert.deepEqual(collision.issues, [{ row: 1, field: "Employee_Name", code: "DUPLICATE_COLUMN" }]);
});

/**
 * * An exported file may contain standalone blank lines before and after the header; records should use the
 * * first actual header and preserve quoted empty strings and original diagnostic line numbers.
 */
test("CSV finds headers after blank lines without discarding quoted empty values", () => {
    const empty = { ...dataset, fields: {} };
    const result = parseDatasetImport("CSV", '\r\n \t\r\nName\r\n""\r\nAda\r\n\r\n', empty);
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.plan?.fields, { Name: { type: "string", required: false, nullable: false } });
    assert.deepEqual(result.rows, [
        { key: "row_1", values: { Name: "" } },
        { key: "row_2", values: { Name: "Ada" } },
    ]);
    assert.equal(parseDatasetImport("CSV", '\n\nname\n"broken', empty).issues[0]?.row, 4);
    assert.equal(parseDatasetImport("CSV", "\n\nname,name\nAda,Bo", empty).issues[0]?.row, 3);
});

/**
 * * Tree imports still require an explicitly specified parent node and order; if the identifier column is used
 * * as the row key, parent references use the same mapping to preserve the original tree structure.
 */
test("tree inference maps identifier-derived keys and parent references consistently", () => {
    const tree: DatasetV2 = { ...dataset, shape: "TREE", fields: {}, source: { kind: "STATIC", rows: [] } };
    const result = parseDatasetImport("CSV", "id,parentKey,order\n001,,0\n002,001,1", tree);
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.rows, [
        { key: "id_001", parentKey: null, order: 0, values: { id: "001" } },
        { key: "id_002", parentKey: "id_001", order: 1, values: { id: "002" } },
    ]);
    assert.deepEqual(parseDatasetImport("CSV", "id,name\n001,Ada", tree).issues, [
        { row: 1, field: "parentKey", code: "MISSING_COLUMN" },
    ]);
});

/**
 * * When the department table has two parent-identifier columns, only the explicit parent is used for the tree
 * * structure; sibling order is computed independently per parent group and keeps the original business columns.
 */
test("department Excel uses parent and generates separate sibling orders in file order", () => {
    const tree: DatasetV2 = { ...dataset, shape: "TREE", fields: {}, source: { kind: "STATIC", rows: [] } };
    const result = parseDatasetSpreadsheet(
        [
            ["parent", "id", "dept_code", "dept_parent"],
            [null, "001", "A", null],
            ["001", "003", "A1", "A"],
            [null, "002", "B", null],
            ["002", "004", "B1", "B"],
            ["001", "005", "A2", "A"],
        ],
        tree,
    );
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.plan?.tree, { parentKey: "parent", order: null });
    assert.deepEqual(result.rows, [
        {
            key: "id_001",
            parentKey: null,
            order: 0,
            values: { parent: "", id: "001", dept_code: "A", dept_parent: "" },
        },
        {
            key: "id_003",
            parentKey: "id_001",
            order: 0,
            values: { parent: "001", id: "003", dept_code: "A1", dept_parent: "A" },
        },
        {
            key: "id_002",
            parentKey: null,
            order: 1,
            values: { parent: "", id: "002", dept_code: "B", dept_parent: "" },
        },
        {
            key: "id_004",
            parentKey: "id_002",
            order: 0,
            values: { parent: "002", id: "004", dept_code: "B1", dept_parent: "B" },
        },
        {
            key: "id_005",
            parentKey: "id_001",
            order: 1,
            values: { parent: "001", id: "005", dept_code: "A2", dept_parent: "A" },
        },
    ]);
});

/**
 * * Explicit row keys, parent nodes, and order take precedence over inference; a parent not used as tree
 * * structure is still imported as an ordinary field without affecting relations.
 */
test("tree CSV prefers explicit key, parentKey and order over competing aliases", () => {
    const tree: DatasetV2 = { ...dataset, shape: "TREE", fields: {}, source: { kind: "STATIC", rows: [] } };
    const csv = "key,id,parentKey,parent,order\nroot,001,,ignore,12\nleaf,002,root,also_ignore,5";
    const result = parseDatasetImport("CSV", csv, tree);
    assert.deepEqual(result.issues, []);
    assert.equal(result.plan?.rowKey, "key");
    assert.deepEqual(result.plan?.tree, { parentKey: "parentKey", order: "order" });
    assert.deepEqual(result.rows, [
        { key: "root", parentKey: null, order: 12, values: { id: "001", parent: "ignore" } },
        { key: "leaf", parentKey: "root", order: 5, values: { id: "002", parent: "also_ignore" } },
    ]);
});

/**
 * * A tree after mapping a bare parent column still checks orphans and cycles; explicitly qualified business
 * * columns and merely similar column names are not guessed as parent references.
 */
test("tree alias import rejects invalid hierarchy and ambiguous parent sources", () => {
    const tree: DatasetV2 = { ...dataset, shape: "TREE", fields: {}, source: { kind: "STATIC", rows: [] } };
    const examples = [
        ["id,parent\n001,999", "DATASET_ORPHAN_NODE"],
        ["id,parent\n001,002\n002,001", "DATASET_TREE_CYCLE"],
        ["id,values.parent\n001,", "MISSING_COLUMN"],
        ["id,dept_parent\n001,", "MISSING_COLUMN"],
    ];
    for (const [csv, code] of examples) {
        const result = parseDatasetImport("CSV", csv ?? "", tree);
        assert.deepEqual(result.rows, []);
        assert.equal(result.issues[0]?.code, code);
    }
});

/**
 * * The raw text of numeric cells keeps identifiers beyond the safe integer range from being rounded through
 * * floats first, so two real identifiers can therefore generate different row keys.
 */
test("Excel preserves unrounded identifier lexemes from raw numeric cells", () => {
    const identifiers = ["9007199254740992", "9007199254740993"];
    const result = parseDatasetSpreadsheet([["employee_id"], ...identifiers.map((numberText) => [{ numberText }])], {
        ...dataset,
        fields: {},
    });
    assert.deepEqual(result.issues, []);
    assert.deepEqual(
        result.rows,
        identifiers.map((identifier) => ({
            key: `id_${identifier}`,
            values: { employee_id: identifier },
        })),
    );
});

/**
 * * Numeric cells retain the workbook's own decimal spelling and do not use CSV's JSON number lexical rules to
 * * reject a leading plus sign, a leading decimal point, or tree-node order.
 */
test("Excel accepts native decimal spelling for declared numbers and tree order", () => {
    const tree: DatasetV2 = {
        ...dataset,
        shape: "TREE",
        fields: { score: { type: "number", required: true, nullable: false } },
        source: { kind: "STATIC", rows: [] },
    };
    const result = parseDatasetSpreadsheet(
        [
            ["id", "parentKey", "order", "score", "second"],
            ["-5", null, { numberText: "+1" }, { numberText: ".5" }, { numberText: "1." }],
        ],
        tree,
    );
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.rows, [
        { key: "id_-5", parentKey: null, order: 1, values: { id: "-5", score: 0.5, second: 1 } },
    ]);
});

/**
 * * Even when a number is already declared, verify that input and write-back are equal, preventing a re-import
 * * of the same file from silently rounding column values that cannot be represented exactly.
 */
test("declared CSV and Excel numbers reject decimal rounding but preserve exact spellings", () => {
    const declared = {
        ...dataset,
        fields: { score: { type: "number" as const, required: true, nullable: false } },
    };
    for (const text of ["0.10000000000000001", "9007199254740993", "1e-5000", "1e999"]) {
        const csv = parseDatasetImport("CSV", `key,score\nr,${text}`, declared);
        const excel = parseDatasetSpreadsheet(
            [
                ["key", "score"],
                ["r", { numberText: text }],
            ],
            declared,
        );
        for (const result of [csv, excel]) {
            assert.deepEqual(result.rows, []);
            assert.deepEqual(result.issues, [{ row: 2, field: "score", code: "DATASET_FIELD_TYPE_MISMATCH" }]);
        }
    }
    const exact = `0.1${"0".repeat(100)}`;
    assert.deepEqual(parseDatasetImport("CSV", `key,score\nr, \t${exact} \t`, declared).rows, [
        { key: "r", values: { score: 0.1 } },
    ]);
    assert.deepEqual(
        parseDatasetSpreadsheet(
            [
                ["key", "score"],
                ["r", { numberText: "+000.10" }],
            ],
            declared,
        ).rows,
        [{ key: "r", values: { score: 0.1 } }],
    );
});

/**
 * * Order is numeric metadata used directly for tree structure; the conversion rule must match declared fields
 * * and point to the original row and column where the precision problem occurs.
 */
test("tree order rejects lossy numeric spellings in CSV and Excel", () => {
    const tree: DatasetV2 = { ...dataset, shape: "TREE", fields: {}, source: { kind: "STATIC", rows: [] } };
    const text = "0.10000000000000001";
    const csv = parseDatasetImport("CSV", `key,parentKey,order\nr,,${text}`, tree);
    const excel = parseDatasetSpreadsheet(
        [
            ["key", "parentKey", "order"],
            ["r", null, { numberText: text }],
        ],
        tree,
    );
    for (const result of [csv, excel]) {
        assert.deepEqual(result.rows, []);
        assert.deepEqual(result.issues, [{ row: 2, field: "order", code: "DATASET_FIELD_TYPE_MISMATCH" }]);
    }
});

/**
 * * An empty worksheet must not be applied as a clearing operation, and a corrupted cell claimed to be numeric
 * * must not silently become a normal text field during inference.
 */
test("Excel rejects absent headers and malformed numeric cell contents", () => {
    for (const sheet of [[], [[]], [["score"], [{ numberText: "invalid" }]]]) {
        const result = parseDatasetSpreadsheet(sheet, dataset);
        assert.equal(result.plan, undefined);
        assert.deepEqual(result.rows, []);
        assert.ok(result.issues.length);
    }
});

/**
 * * Workbook number and boolean cells are read by field type; literal text and child-parent identifiers stay
 * * intact, and intermediate blank rows do not change the actual error location.
 */
test("Excel maps typed tree rows, literal texts and original worksheet row numbers", () => {
    const tree: DatasetV2 = {
        ...dataset,
        shape: "TREE",
        fields: { ...dataset.fields, active: { type: "boolean", required: true, nullable: false } },
    };
    const header = ["key", "parentKey", "order", "__proto__", "a.b", "active"];
    const root = ["root", null, 0, "001\r\n a ", null, true];
    const leaf = ["leaf", "root", 1, "002", 0, false];
    assert.deepEqual(parseDatasetSpreadsheet([header, root, [null], leaf], tree), {
        rows: [
            { key: "root", parentKey: null, order: 0, values: { ["__proto__"]: "001\r\n a ", active: true } },
            { key: "leaf", parentKey: "root", order: 1, values: { ["__proto__"]: "002", "a.b": 0, active: false } },
        ],
        issues: [],
        plan: {
            fields: tree.fields,
            columns: [
                { header: "__proto__", field: "__proto__", type: "string" },
                { header: "a.b", field: "a.b", type: "integer" },
                { header: "active", field: "active", type: "boolean" },
            ],
            rowKey: "key",
            removedStarter: false,
            tree: { parentKey: "parentKey", order: "order" },
        },
    });
    const invalid = parseDatasetSpreadsheet([header, root, [null], [...leaf.slice(0, 5), "bad"]], tree);
    assert.deepEqual(invalid.rows, []);
    assert.deepEqual(invalid.issues, [{ row: 4, field: "active", code: "DATASET_FIELD_TYPE_MISMATCH" }]);
    const orphan = parseDatasetSpreadsheet([header, root, [null], ["leaf", "missing", ...leaf.slice(2)]], tree);
    assert.deepEqual(orphan.rows, []);
    assert.deepEqual(orphan.issues, [{ row: 4, field: "parentKey", code: "DATASET_ORPHAN_NODE" }]);
});

/**
 * * Validate fields whose names collide with prototype properties and fields containing dots; empty strings
 * * must be preserved while an optional number left blank should produce a truly missing property.
 */
test("CSV preserves quoted strings, empty strings, absent integers and literal field names", () => {
    const result = parseDatasetImport("CSV", 'key,__proto__,a.b\r\na,"comma, ""x""\r\ny",0\r\nb,,  \r\n', dataset);
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.rows, [
        { key: "a", values: { ["__proto__"]: 'comma, "x"\r\ny', "a.b": 0 } },
        { key: "b", values: { ["__proto__"]: "" } },
    ]);
});

/**
 * * Import explicit nulls from structured row arrays and reject type mismatches; a failed candidate row is
 * * entirely unusable, and the caller can always continue reading the original data.
 */
test("JSON keeps explicit null and rejects bad types", () => {
    const row = { key: "a", values: { ["__proto__"]: "", "a.b": null } };
    assert.deepEqual(parseDatasetImport("JSON", JSON.stringify([row]), dataset), { rows: [row], issues: [] });
    const invalid = parseDatasetImport(
        "JSON",
        JSON.stringify([row, { ...row, values: { ...row.values, "a.b": "1" } }]),
        dataset,
    );
    assert.deepEqual(invalid.rows, []);
    assert.ok(invalid.issues.some((issue) => issue.row === 2 && issue.field === "a.b"));
});

/**
 * * Field names from an ordinary business array follow the same mapping rules as tables; native types, nulls,
 * * and missing values jointly decide the declaration of new fields.
 */
test("JSON infers types and row keys from plain objects", () => {
    const empty = { ...dataset, fields: {} };
    const input = [
        { id: "001", "Team Name": "East", score: 2, mixed: true, array: [1], object: { active: true } },
        { id: "010", "Team Name": null, score: 2.5, mixed: "known", flag: false, absent: null },
    ];
    const result = parseDatasetImport("JSON", JSON.stringify(input), empty);
    assert.deepEqual(result.issues, []);
    assert.equal(result.plan?.rowKey, "id");
    assert.deepEqual(result.plan?.fields, {
        id: { type: "string", required: true, nullable: false },
        Team_Name: { type: "string", required: true, nullable: true },
        score: { type: "number", required: true, nullable: false },
        mixed: { type: "string", required: true, nullable: false },
        array: { type: "array", required: false, nullable: false },
        object: { type: "object", required: false, nullable: false },
        flag: { type: "boolean", required: false, nullable: false },
        absent: { type: "string", required: false, nullable: true },
    });
    assert.deepEqual(result.rows, [
        {
            key: "id_001",
            values: { id: "001", Team_Name: "East", score: 2, mixed: "true", array: [1], object: { active: true } },
        },
        {
            key: "id_010",
            values: { id: "010", Team_Name: null, score: 2.5, mixed: "known", flag: false, absent: null },
        },
    ]);
});

/**
 * * Existing structured rows are still stored by explicit keys, and inference only supplements declarations for
 * * unknown values; placeholder data initially created by the form does not require the user to delete it first.
 */
test("JSON infers additional fields in structured rows and removes a blank starter", () => {
    const starter: DatasetV2 = {
        schemaVersion: "2.0",
        shape: "TABLE",
        fields: { name: { type: "string", required: true, nullable: false } },
        source: { kind: "STATIC", rows: [{ key: "row_1", values: { name: "" } }] },
    };
    const rows = [{ key: "explicit", values: { ["__proto__"]: true, score: 3 } }];
    const result = parseDatasetImport("JSON", JSON.stringify(rows), starter);
    assert.deepEqual(result.issues, []);
    assert.equal(result.plan?.removedStarter, true);
    assert.deepEqual(result.plan?.fields, {
        ["__proto__"]: { type: "boolean", required: true, nullable: false },
        score: { type: "integer", required: true, nullable: false },
    });
    assert.deepEqual(result.rows, rows);
    assert.deepEqual(Object.keys(starter.fields), ["name"]);
});

/**
 * * A tree-shaped object uses the same identifier mapping to generate row keys and parent references; even
 * * with default ordering, existing tree constraints must be reused and the existence of parent nodes verified.
 */
test("plain JSON tree rows infer parent links and preserve invalid-parent diagnostics", () => {
    const tree: DatasetV2 = { ...dataset, shape: "TREE", fields: {}, source: { kind: "STATIC", rows: [] } };
    const rows = [
        { id: 1, parent: null, label: "root" },
        { id: 2, parent: 1, label: "leaf" },
        { id: 3, parent: 1, label: "last" },
    ];
    const result = parseDatasetImport("JSON", JSON.stringify(rows), tree);
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.plan?.tree, { parentKey: "parent", order: null });
    assert.deepEqual(result.rows, [
        { key: "id_1", parentKey: null, order: 0, values: rows[0] },
        { key: "id_2", parentKey: "id_1", order: 0, values: rows[1] },
        { key: "id_3", parentKey: "id_1", order: 1, values: rows[2] },
    ]);
    const orphan = parseDatasetImport("JSON", JSON.stringify([rows[0], { ...rows[1], parent: 4 }]), tree);
    assert.deepEqual(orphan.issues, [{ row: 2, field: "parentKey", code: "DATASET_ORPHAN_NODE" }]);

    const unsafeReference = parseDatasetImport(
        "JSON",
        '[{"id":"9007199254740992","parentKey":null},{"id":"child","parentKey":9007199254740993}]',
        tree,
    );
    assert.deepEqual(unsafeReference, { rows: [], issues: [{ row: 2, field: "row", code: "INVALID_JSON" }] });
});

/**
 * * Flat imports still reject mismatches and missing fields according to existing field declarations, and mixed
 * * new fields cannot swallow unsaveable native values through string fallback.
 */
test("JSON inference never recasts declared fields or hides unportable mixed values", () => {
    const declared = {
        ...dataset,
        fields: { score: { type: "number" as const, required: true, nullable: false } },
    };
    const wrongType = parseDatasetImport("JSON", '[{"id":"a","score":"3"}]', declared);
    assert.deepEqual(wrongType.issues, [{ row: 1, field: "score", code: "DATASET_FIELD_TYPE_MISMATCH" }]);
    const missing = parseDatasetImport("JSON", '[{"id":"a","flag":true}]', declared);
    assert.deepEqual(missing.issues, [{ row: 1, field: "score", code: "DATASET_REQUIRED_FIELD_MISSING" }]);
    for (const badValue of ["1e999", '{"number":9007199254740993}', '{"text":"\\ud800"}']) {
        const source = `[{"mixed":${badValue}},{"mixed":"ordinary text"}]`;
        const result = parseDatasetImport("JSON", source, { ...dataset, fields: {} });
        assert.deepEqual(result.rows, []);
        assert.deepEqual(result.issues, [{ row: 1, field: "JSON", code: "INVALID_JSON" }]);
    }
});

test("JSON imports reject decimal rounding before nested and mixed values can be converted", () => {
    const empty = { ...dataset, fields: {} };
    for (const literal of ["1e-5000", "0.10000000000000001", "0.99999999999999999"]) {
        for (const input of [
            `[{"value":${literal}}]`,
            `[{"key":"a","values":{"payload":[{"value":${literal}}]}}]`,
            `[{"value":${literal}},{"value":"text"}]`,
        ]) {
            assert.deepEqual(parseDatasetImport("JSON", input, empty), {
                rows: [],
                issues: [{ row: 1, field: "JSON", code: "INVALID_JSON" }],
            });
        }
    }
    const note = 'A quote " and a backslash \\ before 1e-5000';
    const safe = `[{"id":"9007199254740993","note":${JSON.stringify(note)},"value":[0.1,1.00,1e3]}]`;
    const result = parseDatasetImport("JSON", safe, empty);
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.rows[0]?.values, { id: "9007199254740993", note, value: [0.1, 1, 1000] });
});

test("declared CSV containers reject decimal rounding in nested JSON", () => {
    const fields = { payload: { type: "array" as const, required: true, nullable: false } };
    const result = parseDatasetImport("CSV", 'payload\n"[{""n"":1e-5000}]"', { ...dataset, fields });
    assert.deepEqual(result, {
        rows: [],
        issues: [{ row: 2, field: "payload", code: "DATASET_FIELD_TYPE_MISMATCH" }],
    });
});

/**
 * * Raw text preserves multibyte characters and the real length of formatting whitespace; pasted data that
 * * reaches exactly the limit can still be parsed into applicable records.
 */
test("accepts 10 MiB of UTF-8 paste and rejects one excess byte", () => {
    const row = { key: "a", values: { ["__proto__"]: "文", "a.b": null } };
    const limit = 10 * 1024 * 1024;
    const input = JSON.stringify([row]);
    const pasted = " ".repeat(limit - Buffer.byteLength(input)) + input;
    assert.deepEqual(parseDatasetImport("JSON", pasted, dataset), { rows: [row], issues: [] });
    assert.deepEqual(parseDatasetImport("JSON", pasted + " ", dataset), {
        rows: [],
        issues: [{ row: 1, field: "JSON", code: "DATASET_SIZE_LIMIT" }],
    });
});

/**
 * * The candidate document contains field declarations and the complete resource wrapper, verifying the actual
 * * saveable canonical byte boundary instead of admitting only by the size of the raw row array.
 */
test("accepts a 10 MiB canonical draft and rejects a smaller input that expands past that limit", () => {
    const limit = 10 * 1024 * 1024;
    const draft = (value: string) => ({
        kind: "DATASET",
        document: { ...dataset, source: { kind: "STATIC", rows: [{ key: "a", values: { ["__proto__"]: value } }] } },
    });
    const available = limit - canonicalBytes(draft("")).byteLength;
    const value = "文".repeat(Math.floor(available / 3)) + "x".repeat(available % 3);
    const atLimit = draft(value);
    assert.equal(canonicalBytes(atLimit).byteLength, limit);
    const accepted = parseDatasetImport("JSON", JSON.stringify(atLimit.document.source.rows), dataset);
    assert.deepEqual(accepted.issues, []);
    assert.equal(Object.getOwnPropertyDescriptor(requirePresent(accepted.rows[0]).values, "__proto__")?.value, value);

    const aboveLimitInput = JSON.stringify(draft(value + "x").document.source.rows);
    assert.ok(Buffer.byteLength(aboveLimitInput) <= limit);
    assert.deepEqual(parseDatasetImport("JSON", aboveLimitInput, dataset), {
        rows: [],
        issues: [{ row: 1, field: "JSON", code: "DATASET_SIZE_LIMIT" }],
    });

    const dense = "[" + "{},".repeat(480_000) + "{}]";
    assert.deepEqual(parseDatasetImport("JSON", dense, { ...dataset, fields: {} }), {
        rows: [],
        issues: [{ row: 1, field: "JSON", code: "DATASET_SIZE_LIMIT" }],
    });
});

/**
 * * Cover item by item the ambiguities text conversion cannot tolerate, especially that spaces in a required
 * * number must not be mistakenly converted into a legal zero by the number constructor.
 */
test("CSV fails closed on invalid quoting, record width, numbers and blank required numbers", () => {
    const numeric = { ...dataset, fields: { n: { type: "number" as const, required: true, nullable: false } } };
    for (const text of ['key,n\na,"1', "key,n\na,1,2", "key,n\na,1e999", "key,n\na, "]) {
        const result = parseDatasetImport("CSV", text, numeric);
        assert.deepEqual(result.rows, []);
        assert.equal(result.issues[0]?.row, 2);
    }
});

/**
 * * Text of a reasonable size may exceed the resource budget after expanding row objects. Compute by the
 * * candidate document's actual encoded bytes, avoiding a precheck that passes only to find it cannot be applied.
 */
test("enforces candidate budget even for compact CSV", () => {
    const escaped = "\t".repeat(5 * 1024 * 1024);
    const result = parseDatasetImport("CSV", 'key,__proto__\na,"' + escaped + '"', dataset);
    assert.deepEqual(result.rows, []);
    assert.equal(result.issues[0]?.code, "DATASET_SIZE_LIMIT");
});

/**
 * * A parent node after a reference can succeed, while cycles and overly deep trees must reuse the compiler's
 * * stable diagnostics; field errors must also locate the corresponding row.
 */
test("tree checks preserve forward references, detect cycles and enforce depth", () => {
    const tree: DatasetV2 = { schemaVersion: "2.0", shape: "TREE", fields: {}, source: { kind: "STATIC", rows: [] } };
    const rows = Array.from({ length: 101 }, (_, i) => ({
        key: "r" + i,
        parentKey: i === 0 ? null : "r" + (i - 1),
        order: 0,
        values: {},
    }));
    const deep = parseDatasetImport("JSON", JSON.stringify(rows), tree);
    assert.deepEqual(deep.issues, [{ row: 101, field: "parentKey", code: "DATASET_TREE_DEPTH_LIMIT" }]);
    assert.equal(
        parseDatasetImport("CSV", "key,parentKey,order\na,b,1\nb,a,0", tree).issues[0]?.code,
        "DATASET_TREE_CYCLE",
    );
    assert.deepEqual(parseDatasetImport("CSV", "key,parentKey,order\na,b,1\nb,,0", tree).issues, []);
});

/**
 * * A row structure with missing properties and extra properties should both display the original key;
 * * undeclared values containing slashes and tildes are not shown to the user as pointer-escaped text.
 */
test("JSON issues identify missing and extra keys and decode pointer tokens", () => {
    const parse = (row: unknown) => parseDatasetImport("JSON", JSON.stringify([row]), dataset).issues;
    assert.ok(parse({ values: {} }).some((i) => i.field === "key"));
    assert.ok(parse({ key: "a", values: {}, "x/~odd": true }).some((i) => i.field === "x/~odd"));
    assert.ok(parse({ key: "a", values: { ["__proto__"]: "", "x/~odd": true } }).some((i) => i.field === "x/~odd"));
});

/**
 * * A closing-quote error on cross-line text and an unclosed quote both point to the physical starting line and
 * * the current field, and must not misreport the next physical line where the quote appears.
 */
test("malformed CSV quotes identify record start and offending column", () => {
    for (const ending of ['a,"one\ntwo"oops,1', 'a,"one\ntwo']) {
        assert.deepEqual(parseDatasetImport("CSV", "key,__proto__,a.b\n" + ending, dataset).issues, [
            { row: 2, field: "__proto__", code: "INVALID_CSV" },
        ]);
    }
});

/**
 * * Explicitly limit field columns to distinguish row metadata; duplicate checks use parsed business keys, so
 * * two equivalent spellings cannot overwrite each other.
 */
test("qualified CSV headers distinguish row metadata and literal dotted field names", () => {
    const fields = Object.fromEntries(
        ["key", "parentKey", "order", "values.foo", "a.b"].map((k) => [
            k,
            { type: "string" as const, required: true, nullable: false },
        ]),
    );
    const tree: DatasetV2 = { schemaVersion: "2.0", shape: "TREE", fields, source: { kind: "STATIC", rows: [] } };
    const header = "key,parentKey,order,values.key,values.parentKey,values.order,values.values.foo,a.b";
    assert.deepEqual(parseDatasetImport("CSV", header + "\nr,,3,k,p,o,f,ab", tree), {
        rows: [
            {
                key: "r",
                parentKey: null,
                order: 3,
                values: { key: "k", parentKey: "p", order: "o", "values.foo": "f", "a.b": "ab" },
            },
        ],
        issues: [],
        plan: {
            fields,
            columns: header
                .split(",")
                .slice(3)
                .map((source) => ({
                    header: source,
                    field: source.replace(/^values\./u, ""),
                    type: "string",
                })),
            rowKey: "key",
            removedStarter: false,
            tree: { parentKey: "parentKey", order: "order" },
        },
    });
    assert.deepEqual(parseDatasetImport("CSV", header + ",values.a.b", tree).issues, [
        { row: 1, field: "a.b", code: "DUPLICATE_COLUMN" },
    ]);
});

/**
 * * When the input contains escaped lone surrogates, the raw text can still be parsed by JSON; the precheck
 * * must stay consistent with the server's normalized byte constraints.
 */
test("JSON rejects unpaired UTF-16 instead of accepting a draft the server cannot save", () => {
    const text = JSON.stringify([{ key: "a", values: { ["__proto__"]: "\ud800" } }]);
    const result = parseDatasetImport("JSON", text, dataset);
    assert.deepEqual(result.rows, []);
    assert.ok(result.issues.length);
});

/**
 * * Structural errors, field semantic errors, and wide headers keep only the issues the interface can display;
 * * any undisplayed error must prevent the import result from containing an applicable row.
 */
test("crowded imports keep the first hundred diagnostics and reject all rows", () => {
    const semantic = Array.from({ length: 2400 }, (_, i) => ({ key: "r" + i, values: { "a.b": "invalid" } }));
    const extras = Object.fromEntries(Array.from({ length: 1200 }, (_, i) => ["extra" + i, 0]));
    for (const [format, input, lastRow, lastField] of [
        ["JSON", JSON.stringify(Array(2400).fill(null)), 100, "row"],
        ["JSON", JSON.stringify(semantic), 50, "__proto__"],
        ["JSON", JSON.stringify([{ key: "r", values: {}, ...extras }]), 1, "extra99"],
        ["CSV", ["key", ...Array(1200).fill("bad")].join(","), 1, "bad"],
    ] as const) {
        const result = parseDatasetImport(format, input, dataset);
        assert.deepEqual(result.rows, []);
        assert.equal(result.issues.length, 100);
        assert.equal(result.issues[0]?.row, 1);
        assert.equal(result.issues.at(-1)?.row, lastRow);
        assert.equal(result.issues.at(-1)?.field, lastField);
    }
});

/**
 * An ordinary snapshot preserves JSON copy semantics, and preserved keys still become safe form objects
 * without changing the original input.
 */
test("form snapshots copy ordinary values and retain safe reserved-key fields", () => {
    const ordinary = { values: [null, true, 1.5, "中国"], literal: '"__proto__": literal' };
    const copied = formJson(ordinary);
    assert.deepEqual(copied, ordinary);
    assert.notEqual(copied, ordinary);
    assert.notEqual(copied.values, ordinary.values);
    const source = JSON.parse('{"nested":{"__proto__":{"label":"kept"},"name":"value"}}');
    const safe = formJson(source);
    assert.equal(Object.getPrototypeOf(safe.nested), null);
    assert.equal(Object.hasOwn(safe.nested, "__proto__"), true);
    assert.equal(Object.getOwnPropertyDescriptor(safe.nested, "__proto__")?.value.label, "kept");
    assert.equal(Object.getPrototypeOf(source.nested), Object.prototype);
});

test("field writes reject overlong columns at the source while keeping 160-character row keys", () => {
    const field = "a".repeat(100);
    const key = "b".repeat(160);
    const empty: DatasetV2 = { ...dataset, fields: {} };
    const valid = parseDatasetImport("JSON", JSON.stringify([{ key, values: { [field]: "ok" } }]), empty);
    assert.deepEqual(valid.issues, []);
    assert.equal(valid.rows[0]?.key, key);
    const long = field + "z";
    for (const result of [
        parseDatasetSpreadsheet([[long], ["bad"]], empty),
        parseDatasetImport("CSV", long + "\nbad", empty),
        parseDatasetImport("JSON", JSON.stringify([{ [long]: 1 }]), empty),
        parseDatasetImport("JSON", JSON.stringify([{ key, values: { [long]: 1 } }]), empty),
    ]) {
        assert.deepEqual(result.issues[0], { row: 1, field: long, code: "FIELD_NAME_TOO_LONG" });
        assert.deepEqual(result.rows, []);
    }
});

test("renaming a mapped field checks the destination before rewriting values", () => {
    const initial: DatasetV2 = { ...dataset, fields: {} };
    const result = parseDatasetImport("CSV", "label\nvalue", initial);
    assert.deepEqual(result.issues, []);
    const before = structuredClone(result);
    const field = "a".repeat(100);
    assert.equal(renameDatasetImportField(result, {}, "label", field + "z"), undefined);
    assert.deepEqual(result, before);
    const renamed = renameDatasetImportField(result, {}, "label", field);
    assert.deepEqual(renamed?.rows[0]?.values, { [field]: "value" });
    assert.deepEqual(renamed?.plan?.columns[0], { header: "label", field, type: "string" });
    assert.deepEqual(result, before);
});
