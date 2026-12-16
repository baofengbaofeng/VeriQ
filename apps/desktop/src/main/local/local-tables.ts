import { requirePresent } from "@veriq/contracts/required";
import { tableCapacityBytes as capacity } from "../../shared/table-transfer";
import { createHash, randomUUID } from "node:crypto";
import { canonicalBytes, validateDataset, validateSchema, type DatasetV2 } from "@veriq/contracts";
import { localComparator, localPageQuery } from "@veriq/runtime/local-storage";
import { pageEditorChoices, projectEditorChoices } from "./local-editor-choices";
import { sourceChoices } from "../recording/recording-choices";
import type { ChoiceSelector, RecordingChoiceSource, TablePageQuery } from "../../shared/local-query";
import { parseSchema } from "../ipc/policy";
import { object } from "../../shared/ipc-payload.js";

type Row = { id: string; value: unknown };
type Entry = {
    owner: string;
    kind: string;
    revision: number;
    expires: number;
    bytes: number;
    rows: Row[];
    terms: string[];
    source?: RecordingChoiceSource;
    editor?: ReturnType<typeof projectEditorChoices>;
};
const ttl = 30 * 60 * 1000;

/**
 * Binary working copies are decoded in the worker thread, limiting transfer bytes first before applying the same full
 * validation and atomic replacement rules as array input.
 */
function decodeRows(input: unknown): unknown {
    if (!(input instanceof Uint8Array)) return input;
    if (input.byteLength > capacity) throw new Error("TABLE_QUERY_CAPACITY");
    try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input));
    } catch {
        throw new Error("INVALID_TABLE_ROWS");
    }
}

/**
 * Selects searchable display columns by the working copy's business type, preferring columns not yet recognized in the
 * mapping table and retaining the relative order of each group in the original table.
 */
function searchText(kind: string, value: unknown) {
    if (kind === "DATASET_FIELDS" && Array.isArray(value) && value.length === 2)
        return strings([value[0], object(value[1]).type]);
    const row = object(value);
    if (kind === "V1_UNDECLARED_FIELDS") return strings([row.name]);
    if (kind === "FORM_ROWS" && Array.isArray(row.terms)) {
        object(value, ["id", "index", "type", "terms", "exact"]);
        if (row.exact != null && typeof row.exact !== "boolean") throw Error("INVALID_TABLE_ROW");
        return strings(row.terms);
    }
    if (kind === "DATASET_ROWS" && Number.isSafeInteger(row.index) && Number(row.index) >= 0)
        return strings([object(row.row).key]);
    if (kind === "IMPORT_MAPPING") return strings([row.header, row.field, row.type]);
    if ((kind === "MESSAGE_TABLE" || kind === "RECORDING_CHOICES") && Array.isArray(row.cells))
        return strings(row.cells.map((cell) => object(cell).text));
    throw new Error("INVALID_TABLE_ROW");
}
function strings(values: unknown[]) {
    if (values.some((value) => typeof value !== "string")) throw new Error("INVALID_TABLE_ROW");
    return values.join("\n").toLowerCase();
}
/**
 * Controlled working copies reside entirely in main-process memory, and identifiers cannot be reused outside the window
 * and workspace. Replacement content is fully validated before the version changes.
 */
