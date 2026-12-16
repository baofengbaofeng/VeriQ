import {
    canonicalBytes,
    datasetFieldNameLimit,
    writableDatasetField,
    validateSchema,
    validateDataset,
    valueType,
    type DatasetV2,
    type DataRowV2,
    type DataFieldV2,
} from "@veriq/contracts";

/**
 * Upload, paste, and candidate drafts share one byte limit; input and canonical resources are checked separately to
 * prevent preflightable rows from exceeding the budget only at save time because of resource wrapping.
 */
export const datasetImportLimit = 10 * 1024 * 1024;

/**
 * Row numbers start at one; CSV uses the record's starting physical line while JSON uses the array position, and the
 * field uses the original business name rather than a form path.
 */
export interface DatasetImportIssue {
    row: number;
    field: string;
    code: string;
}
const issueLimit = 100;
const rowMetadata = { TREE: ["key", "parentKey", "order"], TABLE: ["key"] };

/**
 * A successful tabular preflight returns field definitions, header mappings, and the row-key source together, letting
 * the apply operation replace rows and update fields together according to the preview.
 */
export type DatasetImportPlan = {
    fields: DatasetV2["fields"];
    columns: { header: string; field: string; type: DataFieldV2["type"] }[];
    rowKey: string | null;
    removedStarter: boolean;
    tree?: { parentKey: string; order: string | null };
};

/**
 * Preflight returns both applicable data rows and diagnostics; only a successful table carries an import plan,
 * preventing callers from applying a partially successful result.
 */
export type DatasetImportResult = { rows: DataRowV2[]; issues: DatasetImportIssue[]; plan?: DatasetImportPlan };

export function datasetImportColumns(plan: DatasetImportPlan | undefined, fields: DatasetV2["fields"]) {
    return plan?.columns ?? Object.entries(fields).map(([field, { type }]) => ({ header: field, field, type }));
}

/**
 * Rename only the destination field. The candidate retains the file header, field type, and row metadata.
 */
export function renameDatasetImportField(
    result: DatasetImportResult,
    existingFields: DatasetV2["fields"],
    previous: string,
    name: string,
): DatasetImportResult | undefined {
    if (result.issues.length || !writableDatasetField(name)) return;
    const fields = result.plan?.fields ?? existingFields;
    const columns = datasetImportColumns(result.plan, fields);
    if (!Object.hasOwn(fields, previous) || !columns.some(({ field }) => field === previous)) return;
    if (previous === name) return result;
    if (Object.hasOwn(fields, name)) return;
    const rename = <Value>(entries: Record<string, Value>) =>
        Object.fromEntries(Object.entries(entries).map(([key, value]) => [key === previous ? name : key, value]));
    return {
        rows: result.rows.map((row) =>
            Object.hasOwn(row.values, previous) ? { ...row, values: rename(row.values) } : row,
        ),
        issues: [],
        plan: {
            rowKey: "key",
            removedStarter: false,
            ...result.plan,
            fields: rename(fields),
            columns: columns.map((column) => (column.field === previous ? { ...column, field: name } : column)),
        },
    };
}
type ImportCandidate = { rows: unknown; plan?: DatasetImportPlan };
type ExcelCell = string | number | boolean | Date | { numberText: string } | null;
type RecordLine<Cell = ExcelCell> = { line: number; cells: readonly Cell[] };
type Column = { header: string; field: string; meta: boolean; idRank?: number; keyRank?: number };
type Format = "CSV" | "Excel";
const nativeNumber = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu;
const decodeField = (token: string) => token.replaceAll("~1", "/").replaceAll("~0", "~");
const bytes = (value: string) => new TextEncoder().encode(value).length;

/**
 * Character scanning preserves newlines, commas, and doubled quotes inside quotes; after a closing quote, only a
 * delimiter or end of line is accepted, so malformed input is not swallowed.
 * Each record remembers its starting line number, and a trailing newline at end of file does not create an extra
 * empty record.
 */
function* csvRecords(text: string, issues: DatasetImportIssue[]): Generator<RecordLine<string>> {
    let headers: string[] | undefined;
    const malformed = () =>
        issues.push({
            row: start,
            field: headers?.[cells.length]?.replace(/^values\./u, "") || "CSV",
            code: "INVALID_CSV",
        });
    let cells: string[] = [],
        cell = "",
        quoted = false,
        closed = false,
        line = 1,
        start = 1;
    const finish = () => {
        // Skip only an unquoted, standalone blank line; delimiters and quotes can explicitly represent real empty
        // values, which should still participate in field inference.
        let record: RecordLine<string> | undefined;
        if (cells.length || closed || cell.trim()) {
            cells.push(cell);
            record = { line: start, cells };
            headers ??= cells;
        }
        cells = [];
        cell = "";
        closed = false;
        return record;
    };
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c === '"') {
                if (text[i + 1] === '"') {
                    cell += '"';
                    i++;
                } else {
                    quoted = false;
                    closed = true;
                }
            } else {
                if (c === "\n" || (c === "\r" && text[i + 1] !== "\n")) line++;
                cell += c;
            }
        } else if (c === ",") {
            cells.push(cell);
            cell = "";
            closed = false;
        } else if (c === "\r" || c === "\n") {
            if (c === "\r" && text[i + 1] === "\n") i++;
            const record = finish();
            if (record) yield record;
            start = ++line;
        } else if (c === '"' && !cell && !closed) quoted = true;
        else if (closed || c === '"') {
            malformed();
            return;
        } else cell += c;
    }
    if (quoted) malformed();
    else {
        const record = finish();
        if (record) yield record;
    }
}

/**
 * CSV strings keep their original text, while other types are read as JSON literals; errors and missing values are
 * located by the caller to the current record and column.
 * JSON null has explicit meaning only in JSON imports, and blank CSV cells may only omit optional non-string fields.
 */
function convert(value: string, field: DataFieldV2, numeric: boolean) {
    if (field.type === "string") return value;
    if (!value.trim() && !field.required) return undefined;
    const parsed = parseTabularValue(value, numeric);
    if (parsed === null) throw new SyntaxError();
    return parsed;
}

/**
 * Identifier columns are ranked by explicit naming conventions, avoiding treating a business column that merely
 * happens to contain identifier letters as the entity's primary-key source.
 */
function identifierRank(field: string) {
    if (/^id$/iu.test(field)) return 0;
    if (/[_.-]id$/iu.test(field) || /[a-z0-9](?:Id|ID)$/u.test(field)) return 1;
    if (/^code$/iu.test(field) || /[_.-]code$/iu.test(field) || /[a-z0-9](?:Code|CODE)$/u.test(field)) return 2;
    return undefined;
}

/**
 * Headers still distinguish row metadata from business columns, keeping legal field keys and exposing other mappings,
 * preventing columns that become identical after normalization from overwriting each other.
 */
function mapColumns(names: readonly ExcelCell[], metadata: string[], issues: DatasetImportIssue[], row = 1) {
    const metaSeen = new Set<string>(),
        fieldsSeen = new Set<string>(),
        headersSeen = new Set<string>();
    const columns: Column[] = [];
    for (const [index, cell] of names.entries()) {
        const header = String(cell ?? "");
        const name = header.trim();
        const meta = metadata.includes(name);
        const qualified = name.startsWith("values.");
        const raw = meta ? name : name.replace(/^values\./u, "");
        const normalized = raw.trim().replace(/\s+/gu, "_");
        const field = writableDatasetField(normalized) ? normalized : `column_${index + 1}`;
        const seen = meta ? metaSeen : fieldsSeen;
        if (!raw.trim()) issues.push({ row, field: header || field, code: "INVALID_COLUMN_NAME" });
        else if (normalized.length > datasetFieldNameLimit)
            issues.push({ row, field: header, code: "FIELD_NAME_TOO_LONG" });
        else if (headersSeen.has(name) || seen.has(field)) issues.push({ row, field, code: "DUPLICATE_COLUMN" });
        headersSeen.add(name);
        seen.add(field);
        if (issues.length >= issueLimit) break;
        const idRank = meta ? undefined : identifierRank(field);
        columns.push({ header, field, meta, idRank, keyRank: qualified ? undefined : idRank });
    }
    return columns;
}

/**
 * Do not guess when peer columns cannot independently determine the real primary key; a lower-priority column must
 * not silently take over when a stronger candidate is ambiguous.
 */
function keySource(columns: Column[]) {
    const explicit = columns.findIndex((column) => column.meta && column.field === "key");
    if (explicit >= 0) return explicit;
    for (const rank of [0, 1, 2]) {
        const first = columns.findIndex((column) => column.keyRank === rank);
        if (first >= 0) {
            const ambiguous = columns.some((column, index) => index > first && column.keyRank === rank);
            return ambiguous ? -1 : first;
        }
    }
    return -1;
}