export class LocalTables {
    private readonly entries = new Map<string, Entry>();
    constructor(private readonly now = Date.now) {}
    /**
     * All calls share limited action, field, and revision validation, and the caller's workspace authorization is
     * determined by the trusted host before entering this function.
     */
    dispatch(owner: string, input: unknown) {
        const raw = object(input);
        const fields = {
            source: ["source"],
            choices: ["id", "revision", "selector", "query"],
            choice: ["id", "revision", "versionId", "rowId"],
            create: ["kind", "rows"],
            replace: ["id", "revision", "rows"],
            query: ["id", "revision", "query"],
            preflight: ["data"],
            close: ["id"],
        };
        if (typeof raw.action !== "string" || !Object.hasOwn(fields, raw.action))
            throw new Error("IPC_OPERATION_DENIED");
        const action = raw.action as keyof typeof fields;
        object(raw, ["action", "bundleId", "workspaceId", ...fields[action]]);
        if (action === "source")
            return this.create(owner, "RECORDING_SOURCE", [{ id: "source", value: { source: raw.source } }]);
        if (action === "create") return this.create(owner, String(raw.kind), raw.rows);
        if (action === "preflight") return localPreflight(raw.data);
        if (typeof raw.id !== "string" || validateSchema("Id", raw.id).length) throw new Error("IPC_PAYLOAD_INVALID");
        if (action === "close") return this.close(owner, raw.id);
        if (!Number.isSafeInteger(raw.revision) || Number(raw.revision) < 1) throw new Error("INVALID_REVISION");
        if (action === "choice" || action === "choices") {
            const entry = this.get(owner, raw.id, Number(raw.revision));
            if (!entry.source) throw new Error("INVALID_CHOICE_SELECTOR");
            if (action === "choice") {
                if (
                    entry.source.type !== "columns" ||
                    entry.source.versionId !== raw.versionId ||
                    !entry.rows.some((row) => row.id === raw.rowId)
                )
                    throw new Error("INVALID_DATA_COLUMN");
                return true;
            }
            if (entry.source.type === "columns") {
                const page = this.query(owner, raw.id, entry.revision, object(raw.query));
                return { ...page, items: page.items.map((row) => row.value) };
            }
            const rows = sourceChoices(entry.source, object(raw.selector) as ChoiceSelector);
            const { page, size, q } = localPageQuery(object(raw.query));
            const matches = rows.filter((row) => (row.id + " " + row.label).toLowerCase().includes(q));
            return {
                items: matches.slice((page - 1) * size, page * size),
                total: matches.length,
                page,
                size,
                totalPages: Math.ceil(matches.length / size),
            };
        }
        if (action === "replace") return this.replace(owner, raw.id, Number(raw.revision), raw.rows);
        return this.query(owner, raw.id, Number(raw.revision), object(raw.query));
    }
    clear() {
        this.entries.clear();
    }
    sweep() {
        for (const [id, entry] of this.entries) if (entry.expires <= this.now()) this.entries.delete(id);
    }
    private prepare(owner: string, kind: string, snapshot: unknown, previous?: Entry) {
        this.sweep();
        const input = decodeRows(snapshot);
        if (
            ![
                "FORM_ROWS",
                "V1_UNDECLARED_FIELDS",
                "DATASET_FIELDS",
                "DATASET_ROWS",
                "IMPORT_MAPPING",
                "MESSAGE_TABLE",
                "RECORDING_CHOICES",
                "RECORDING_SOURCE",
                "EDITOR_CHOICES",
            ].includes(kind) ||
            !Array.isArray(input) ||
            input.length > 500000
        )
            throw new Error("INVALID_TABLE_ROWS");
        let bytes = canonicalBytes(input).length;
        const remaining = [...this.entries.values()].filter((entry) => entry !== previous);
        if (remaining.length >= 32) throw new Error("TABLE_QUERY_LIMIT");
        if (bytes > capacity || remaining.reduce((sum, entry) => sum + entry.bytes, bytes) > 2 * capacity)
            throw new Error("TABLE_QUERY_CAPACITY");
        const ids = new Set<string>();
        let entries = input.map((item) => {
            const row = object(item, ["id", "value"]);
            if (typeof row.id !== "string" || !row.id.length || row.id.length > 160 || ids.has(row.id))
                throw new Error("INVALID_TABLE_ROW");
            ids.add(row.id);
            return { id: row.id, value: row.value };
        });
        if (kind === "V1_UNDECLARED_FIELDS") {
            if (entries.length !== 1 || entries[0]?.id !== "source") throw Error("INVALID_TABLE_ROW");
            const { declared, keys } = object(entries[0].value, ["declared", "keys"]);
            const names = (input: unknown): input is string[] =>
                Array.isArray(input) &&
                input.length <= 500000 &&
                input.every((name) => typeof name === "string") &&
                new Set(input).size === input.length;
            if (!names(declared) || !names(keys)) throw Error("INVALID_TABLE_ROW");
            const known = new Set(declared);
            entries = keys
                .filter((key) => !known.has(key))
                .map((name) => ({ id: createHash("sha256").update(name).digest("hex"), value: { name } }));
            bytes = Math.max(bytes, canonicalBytes(entries).length);
            if (bytes > capacity || remaining.reduce((sum, entry) => sum + entry.bytes, bytes) > 2 * capacity)
                throw Error("TABLE_QUERY_CAPACITY");
        }
        if (kind === "EDITOR_CHOICES") {
            const used = remaining.reduce((sum, entry) => sum + entry.bytes, 0);
            const editor = projectEditorChoices(entries, Math.min(capacity, 2 * capacity - used));
            return {
                owner,
                kind,
                rows: [],
                terms: [],
                bytes: Math.max(bytes, editor.bytes),
                editor,
                revision: (previous?.revision ?? 0) + 1,
                expires: this.now() + ttl,
            };
        }
        let source: RecordingChoiceSource | undefined;
        if (kind === "RECORDING_SOURCE") {
            if (entries.length !== 1) throw new Error("INVALID_CHOICE_SOURCE");
            const raw = object(object(requirePresent(entries[0]).value).source);
            if (raw.type === "workspace") {
                object(raw, ["type", "document", "variables", "phases", "candidates"]);
                const phases = object(raw.phases, ["steps", "prepare", "SUCCESS", "FAILURE", "CANCELLED"]);
                if (
                    !["steps", "prepare", "SUCCESS", "FAILURE", "CANCELLED"].every((k) => Array.isArray(phases[k])) ||
                    !Array.isArray(raw.candidates)
                )
                    throw new Error("INVALID_CHOICE_SOURCE");
            } else if (raw.type === "columns") {
                object(raw, ["type", "versionId", "document"]);
                if (validateSchema("Id", raw.versionId).length || !raw.document)
                    throw new Error("INVALID_CHOICE_SOURCE");
            } else throw new Error("INVALID_CHOICE_SOURCE");
            if (raw.document !== undefined && validateSchema("DatasetDocument", raw.document).length)
                throw new Error("INVALID_CHOICE_SOURCE");
            source = raw as RecordingChoiceSource;
        }
        const rows = source
            ? source.type === "columns"
                ? sourceChoices(source).map((row) => ({ id: row.id, value: row }))
                : []
            : kind === "RECORDING_CHOICES"
              ? entries.filter((entry) => {
                    const { disabled } = object(entry.value);
                    if (disabled !== undefined && typeof disabled !== "boolean") throw new Error("INVALID_TABLE_ROW");
                    return disabled !== true;
                })
              : entries;
        if (kind === "IMPORT_MAPPING")
            rows.sort((a, b) => Number(!!object(a.value)._known) - Number(!!object(b.value)._known));
        const terms = rows.map((row) => (source ? row.id.toLowerCase() : searchText(kind, row.value)));
        return {
            owner,
            kind,
            rows,
            terms,
            bytes,
            ...(source ? { source } : {}),
            revision: (previous?.revision ?? 0) + 1,
            expires: this.now() + ttl,
        };
    }
    private metadata(id: string, entry: Entry) {
        return { id, revision: entry.revision, expiresAt: new Date(entry.expires).toISOString() };
    }
    create(owner: string, kind: string, rows: unknown) {
        const entry = this.prepare(owner, kind, rows);
        const id = randomUUID();
        this.entries.set(id, entry);
        return this.metadata(id, entry);
    }
    private get(owner: string, id: string, revision?: number) {
        const entry = this.entries.get(id);
        if (!entry || entry.owner !== owner) throw new Error("TABLE_QUERY_NOT_FOUND");
        if (entry.expires <= this.now()) {
            this.entries.delete(id);
            throw new Error("TABLE_QUERY_EXPIRED");
        }
        if (revision !== undefined && revision !== entry.revision) throw new Error("STALE_TABLE_QUERY");
        entry.expires = this.now() + ttl;
        return entry;
    }
    replace(owner: string, id: string, revision: number, rows: unknown) {
        const previous = this.get(owner, id, revision);
        const next = this.prepare(owner, previous.kind, rows, previous);
        this.entries.set(id, next);
        return this.metadata(id, next);
    }
    query(owner: string, id: string, revision: number, query: TablePageQuery) {
        const entry = this.get(owner, id, revision);
        const { page, size, q } = localPageQuery(
            query,
            entry.editor
                ? ["choiceField", "stepIndex", "exactChoice"]
                : entry.kind === "FORM_ROWS"
                  ? ["rowType", "sort"]
                  : ["sort"],
        );
        if (entry.editor) return { revision, ...pageEditorChoices(entry.editor, query, page, size, q) };
        const rowType = query.rowType;
        if (rowType !== undefined && (typeof rowType !== "string" || !rowType || rowType.length > 64))
            throw Error("INVALID_FILTER");
        const start = (page - 1) * size;
        const end = start + size;
        if (query.sort !== undefined) {
            const fields: Record<string, (index: number) => number | boolean | string | undefined> = {
                position: (i) => i,
            };
            if (entry.kind === "FORM_ROWS") {
                fields.type = (i) => String(object(requirePresent(entry.rows[i]).value).type ?? "");
                fields.exact = (i) => object(requirePresent(entry.rows[i]).value).exact as boolean | undefined;
            }
            if (entry.kind === "DATASET_ROWS" && typeof query.sort === "string" && query.sort.length <= 2048) {
                const data = (i: number) => object(object(requirePresent(entry.rows[i]).value).row);
                fields.order = (i) => {
                    const value = data(i).order;
                    return typeof value === "number" ? value : undefined;
                };
                for (const term of query.sort.split(",")) {
                    const key = requirePresent(term.split(":")[0]);
                    if (!/^value[.][A-Za-z_][A-Za-z0-9_.-]{0,159}$/.test(key)) continue;
                    fields[key] = (i) => {
                        const value = object(data(i).values)[key.slice(6)];
                        return typeof value === "number" || typeof value === "boolean" ? value : undefined;
                    };
                }
            }
            const compare = localComparator(query.sort, fields);
            const matches = entry.rows.flatMap((row, index) =>
                (rowType === undefined || object(row.value).type === rowType) && (!q || entry.terms[index]?.includes(q))
                    ? [index]
                    : [],
            );
            const total = matches.length;
            const items = matches
                .sort(compare)
                .slice(start, end)
                .map((i) => requirePresent(entry.rows[i]));
            return { revision, page, size, total, totalPages: Math.ceil(total / size), items };
        }
        const filtered = Boolean(q) || rowType !== undefined;
        const items = filtered ? [] : entry.rows.slice(start, end);
        let total = filtered ? 0 : entry.rows.length;
        // Search retains only matching items on the requested page and accumulates the total in the same result; when
        // past the last page it still returns the real total already computed.
        if (filtered)
            for (const [index, row] of entry.rows.entries()) {
                if (rowType !== undefined && object(row.value).type !== rowType) continue;
                if (q && !entry.terms[index]?.includes(q)) continue;
                if (total >= start && total < end) items.push(row);
                total++;
            }
        return {
            revision,
            page,
            size,
            total,
            totalPages: Math.ceil(total / size),
            items,
        };
    }
    close(owner: string, id: string) {
        this.get(owner, id);
        this.entries.delete(id);
    }
}
/**
 * Import preflight first verifies the candidate document and column mapping, then returns row and field diagnostics
 * through the shared contract; the entire validation completes in main-process memory.
 */