/**
 * Tree import recognizes only the agreed bare column name as a parent reference; explicit parent-key metadata takes
 * precedence, and other similar names continue to be used as business fields.
 */
function parentSource(columns: Column[]) {
    const explicit = columns.findIndex((column) => column.meta && column.field === "parentKey");
    return explicit >= 0 ? explicit : columns.findIndex((column) => column.header.trim() === "parent");
}

/**
 * Explicit workbook text keeps its literal content, numeric cells keep their raw spelling without float conversion,
 * and dates convert to standard text by the existing rules.
 */
function cellText(cell: ExcelCell) {
    if (cell instanceof Date) return cell.toISOString();
    if (cell && typeof cell === "object") {
        if (!nativeNumber.test(cell.numberText)) throw new SyntaxError();
        return cell.numberText;
    }
    return String(cell ?? "");
}

/**
 * Decimal spelling normalization adjusts only trailing zeros and the exponent, never converting the coefficient to a
 * float, so precision changes can be distinguished from lossless scientific notation.
 */
function decimalSpelling(text: string) {
    const parts = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:e([+-]?\d+))?$/iu.exec(text);
    if (!parts) return undefined;
    const [, sign = "", whole = "", fraction = "", exponent = "0"] = parts;
    const digits = (whole + fraction).replace(/^0+/u, "");
    let end = digits.length;
    while (end > 0 && digits[end - 1] === "0") end--;
    const coefficient = digits.slice(0, end);
    const power = Number(exponent) - fraction.length + digits.length - end;
    return coefficient ? `${sign}${coefficient}e${power}` : `${sign}0`;
}

/**
 * Native workbook numbers may carry a leading plus sign and shorthand around the decimal point; normalized spelling
 * is used only for precision comparison, with the original text and identifier columns kept separately.
 */
function excelDecimal(text: string) {
    return text
        .replace(/^\+/u, "")
        .replace(/^\./u, "0.")
        .replace(/^-\./u, "-0.")
        .replace(/\.(?=e|$)/iu, ".0");
}

/**
 * Verify fidelity using the contract's safe numeric range and decimal round-trip; compatible spellings that are short
 * or have trailing zeros can still represent the same business value.
 */
function preservesNumber(text: string, value: number) {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) return false;
    const normal = decimalSpelling(text);
    const spelling = Object.is(value, -0) ? "-0" : String(value);
    return normal !== undefined && decimalSpelling(spelling) === normal;
}

/**
 * Inspect decimal and exponent tokens before JSON.parse can round them into otherwise valid values.
 * Escapes consume the next character inside strings, including escaped quotes. Integer range errors still
 * use the existing row diagnostics. This also works in browsers without a reviver source argument.
 */
function parseImportJson(text: string): unknown {
    let quoted = false;
    for (const [token] of text.matchAll(/"|\\.|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gu)) {
        if (token === '"') quoted = !quoted;
        else if (!quoted && /[.eE]/u.test(token) && !preservesNumber(token, Number(token))) throw new SyntaxError();
    }
    return JSON.parse(text);
}

/**
 * Declared numeric values and tree order must not silently degrade to text; on re-import, rounding, overflow, or
 * underflow still reports errors at the corresponding source column.
 */
function parseTabularValue(text: string, numeric: boolean): unknown {
    const parsed = numeric ? Number(text) : parseImportJson(text);
    if (typeof parsed === "number") {
        const decimal = numeric ? excelDecimal(text).replace(/^(-?)0+(?=\d)/u, "$1") : text.trim();
        if (!preservesNumber(decimal, parsed)) throw new SyntaxError();
    }
    return parsed;
}

/**
 * Numeric inference checks the portable range and reliable decimal round-trip, preserving leading zeros, integers
 * beyond the safe range, and decimals whose original precision cannot be retained.
 */
function inferredNumber(text: string): DataFieldV2["type"] {
    if (text.length > 64) return "string";
    const value = Number(text);
    if (Object.is(value, -0) || !preservesNumber(text, value)) return "string";
    return Number.isInteger(value) ? "integer" : "number";
}

/**
 * Infer a container only when structured text can round-trip losslessly and passes the portable JSON check; ambiguous
 * values remain ordinary business strings.
 */
function inferredType(cell: ExcelCell, format: Format, text: string): DataFieldV2["type"] {
    if (typeof cell === "boolean") return "boolean";
    if (format === "Excel") {
        if (typeof cell === "number") return inferredNumber(text);
        if (cell && typeof cell === "object" && "numberText" in cell) return inferredNumber(excelDecimal(text));
        return "string";
    }
    if (text === "true" || text === "false") return "boolean";
    if (!text.startsWith("{") && !text.startsWith("[")) return inferredNumber(text);
    try {
        const value = parseImportJson(text);
        if (JSON.stringify(value) === text && !validateSchema("JsonValue", value).length)
            return Array.isArray(value) ? "array" : "object";
    } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
    }
    return "string";
}

/**
 * Field declarations only append to the existing model; the placeholder field is replaceable by headers only when
 * there is exactly one blank row and it fully matches the editor's initialization shape.
 */
function isBlankStarter(dataset: DatasetV2) {
    if (!Object.hasOwn(dataset.fields, "name") || Object.keys(dataset.fields).length !== 1) return false;
    const field = dataset.fields.name;
    if (field?.type !== "string" || !field.required || field.nullable || dataset.source.kind !== "STATIC") return false;
    const [row] = dataset.source.rows;
    if (dataset.source.rows.length !== 1 || row?.key !== "row_1") return false;
    if (!Object.hasOwn(row.values, "name") || Object.keys(row.values).length !== 1 || row.values.name !== "")
        return false;
    return dataset.shape === "TABLE" || ("parentKey" in row && row.parentKey === null && row.order === 0);
}

/**
 * Number always accommodates integer, any other inconsistent types fall back to string, and the same rule applies to
 * values with native types in the source file.
 */
function mergeFieldType(previous: DataFieldV2["type"] | undefined, next: DataFieldV2["type"]): DataFieldV2["type"] {
    if (!previous || previous === next) return next;
    if ((previous === "integer" && next === "number") || (previous === "number" && next === "integer")) return "number";
    return "string";
}

/**
 * Two-phase processing converts values only after reading all non-empty cells; mixed types in one column safely fall
 * back to string without discarding the original literal.
 */