export function localPreflight(input: unknown) {
    const { dataset, columns } = parseSchema("TableImportPreviewRequest", input);
    if (
        dataset?.schemaVersion !== "2.0" ||
        !dataset.source ||
        typeof dataset.source !== "object" ||
        Array.isArray(dataset.source) ||
        dataset.source.kind !== "STATIC" ||
        !Array.isArray(dataset.source.rows) ||
        !dataset.fields ||
        typeof dataset.fields !== "object" ||
        Array.isArray(dataset.fields)
    )
        return { issues: [{ row: 1, field: "row", code: "SCHEMA_VIOLATION" }] };
    const candidate = dataset as unknown as DatasetV2;
    if (canonicalBytes({ kind: "DATASET", document: candidate }).length > 10 * 1024 * 1024)
        return { issues: [{ row: 1, field: "JSON", code: "DATASET_SIZE_LIMIT" }] };
    const issues: { row: number; field: string; code: string }[] = [];
    const headers = new Set<string>(),
        fields = new Set<string>();
    for (const column of columns) {
        if (headers.has(column.header) || fields.has(column.field))
            issues.push({ row: 1, field: column.field, code: "DUPLICATE_COLUMN" });
        if (candidate.fields[column.field]?.type !== column.type)
            issues.push({ row: 1, field: column.field, code: "DATASET_UNKNOWN_FIELD" });
        headers.add(column.header);
        fields.add(column.field);
        if (issues.length >= 100) break;
    }
    if (!issues.length) {
        const structural = validateSchema("DatasetV2", candidate);
        const errors = structural.length ? structural : validateDataset(candidate, "", 100);
        for (const issue of errors.slice(0, 100)) {
            const match = /\/rows\/(\d+)(?:\/.*)?/.exec(issue.path);
            issues.push({
                row: match ? Number(match[1]) + 1 : 1,
                field: issue.path.split("/").pop() || "row",
                code: issue.code,
            });
        }
    }
    return { issues: issues.slice(0, 100) };
}