function inferFields(
    records: Iterable<RecordLine>,
    columns: Column[],
    format: Format,
    fields: DatasetV2["fields"],
    issues: DatasetImportIssue[],
    parentIndex: number,
) {
    const inferred = columns.flatMap((column, index) =>
        column.meta || Object.hasOwn(fields, column.field)
            ? []
            : [{ column, index, type: undefined as DataFieldV2["type"] | undefined, required: true }],
    );
    if (!inferred.length) return false;
    let textSize = 0;
    for (const { line, cells } of records) {
        if (cells.length !== columns.length) {
            issues.push({ row: line, field: format, code: "COLUMN_COUNT" });
            if (issues.length >= issueLimit) break;
            continue;
        }
        for (const candidate of inferred) {
            const cell = cells[candidate.index] ?? null;
            const text = cellText(cell);
            textSize += text.length;
            if (textSize > datasetImportLimit) {
                issues.push({ row: line, field: format, code: "DATASET_SIZE_LIMIT" });
                return true;
            }
            if (!text.trim()) candidate.required = false;
            else if (candidate.type !== "string") {
                const identifier = candidate.column.idRank !== undefined || candidate.index === parentIndex;
                const next = identifier ? "string" : inferredType(cell, format, text);
                candidate.type = mergeFieldType(candidate.type, next);
            }
        }
    }
    for (const { column, type, required } of inferred) {
        Object.defineProperty(fields, column.field, {
            value: { type: type ?? "string", required: !!type && required, nullable: false },
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    return true;
}

/**
 * Inferred numeric identifiers need a fixed prefix to satisfy the contract, and parent references use exactly the
 * same mapping rule within one import.
 */
function aliasKey(text: string) {
    return /^-?(?:\d|\.\d)/u.test(text) ? `id_${text}` : text;
}

/**
 * Every business column must have an explicit type before mapping starts; reject accidentally missing fields so
 * inherited properties are not taken as the current import's field definitions.
 */
function fieldDefinition(fields: DatasetV2["fields"], key: string) {
    const field = fields[key];
    if (!Object.hasOwn(fields, key) || !field) throw new Error("Missing import field definition");
    return field;
}

/**
 * Tabular mapping uniformly handles explicit row metadata and inferred row keys, honoring row and candidate-document
 * byte limits to avoid returning a partially applicable result.
 */
function mappedRows(
    read: () => IterableIterator<RecordLine>,
    format: Format,
    dataset: DatasetV2,
    issues: DatasetImportIssue[],
    lines: number[],
): ImportCandidate {
    let records = read();
    const header = records.next().value as RecordLine | undefined;
    if (issues.length) return { rows: [] };
    const metadata = rowMetadata[dataset.shape];
    const headerLine = header?.line ?? 1;
    const columns = mapColumns(header?.cells ?? [], metadata, issues, headerLine);
    const keyIndex = keySource(columns);
    const tree = dataset.shape === "TREE";
    const parentIndex = tree ? parentSource(columns) : -1;
    const parentColumn = columns[parentIndex];
    const orderColumn = columns.find((column) => column.meta && column.field === "order");
    const missing = [];
    if (keyIndex < 0 && (tree || !header)) missing.push("key");
    if (tree && !parentColumn) missing.push("parentKey");
    for (const field of missing)
        if (issues.length < issueLimit) issues.push({ row: headerLine, field, code: "MISSING_COLUMN" });
    if (issues.length) return { rows: [] };

    const fields = { ...dataset.fields };
    const fieldColumns = columns.filter((column) => !column.meta);
    const removedStarter =
        isBlankStarter(dataset) && fieldColumns.length > 0 && !fieldColumns.some((column) => column.field === "name");
    if (removedStarter) delete fields.name;
    if (inferFields(records, columns, format, fields, issues, parentIndex)) {
        if (issues.length) return { rows: [] };
        records = read();
        records.next();
    }
    const keyColumn = columns[keyIndex];
    const inferredKey = keyColumn && !keyColumn.meta;
    const plan: DatasetImportPlan = {
        fields,
        columns: fieldColumns.map(({ header, field }) => ({
            header,
            field,
            type: fieldDefinition(fields, field).type,
        })),
        rowKey: keyColumn?.header ?? null,
        removedStarter,
        ...(parentColumn ? { tree: { parentKey: parentColumn.header, order: orderColumn?.header ?? null } } : {}),
    };
    const siblingOrders = tree && !orderColumn ? new Map<string | null, number>() : undefined;
    const rows: unknown[] = [];
    let size = 0;
    for (const { line, cells } of records) {
        lines.push(line);
        const values = new Map<string, unknown>();
        const meta = new Map<string, unknown>([["key", `row_${rows.length + 1}`]]);
        let parent: string | null = null;
        if (cells.length !== columns.length) {
            issues.push({ row: line, field: format, code: "COLUMN_COUNT" });
            if (issues.length >= issueLimit) return { rows: [] };
            continue;
        }
        for (const [i, { field, meta: isMetadata }] of columns.entries()) {
            const cell = cells[i] ?? null;
            const raw = cellText(cell);
            const numeric = !!(cell && typeof cell === "object" && "numberText" in cell);
            if (i === parentIndex && raw !== "") parent = inferredKey ? aliasKey(raw) : raw;
            if (i === keyIndex && inferredKey) {
                const key = aliasKey(raw);
                if (validateSchema("Key", key).length) issues.push({ row: line, field, code: "INVALID_ROW_KEY" });
                if (issues.length >= issueLimit) return { rows: [] };
                meta.set("key", key);
            }
            try {
                if (isMetadata) {
                    if (field === "key") meta.set("key", raw);
                    if (field === "order") meta.set("order", parseTabularValue(raw, numeric));
                } else {
                    const value = convert(raw, fieldDefinition(fields, field), numeric);
                    if (value !== undefined) values.set(field, value);
                }
            } catch (error) {
                if (!(error instanceof SyntaxError)) throw error;
                issues.push({ row: line, field, code: "DATASET_FIELD_TYPE_MISMATCH" });
                if (issues.length >= issueLimit) return { rows: [] };
            }
        }
        if (tree) meta.set("parentKey", parent);
        // Root nodes form their own group; child nodes are counted by the resolved parent key, preserving input order
        // even when they are many lines apart or appear before their parent.
        if (siblingOrders) {
            const order = siblingOrders.get(parent) ?? 0;
            meta.set("order", order);
            siblingOrders.set(parent, order + 1);
        }
        const row = { ...Object.fromEntries(meta), values: Object.fromEntries(values) };
        size += bytes(JSON.stringify(row)) + 1;
        if (size > datasetImportLimit) {
            issues.push({ row: line, field: format, code: "DATASET_SIZE_LIMIT" });
            break;
        }
        rows.push(row);
    }
    return { rows, plan };
}

const isJsonRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
const ownValue = (record: Record<string, unknown>, column: Column | undefined) =>
    column && Object.hasOwn(record, column.header) ? record[column.header] : undefined;

/**
 * Flat-object identifier columns follow the same priority as file headers; row keys and parent references share the
 * conversion, while business fields keep native numbers and nulls.
 */
function jsonAlias(value: unknown) {
    if (typeof value === "string") return aliasKey(value);
    if (
        typeof value === "number" &&
        Number.isFinite(value) &&
        (!Number.isInteger(value) || Number.isSafeInteger(value))
    )
        return aliasKey(String(value));
    return value;
}

/**
 * Flat objects may contain sparse fields; map existing field names from each row's actual properties while generating
 * the contract-required row structure from explicit or inferred metadata.
 */
function flatJsonRows(rows: unknown[], shape: DatasetV2["shape"], issues: DatasetImportIssue[]) {
    const headers = new Map<string, number>();
    for (const [i, row] of rows.entries())
        if (isJsonRecord(row)) for (const key of Object.keys(row)) if (!headers.has(key)) headers.set(key, i + 1);
    const columns = mapColumns([...headers.keys()], rowMetadata[shape], issues);
    for (const issue of issues) issue.row = headers.get(issue.field) ?? issue.row;
    const keyColumn = columns[keySource(columns)];
    const parentColumn = shape === "TREE" ? columns[parentSource(columns)] : undefined;
    const orderColumn = columns.find(({ meta, field }) => meta && field === "order");
    if (shape === "TREE" && !keyColumn && issues.length < issueLimit)
        issues.push({ row: 1, field: "key", code: "MISSING_COLUMN" });
    if (shape === "TREE" && !parentColumn && issues.length < issueLimit)
        issues.push({ row: 1, field: "parentKey", code: "MISSING_COLUMN" });
    const tree = parentColumn && { parentKey: parentColumn.header, order: orderColumn?.header ?? null };
    const rowKey = keyColumn?.header ?? null;
    const business = columns.filter(({ meta }) => !meta);
    if (issues.length) return { rows: [], business, rowKey, tree };

    const fieldsByHeader = new Map(business.map(({ header, field }) => [header, field]));
    const siblingOrders = new Map<unknown, number>();
    const normalized = rows.map((row, index) => {
        if (!isJsonRecord(row)) return row;
        const values = Object.fromEntries(
            Object.entries(row).flatMap(([header, value]) => {
                const field = fieldsByHeader.get(header);
                return field ? [[field, value]] : [];
            }),
        );
        const rawKey = ownValue(row, keyColumn);
        const inferredKey = keyColumn && !keyColumn.meta;
        const key = !keyColumn ? `row_${index + 1}` : inferredKey ? jsonAlias(rawKey) : rawKey;
        if (!tree) return { key, values };

        const rawParent = ownValue(row, parentColumn);
        const parentKey = rawParent == null || rawParent === "" ? null : inferredKey ? jsonAlias(rawParent) : rawParent;
        let order: unknown = ownValue(row, orderColumn);
        if (!orderColumn) {
            const nextOrder = siblingOrders.get(parentKey) ?? 0;
            siblingOrders.set(parentKey, nextOrder + 1);
            order = nextOrder;
        }
        return { key, parentKey, order, values };
    });
    return { rows: normalized, business, rowKey, tree };
}

type JsonFieldEvidence = { row: number; type?: DataFieldV2["type"]; present: number; nullable: boolean };

/**
 * Count only actually provided properties to identify required and nullable fields; type conflicts fall back to
 * string, and neither user declarations are overwritten nor absent properties filled in as null.
 */
function jsonFieldEvidence(rows: unknown[]) {
    const observed = new Map<string, JsonFieldEvidence>();
    for (const [index, row] of rows.entries()) {
        if (!isJsonRecord(row) || !isJsonRecord(row.values)) continue;
        for (const [key, value] of Object.entries(row.values)) {
            const evidence = observed.get(key) ?? { row: index + 1, present: 0, nullable: false };
            evidence.present++;
            const type = valueType(value);
            if (type === "null") evidence.nullable = true;
            else evidence.type = mergeFieldType(evidence.type, type);
            observed.set(key, evidence);
        }
    }
    return observed;
}

/**
 * Perform fidelity serialization only for fields newly inferred as string whose value is not already text; run the
 * canonical JSON check first so invalid numbers or Unicode do not silently become strings.
 */
function portableFieldText(value: unknown) {
    try {
        return new TextDecoder().decode(canonicalBytes(value));
    } catch (error) {
        if (error instanceof Error && ["Expected portable JSON", "Invalid Unicode"].includes(error.message))
            throw new SyntaxError(error.message);
        throw error;
    }
}

/**
 * Existing row wrappers remain constrained by the original structural validation. Map outer properties only when the
 * input is confirmed to be an array of flat objects, and preflight always returns rows and newly added fields together.
 */
function jsonRows(rows: unknown, dataset: DatasetV2, issues: DatasetImportIssue[]): ImportCandidate {
    if (!Array.isArray(rows) || !rows.some(isJsonRecord)) return { rows };
    // Every savable row occupies at least the fixed overhead of a key and a values object; input over budget no
    // longer allocates a complete intermediate row array and field model.
    if (rows.length * '{"key":"a","values":{}}'.length > datasetImportLimit) {
        issues.push({ row: 1, field: "JSON", code: "DATASET_SIZE_LIMIT" });
        return { rows: [] };
    }
    const metadata = rowMetadata[dataset.shape];
    const wrapped = rows.some(
        (row) =>
            isJsonRecord(row) &&
            Object.hasOwn(row, "values") &&
            (Object.hasOwn(row, "key") || Object.keys(row).every((key) => key === "values" || metadata.includes(key))),
    );
    const flat = wrapped ? undefined : flatJsonRows(rows, dataset.shape, issues);
    if (issues.length) return { rows: [] };
    const normalized: unknown[] = flat?.rows ?? rows;
    const observed = jsonFieldEvidence(normalized);
    const fields = { ...dataset.fields };
    const inferred = new Map<string, DataFieldV2>();
    for (const [key, { row, type, nullable, present }] of observed) {
        if (key.length > datasetFieldNameLimit) {
            issues.push({ row, field: key, code: "FIELD_NAME_TOO_LONG" });
            if (issues.length >= issueLimit) break;
        } else if (!Object.hasOwn(fields, key) && writableDatasetField(key))
            inferred.set(key, { type: type ?? "string", required: present === rows.length, nullable });
    }
    if (issues.length) return { rows: [] };
    if (!flat && !inferred.size) return { rows };

    const removedStarter = isBlankStarter(dataset) && inferred.size > 0 && !observed.has("name");
    if (removedStarter) delete fields.name;
    const combined = { ...fields, ...Object.fromEntries(inferred) };
    const columns = flat?.business ?? [...observed.keys()].map((field) => ({ field, header: field }));
    const converted = inferred.size
        ? normalized.map((row) => {
              if (!isJsonRecord(row) || !isJsonRecord(row.values)) return row;
              const values = Object.fromEntries(
                  Object.entries(row.values).map(([field, value]) => [
                      field,
                      inferred.get(field)?.type === "string" && value !== null && typeof value !== "string"
                          ? portableFieldText(value)
                          : value,
                  ]),
              );
              return { ...row, values };
          })
        : normalized;
    return {
        rows: converted,
        plan: {
            fields: combined,
            columns: columns
                .filter(({ field }) => Object.hasOwn(combined, field))
                .map(({ header, field }) => ({ header, field, type: fieldDefinition(combined, field).type })),
            rowKey: flat ? flat.rowKey : "key",
            removedStarter,
            ...(flat?.tree && { tree: flat.tree }),
        },
    };
}

/**
 * File and pasted text are checked against the same byte limit, then validated with the shared field-type and
 * parent-chain rules; any diagnostic blocks applying the whole batch of rows.
 * Tabular and JSON candidates validate new fields and rows together, and import changes neither resource identity nor
 * the draft revision.
 */
export function parseDatasetImport(format: "CSV" | "JSON", text: string, dataset: DatasetV2): DatasetImportResult {
    if (bytes(text) > datasetImportLimit) return failedImport(format, "DATASET_SIZE_LIMIT");
    const content = text.replace(/^\uFEFF/u, "");
    return validatedImport(format, dataset, (issues, lines) =>
        format === "CSV"
            ? mappedRows(() => csvRecords(content, issues), format, dataset, issues, lines)
            : jsonRows(parseImportJson(content), dataset, issues),
    );
}

/**
 * Read actual text column names from the first row, skip records whose entire row is empty, convert other cells by the
 * tabular import rules, and keep diagnostics pointing at worksheet row numbers.
 */
export function parseDatasetSpreadsheet(
    sheet: ReadonlyArray<readonly ExcelCell[]>,
    dataset: DatasetV2,
): DatasetImportResult {
    const header = sheet[0] ?? [];
    if (!header.length || header.some((cell) => typeof cell !== "string" || !cell.trim()))
        return failedImport("Excel", "INVALID_EXCEL_HEADER");
    function* records(): Generator<RecordLine> {
        for (const [index, row] of sheet.entries()) {
            if (index > 0 && row.every((cell) => cell === null)) continue;
            yield {
                line: index + 1,
                cells: row,
            };
        }
    }
    return validatedImport("Excel", dataset, (issues, lines) => mappedRows(records, "Excel", dataset, issues, lines));
}

function failedImport(field: string, code: string): DatasetImportResult {
    return { rows: [], issues: [{ row: 1, field, code }] };
}

function validatedImport(
    format: "CSV" | "JSON" | "Excel",
    dataset: DatasetV2,
    read: (issues: DatasetImportIssue[], lines: number[]) => ImportCandidate,
): DatasetImportResult {
    const issues: DatasetImportIssue[] = [],
        lines: number[] = [];
    const fail = (code: string) => failedImport(format, code);
    const invalidValue = format === "Excel" ? "INVALID_EXCEL" : "INVALID_JSON";
    try {
        const { rows, plan } = read(issues, lines);
        if (!Array.isArray(rows)) return fail("EXPECTED_ROW_ARRAY");
        if (issues.length) return { rows: [], issues };
        const candidate = { ...dataset, fields: plan?.fields ?? dataset.fields, source: { kind: "STATIC", rows } };

        const allowed = new Set([...rowMetadata[dataset.shape], "values"]);
        for (const [i, row] of rows.entries()) {
            const line = lines[i] ?? i + 1;
            // If a row already has enough extra properties, record only the unknown keys that actually exist,
            // avoiding an all-errors mode that first generates a full diagnostic set inside the validator.
            if (row && typeof row === "object" && !Array.isArray(row)) {
                const keys = Object.keys(row);
                if (keys.length >= allowed.size + issueLimit - issues.length) {
                    for (const field of keys) {
                        if (!allowed.has(field)) issues.push({ row: line, field, code: "SCHEMA_VIOLATION" });
                        if (issues.length >= issueLimit) return { rows: [], issues };
                    }
                }
            }
            for (const issue of validateSchema(dataset.shape === "TREE" ? "TreeDataRowV2" : "DataRowV1", row, true)) {
                issues.push({
                    row: line,
                    field: decodeField(issue.path.split("/").pop() || "row"),
                    code: issue.code,
                });
                if (issues.length >= issueLimit) return { rows: [], issues };
            }
        }
        if (!issues.length) {
            try {
                if (canonicalBytes({ kind: "DATASET", document: candidate }).length > datasetImportLimit)
                    return fail("DATASET_SIZE_LIMIT");
            } catch (error) {
                if (error instanceof RangeError || (error instanceof Error && error.message === "Invalid Unicode"))
                    return fail(invalidValue);
                throw error;
            }
            for (const issue of validateDataset(candidate as DatasetV2, "", issueLimit)) {
                const [, , , index, ...path] = issue.path.split("/");
                issues.push({
                    row: lines[Number(index)] ?? Number(index) + 1,
                    field: decodeField(path.at(-1) ?? "row"),
                    code: issue.code,
                });
            }
        }
        return issues.length ? { rows: [], issues } : { rows, issues, ...(plan ? { plan } : {}) };
    } catch (error) {
        if (error instanceof SyntaxError || error instanceof RangeError) return fail(invalidValue);
        throw error;
    }
}

/**
 * The form library's deep copy assigns key by key; drop the prototype only when the object actually has a field named
 * like the prototype accessor, keeping that key as a plain data property.
 * Recursively handle nested objects entering the form through the JSON editor, files, and server drafts without
 * changing their serializable representation.
 */
export function formJson<T>(value: T): T {
    const text = JSON.stringify(value);
    // Ordinary JSON uses the native copy; only when reserved keys are actually present does it convert node by node
    // to protect the form library's property assignment.
    return JSON.parse(
        text,
        text?.includes('"__proto__":')
            ? (_key, node) =>
                  node && typeof node === "object" && Object.hasOwn(node, "__proto__")
                      ? Object.assign(Object.create(null), node)
                      : node
            : undefined,
    );
}
