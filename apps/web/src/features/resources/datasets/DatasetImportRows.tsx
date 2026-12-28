import { datasetFieldNameLimit } from "@veriq/contracts";
import { exportBatches } from "../../../lib/page-query";
import { rowSortFields } from "./row-sorting";
import { Tooltip } from "../../../components/Tooltip";
import { Spinner } from "../../../components/Spinner";
import { TableResetButton } from "../../../components/TableFilters";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useId, useRef, useState } from "react";
import { useDropzone } from "react-dropzone";
import { Radio, Section } from "@veriq/ui";
import type { DataRowV2, DatasetV2 } from "@veriq/contracts";
import { Select, SelectItem } from "../../../components/Select";
import { SearchCombobox } from "../../../components/SearchCombobox";
import { Button } from "../../../components/Button";
import { useOperationFeedback } from "../../../components/operation-feedback";
import { tx, useAppLocale } from "../../../i18n/locale";
import {
    isIdentifierField,
    TableViewport,
    Table,
    TableStateCell,
    DataTable,
    TableBody,
    TablePagination,
    type TableDataView,
    type TableExportColumn,
} from "../../../components/table-view";
import {
    useTemporaryTable,
    TemporaryTableStatus,
    useTemporaryTableTransport,
} from "../../temporary-tables/temporary-table";
import {
    datasetImportColumns,
    datasetImportLimit,
    parseDatasetImport,
    renameDatasetImportField,
    type DatasetImportIssue,
    type DatasetImportPlan,
    type DatasetImportResult,
} from "./dataset-import";
import { datasetTypeLabel } from "./field-type";

const acceptedFile = { CSV: ".csv", JSON: ".json", EXCEL: ".xlsx" };
type FileFormat = keyof typeof acceptedFile;
type ImportFormat = FileFormat | "TEXT";
type ImportSource = { file: File; format: FileFormat } | { text: string; format: Exclude<ImportFormat, "EXCEL"> };
const formatOptions = ["CSV", "JSON", "EXCEL", "TEXT"] as const;
const importSizeMiB = datasetImportLimit / (1024 * 1024);

function previewIssues(decision: { issues: DatasetImportIssue[] }) {
    if (
        !Array.isArray(decision?.issues) ||
        decision.issues.some(
            (issue) =>
                !Number.isInteger(issue?.row) || typeof issue.field !== "string" || typeof issue.code !== "string",
        )
    )
        throw new Error(tx("Incomplete import preview"));
    return decision.issues;
}

function ImportIssues({ issues, inline = false, id }: { issues: DatasetImportIssue[]; inline?: boolean; id?: string }) {
    const messages = new Set(
        issues.map(({ row, field, code }) =>
            [row, field, code === "FIELD_NAME_TOO_LONG" ? tx("Correct overlong import field") : code].join(" · "),
        ),
    );
    return (
        <ul id={id} role={inline ? "alert" : undefined}>
            {[...messages].map((message) => (
                <li key={message}>{message}</li>
            ))}
        </ul>
    );
}

function readImportFile(file: File, signal: AbortSignal, progress: (value: number) => void) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        const abort = () => reader.abort();
        signal.addEventListener("abort", abort, { once: true });
        reader.onloadend = () => signal.removeEventListener("abort", abort);
        reader.onprogress = (event) => {
            if (event.lengthComputable && event.total > 0) progress(Math.floor((event.loaded / event.total) * 100));
        };
        reader.onload = () => {
            progress(100);
            resolve(reader.result as ArrayBuffer);
        };
        reader.onerror = () => reject(new Error("FILE_READ_FAILED"));
        reader.onabort = () => reject(signal.reason);
        reader.readAsArrayBuffer(file);
    });
}

type ImportPreviewRow = { row: DataRowV2; index: number };
type ImportMapping = DatasetImportPlan["columns"][number];
type RenameResult = true | string | DatasetImportIssue[];
type ImportPreviewColumn = TableExportColumn<ImportPreviewRow> & {
    id: string;
    mapping?: ImportMapping;
};

function ImportPreviewSearch({
    id,
    label,
    view,
    options,
    busy,
    error,
    emptyLabel,
}: {
    id: string;
    label: string;
    view: Pick<TableDataView<never>, "search" | "setSearch">;
    options: { id: string; label: string }[];
    busy: boolean;
    error: unknown;
    emptyLabel: string;
}) {
    return (
        <div className="vq-dataset-import-search">
            <SearchCombobox
                id={id}
                value={view.search}
                label={view.search}
                options={busy ? [] : options}
                search={view.search}
                onSearch={view.setSearch}
                onChange={view.setSearch}
                onReset={() => {}}
                placeholder={label}
                toggleLabel={label}
                loadingLabel={tx("正在加载 / Loading…")}
                emptyLabel={emptyLabel}
                busy={busy}
                error={error}
                portal
            />
        </div>
    );
}

function ImportColumnName({
    mapping,
    editing,
    busy,
    onEdit,
    onClose,
    onRename,
}: {
    mapping: ImportMapping;
    editing: boolean;
    busy: boolean;
    onEdit: () => void;
    onClose: () => void;
    onRename: (name: string) => Promise<RenameResult>;
}) {
    const [name, setName] = useState(mapping.field);
    // A repeated rejection still needs to move focus back from the Save button.
    const [error, setError] = useState<{ message: Exclude<RenameResult, true> }>();
    const message = name.length > datasetFieldNameLimit ? tx("Dataset field too long") : error?.message;
    const messageId = useId();
    const editor = useRef<HTMLFieldSetElement>(null);
    const input = useRef<HTMLInputElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const restoreFocus = useRef(false);
    useLayoutEffect(() => {
        if (error && !busy) input.current?.focus({ preventScroll: true });
    }, [error, busy]);
    useLayoutEffect(() => {
        if (editing) {
            editor.current?.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
            input.current?.focus({ preventScroll: true });
            input.current?.select();
        } else if (restoreFocus.current) {
            trigger.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
            trigger.current?.focus({ preventScroll: true });
            restoreFocus.current = false;
        }
    }, [editing]);
    useEffect(() => {
        if (!editing) return;
        const handleEscape = (event: KeyboardEvent) => {
            if (event.key !== "Escape" || !(event.target instanceof Node) || !editor.current?.contains(event.target))
                return;
            event.preventDefault();
            event.stopPropagation();
            if (!busy) {
                restoreFocus.current = true;
                onClose();
            }
        };
        window.addEventListener("keydown", handleEscape, true);
        return () => window.removeEventListener("keydown", handleEscape, true);
    }, [busy, editing, onClose]);
    async function save() {
        if (busy) return;
        const result = await onRename(name);
        if (result === true) {
            restoreFocus.current = true;
            onClose();
        } else setError({ message: result });
    }
    return editing ? (
        <fieldset
            ref={editor}
            aria-label={tx("Dataset field")}
            className="vq-dataset-import-column-editor vq-field"
            data-invalid={message ? "true" : undefined}
            onBlur={(event) => {
                const group = event.currentTarget;
                if (busy || group.contains(event.relatedTarget)) return;
                // Let Tab reach its destination before removing the focused control inside a Sheet.
                requestAnimationFrame(() => {
                    if (editor.current === group && !group.contains(document.activeElement)) onClose();
                });
            }}
            onMouseDown={(event) => {
                // Keep focus inside the editor until click, even when the browser doesn't focus buttons.
                if (event.target instanceof Element && event.target.closest("button")) event.preventDefault();
            }}
        >
            <input
                ref={input}
                value={name}
                size={Math.max(1, name.length)}
                disabled={busy}
                aria-label={tx("Dataset field")}
                aria-invalid={message ? true : undefined}
                aria-describedby={message ? messageId : undefined}
                onChange={(event) => {
                    setName(event.target.value);
                    setError(undefined);
                }}
                onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        event.stopPropagation();
                        void save();
                    }
                }}
            />
            {typeof message === "string" ? (
                <span id={messageId} role="alert">
                    {message}
                </span>
            ) : (
                message && <ImportIssues id={messageId} issues={message} inline />
            )}
            <Tooltip content={tx("Save")}>
                <button
                    data-vq-icon-only=""
                    type="button"
                    disabled={busy}
                    aria-label={tx("Save")}
                    onClick={() => void save()}
                >
                    <span aria-hidden="true">✓</span>
                </button>
            </Tooltip>
            <Tooltip content={tx("Cancel")}>
                <button
                    data-vq-icon-only=""
                    type="button"
                    disabled={busy}
                    aria-label={tx("Cancel")}
                    onClick={() => {
                        restoreFocus.current = true;
                        onClose();
                    }}
                >
                    <span aria-hidden="true">×</span>
                </button>
            </Tooltip>
        </fieldset>
    ) : (
        <button
            ref={trigger}
            type="button"
            className="vq-dataset-import-column-name"
            disabled={busy}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
                setName(mapping.field);
                setError(undefined);
                onEdit();
            }}
        >
            {mapping.field}
        </button>
    );
}

/**
 * Query the visible header mappings and records independently, then project them into one table.
 */
function ImportRowPreview({
    rows,
    plan,
    fields,
    tree,
    allowTableExport,
    readOnly,
    renaming,
    onRename,
    editing,
    setEditing,
    onReadyChange,
}: {
    rows: DataRowV2[];
    plan?: DatasetImportPlan;
    fields: DatasetV2["fields"];
    tree: boolean;
    allowTableExport: boolean;
    readOnly: boolean;
    renaming: boolean;
    onRename: (previous: string, name: string) => Promise<RenameResult>;
    editing: string | undefined;
    setEditing: React.Dispatch<React.SetStateAction<string | undefined>>;
    onReadyChange: (ready: boolean) => void;
}) {
    const rowSearchId = useId();
    const columnSearchId = useId();
    const indexed = useMemo(() => rows.map((row, index) => ({ row, index })), [rows]);
    const state = useTemporaryTable(indexed, {
        kind: "DATASET_ROWS",
        sorting: { table: "importRows", fields: rowSortFields(tree, Object.entries(fields)) },
    });
    const mappings = useMemo(() => datasetImportColumns(plan, fields), [plan, fields]);
    const mapped = useTemporaryTable(mappings, { kind: "IMPORT_MAPPING", enabled: mappings.length > 0 });
    // Preflight does not guarantee that either preview page can be read. Keep the action outside the table
    // disabled while a query is pending, has failed or belongs to a preview that has been closed.
    const ready = !state.busy && !mapped.busy && !state.error && !mapped.error;
    useLayoutEffect(() => {
        onReadyChange(ready);
        return () => onReadyChange(false);
    }, [onReadyChange, ready]);
    const editedColumnVisible = mapped.view.rows.some(({ header }) => `field:${header}` === editing);
    useEffect(() => {
        if (editing && !mapped.busy && !editedColumnVisible) setEditing(undefined);
    }, [editing, mapped.busy, editedColumnVisible, setEditing]);
    const fixedColumns: ImportPreviewColumn[] = [
        {
            id: "key",
            label: tx("数据行 Key / Row key"),
            value: ({ row }) => row.key,
        },
    ];
    if (tree) {
        fixedColumns.push(
            {
                id: "parent",
                label: tx("Parent node"),
                value: ({ row }) => ("parentKey" in row ? row.parentKey : undefined),
            },
            {
                id: "order",
                label: tx("Sibling order"),
                value: ({ row }) => ("order" in row ? row.order : undefined),
            },
        );
    }
    function mappingColumn(mapping: ImportMapping): ImportPreviewColumn {
        const { field } = mapping;
        return {
            id: `field:${mapping.header}`,
            label: field,
            mapping,
            value: ({ row }) => {
                const value = Object.hasOwn(row.values, field) ? row.values[field] : undefined;
                return typeof value === "object" ? JSON.stringify(value) : value;
            },
        };
    }
    const columns = [...fixedColumns, ...mapped.view.rows.map(mappingColumn)];
    // The preview pages its column mappings independently from its rows.
    async function exportColumns(signal: AbortSignal) {
        const result = [...fixedColumns];
        if (mapped.view.filteredCount) {
            if (!mapped.view.exportSource) throw new Error("Unavailable column mappings");
            for await (const batch of exportBatches(mapped.view.exportSource, mapped.view.filteredCount, signal))
                result.push(...batch.map(mappingColumn));
        }
        return result;
    }
    const loading = (state.busy && !state.view.rows.length) || (mapped.busy && !mapped.view.rows.length);
    const columnPages = mappings.length > mapped.view.pageSize;
    const noMatchingColumns = mapped.view.filteredCount === 0;
    return (
        <DataTable
            label={tx("Import preview")}
            view={{
                ...state.view,
                exportSource: state.view.exportSource && {
                    ...state.view.exportSource,
                    key: JSON.stringify([state.view.exportSource.key, mapped.view.exportSource?.key]),
                },
            }}
            busy={state.busy || mapped.busy}
            exportAllowed={allowTableExport && !mapped.error}
            exportColumns={exportColumns}
            beforeDownload={
                <>
                    <ImportPreviewSearch
                        id={rowSearchId}
                        label={tx("Search row keys")}
                        view={state.view}
                        options={state.view.rows.map(({ row }) => ({ id: row.key, label: row.key }))}
                        busy={state.busy}
                        error={state.error}
                        emptyLabel={tx("No matching rows.")}
                    />
                    {mappings.length > 0 && (
                        <ImportPreviewSearch
                            id={columnSearchId}
                            label={tx("Search column mappings")}
                            view={mapped.view}
                            options={mapped.view.rows.map(({ header, field }) => ({
                                id: field,
                                label: header === field ? field : `${header} → ${field}`,
                            }))}
                            busy={mapped.busy}
                            error={mapped.error}
                            emptyLabel={tx("No matching column mappings.")}
                        />
                    )}
                    <TableResetButton
                        onReset={() => {
                            state.view.revealPage(1);
                            mapped.view.revealPage(1);
                        }}
                    />
                </>
            }
            filters={
                (columnPages || noMatchingColumns) && (
                    <div className="vq-dataset-import-column-controls">
                        {columnPages && (
                            <TablePagination
                                view={mapped.view}
                                label={tx("Import column pagination")}
                                busy={mapped.busy}
                            />
                        )}
                        {noMatchingColumns && <span role="status">{tx("No matching column mappings.")}</span>}
                    </div>
                )
            }
        >
            {state.error && (
                <TemporaryTableStatus state={state} retryLabel={tx("Retry row preview")} retryFocusId={rowSearchId} />
            )}
            {mapped.error && (
                <TemporaryTableStatus
                    state={mapped}
                    retryLabel={tx("Retry column mappings")}
                    retryFocusId={columnSearchId}
                />
            )}
            <TableViewport className="vq-dataset-import-preview" pinEdges={false}>
                <Table aria-label={tx("Import preview")}>
                    <thead>
                        <tr>
                            {columns.map(({ id, label, mapping }) => (
                                <th
                                    key={id}
                                    scope="col"
                                    className={id === "order" ? "vq-table-center vq-table-compact" : undefined}
                                >
                                    {mapping ? (
                                        <div className="vq-dataset-import-field-heading">
                                            {readOnly ? (
                                                <span>{mapping.field}</span>
                                            ) : (
                                                <ImportColumnName
                                                    mapping={mapping}
                                                    editing={editing === id}
                                                    busy={renaming}
                                                    onEdit={() => setEditing(id)}
                                                    onClose={() =>
                                                        setEditing((current) => (current === id ? undefined : current))
                                                    }
                                                    onRename={async (name) => {
                                                        const result = await onRename(mapping.field, name);
                                                        if (result !== true) return result;
                                                        if (
                                                            mapped.view.search.trim() === mapping.field &&
                                                            name !== mapping.field
                                                        )
                                                            mapped.view.setSearch(name);
                                                        return true;
                                                    }}
                                                />
                                            )}{" "}
                                            <span>({datasetTypeLabel(mapping.type)})</span>
                                        </div>
                                    ) : (
                                        label
                                    )}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <TableBody columns={columns.length} loading={loading && !state.error && !mapped.error}>
                        {!state.busy && !state.error && state.view.filteredCount === 0 && (
                            <tr>
                                <TableStateCell colSpan={columns.length}>
                                    {tx(state.view.search.trim() ? "No matching rows." : "No dataset rows.")}
                                </TableStateCell>
                            </tr>
                        )}
                        {state.view.rows.map((record) => (
                            <tr key={record.index}>
                                {columns.map(({ id, mapping, value }) => (
                                    <td
                                        key={id}
                                        data-vq-identifier={
                                            id === "key" ||
                                            id === "parent" ||
                                            isIdentifierField(mapping?.field) ||
                                            undefined
                                        }
                                    >
                                        {String(value(record) ?? "")}
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </TableBody>
                </Table>
            </TableViewport>
        </DataTable>
    );
}

function ImportPlanNotes({ plan }: { plan: DatasetImportPlan }) {
    return (
        <>
            {plan.tree && (
                <p>
                    {tx("Parent key uses column {{header}}.", { header: plan.tree.parentKey })}{" "}
                    {plan.tree.order === null
                        ? tx("Sibling order will be generated within each parent group in file order.")
                        : tx("Sibling order uses column {{header}}.", { header: plan.tree.order })}
                </p>
            )}
            {plan.removedStarter && <p>{tx("The blank starter field name will be removed.")}</p>}
        </>
    );
}

/**
 * Preflight results are bound to the current fields and draft snapshot; changes to input, format, or the original
 * draft invalidate old results. The selection sequence around file-read completion isolates slower async reads,
 * ensuring an earlier file choice cannot overwrite text pasted later or a subsequently chosen file.
 * Preflighted fields and rows are delivered together to the apply operation, and structured JSON still uses the
 * current draft's field declarations.
 */
export function ImportRows({
    dataset,
    apply,
    readOnly,
    allowTableExport,
    standalone = false,
    draftActions,
}: {
    dataset: Extract<DatasetV2, { source: { kind: "STATIC" } }>;
    apply: (rows: DataRowV2[], fields: DatasetV2["fields"]) => void;
    readOnly: boolean;
    allowTableExport: boolean;
    standalone?: boolean;
    draftActions?: ReactNode;
}) {
    useAppLocale();
    const formatId = useId();
    const guidanceId = useId();
    const uploadHintId = useId();
    const formatLabel = tx("Import format");
    const { showFailure } = useOperationFeedback();
    const chooseFile = useRef<HTMLButtonElement>(null);
    const transport = useTemporaryTableTransport();
    const previewRequest = useRef<AbortController>();
    const textTimer = useRef<number>();
    const [format, setFormat] = useState<ImportFormat>("CSV"),
        [text, setText] = useState("");
    const [selectedFile, setSelectedFile] = useState<File>();
    const [fileProgress, setFileProgress] = useState<number>();
    const [dragging, setDragging] = useState(false);
    const [preview, setPreview] = useState<{ baseline: string; result: DatasetImportResult }>();
    const [previewReady, setPreviewReady] = useState(false);
    const [error, setError] = useState(""),
        [pending, setPending] = useState<"preview" | "rename">(),
        [editingColumn, setEditingColumn] = useState<string>();
    const textarea = useRef<HTMLTextAreaElement>(null);
    useEffect(
        () => () => {
            window.clearTimeout(textTimer.current);
            previewRequest.current?.abort();
        },
        [],
    );
    const baseline = useMemo(() => JSON.stringify(dataset), [dataset]),
        result = preview?.baseline === baseline ? preview.result : undefined;
    const fileExtension = format === "TEXT" ? undefined : acceptedFile[format];
    const clear = () => {
        window.clearTimeout(textTimer.current);
        previewRequest.current?.abort();
        setPreview(undefined);
        setEditingColumn(undefined);
        setError("");
        setPending(undefined);
        setFileProgress(undefined);
    };
    // Switching format cancels the selected file and any pending read; pasted content in the separate tab does not
    // participate in preflight as file content for the new format.
    const changeFormat = (next: ImportFormat) => {
        clear();
        setSelectedFile(undefined);
        setDragging(false);
        if (standalone || selectedFile) setText("");
        setFormat(next);
        if (!standalone && !selectedFile && next !== "EXCEL" && text.trim()) scheduleTextPreview(text, next);
    };
    // When the ancestor field group is disabled, both text and file controls refuse preflight or apply, and drag and
    // drop cannot bypass the read-only and saving control restrictions.
    const isLocked = () => readOnly || inputRef.current?.matches(":disabled") || textarea.current?.matches(":disabled");
    function acceptFiles(files: File[]) {
        const file = files[0];
        if (isLocked() || format === "TEXT" || !file) return;
        const extension = acceptedFile[format];
        clear();
        setSelectedFile(undefined);
        if (standalone && format === "EXCEL" && files.length === 1 && /\.xls$/iu.test(file.name)) {
            showFailure(tx("For .xls files, save as .xlsx or export as CSV"), chooseFile.current);
            return;
        }
        if (files.length !== 1 || !file.name.toLowerCase().endsWith(extension)) {
            showFailure(tx("Choose one {{extension}} file.", { extension }), chooseFile.current);
            return;
        }
        if (file.size > datasetImportLimit) {
            showFailure("DATASET_SIZE_LIMIT", chooseFile.current);
            return;
        }
        setSelectedFile(file);
        setFileProgress(0);
        void readPreview({ file, format });
    }
    const { getInputProps, getRootProps, inputRef, open, clearFiles } = useDropzone({
        // The file picker and drag-and-drop hand files to the same preflight entry, with format and size checks
        // reusing existing judgments and returning localized errors.
        onDrop: (files) => {
            setDragging(false);
            acceptFiles(files);
            clearFiles();
        },
        getFilesFromEvent: async (event) => {
            if (Array.isArray(event)) return [];
            if ("dataTransfer" in event) return Array.from(event.dataTransfer?.files ?? []);
            return event.target instanceof HTMLInputElement ? Array.from(event.target.files ?? []) : [];
        },
        noClick: true,
        noKeyboard: true,
        noPaste: true,
        useFsAccessApi: false,
        disabled: readOnly,
    });
    function scheduleTextPreview(contents: string, textFormat: Exclude<ImportFormat, "EXCEL">) {
        if (!contents.trim()) return;
        textTimer.current = window.setTimeout(() => void readPreview({ text: contents, format: textFormat }), 300);
    }

    async function readPreview(source: ImportSource) {
        if (!transport || isLocked()) return;
        const controller = new AbortController();
        const { signal } = controller;
        previewRequest.current = controller;
        setPending("preview");
        try {
            let candidate: DatasetImportResult;
            if ("file" in source) {
                const bytes = await readImportFile(source.file, signal, setFileProgress);
                signal.throwIfAborted();
                if (source.format === "EXCEL") {
                    const { readDatasetExcel } = await import("./dataset-excel");
                    signal.throwIfAborted();
                    candidate = await readDatasetExcel(bytes, dataset);
                } else {
                    let contents: string;
                    try {
                        contents = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
                    } catch (error) {
                        if (!(error instanceof TypeError)) throw error;
                        showFailure(tx("Save the file as UTF-8 and try again."), chooseFile.current);
                        return;
                    }
                    if (!standalone) setText(contents);
                    candidate = parseDatasetImport(source.format, contents, dataset);
                }
            } else {
                const parser =
                    source.format === "TEXT"
                        ? /^[[{]/u.test(source.text.trimStart())
                            ? "JSON"
                            : "CSV"
                        : source.format;
                candidate = parseDatasetImport(parser, source.text, dataset);
            }
            signal.throwIfAborted();
            // Input file decoding preserves original numeric precision and newlines; field types, all row keys, and
            // tree parent chains are preflighted independently by the trusted backend, and browser results cannot
            // substitute for business validation.
            if (!candidate.issues.length) {
                const decision = await transport.preflight(
                    {
                        ...dataset,
                        fields: candidate.plan?.fields ?? dataset.fields,
                        source: { kind: "STATIC", rows: candidate.rows },
                    },
                    candidate.plan?.columns ?? [],
                    signal,
                );
                const issues = previewIssues(decision);
                if (issues.length) candidate = { rows: [], issues };
            }
            if (signal.aborted) return;
            // A file selection is a discrete action. Keep live text feedback inline while the user is typing.
            if ("file" in source && candidate.issues.length) {
                showFailure(
                    candidate.issues.every((issue) => issue.code === "INVALID_EXCEL_HEADER")
                        ? "Check the Excel header"
                        : { text: "Check the import file", details: <ImportIssues issues={candidate.issues} /> },
                    chooseFile.current,
                );
                return;
            }
            setPreview({ baseline, result: candidate });
        } catch (failure) {
            if (signal.aborted) return;
            const message = failure instanceof Error ? failure.message : "FILE_READ_FAILED";
            if ("file" in source) showFailure(message, chooseFile.current);
            else setError(message);
        } finally {
            if (!signal.aborted) setPending(undefined);
        }
    }

    async function renameField(previous: string, name: string): Promise<RenameResult> {
        if (!result || !transport || pending || isLocked()) return tx("Dataset field unavailable");
        const candidate = renameDatasetImportField(result, dataset.fields, previous, name);
        if (!candidate)
            return Object.hasOwn(result.plan?.fields ?? dataset.fields, name)
                ? tx("Duplicate dataset field name")
                : tx("Dataset field name format");
        if (candidate === result) return true;
        const controller = new AbortController();
        previewRequest.current = controller;
        setPending("rename");
        setError("");
        try {
            const decision = await transport.preflight(
                {
                    ...dataset,
                    fields: candidate.plan?.fields ?? dataset.fields,
                    source: { kind: "STATIC", rows: candidate.rows },
                },
                candidate.plan?.columns ?? [],
                controller.signal,
            );
            if (controller.signal.aborted) return tx("Dataset field unavailable");
            const issues = previewIssues(decision);
            if (issues.length) return issues;
            setPreview((latest) => (latest?.result === result ? { baseline, result: candidate } : latest));
            return true;
        } catch (failure) {
            return failure instanceof Error ? failure.message : "FILE_READ_FAILED";
        } finally {
            if (!controller.signal.aborted) setPending(undefined);
        }
    }
    const applyButton = (
        <Button
            disabled={readOnly || !!pending || !!editingColumn || !previewReady || !result || !!result.issues.length}
            onClick={() => {
                if (isLocked() || pending || editingColumn || !previewReady || !result || result.issues.length) return;
                apply(result.rows, result.plan?.fields ?? dataset.fields);
                clear();
                setText("");
                setSelectedFile(undefined);
            }}
        >
            {tx("Apply import")}
        </Button>
    );
    const guidance =
        format === "TEXT"
            ? tx("Paste CSV with headers or a JSON array of row objects. Up to {{size}} MiB.", { size: importSizeMiB })
            : format === "JSON"
              ? tx(
                    standalone
                        ? "Choose a JSON file with an array of row objects."
                        : "Paste a JSON array of row objects.",
                )
              : [
                    tx(format === "CSV" ? "CSV headers and inferred types" : "Excel header and types"),
                    dataset.shape === "TREE" && tx("Tree import order guidance"),
                    tx("Import reserved column guidance"),
                ]
                    .filter(Boolean)
                    .join(" ");
    const body = (
        <div className="vq-dataset-import-body">
            <p id={guidanceId} className="vq-dataset-import-guidance">
                {guidance}
            </p>
            <div className={standalone ? "vq-dataset-import-radio-source" : "vq-dataset-import-sources"}>
                {standalone ? (
                    <div
                        className="vq-dataset-import-formats"
                        role="radiogroup"
                        aria-label={formatLabel}
                        aria-describedby={guidanceId}
                    >
                        <div className="vq-dataset-import-options">
                            {formatOptions.map((option) => (
                                <label key={option}>
                                    <Radio
                                        name={formatId}
                                        value={option}
                                        checked={format === option}
                                        disabled={readOnly}
                                        onChange={() => changeFormat(option)}
                                    />
                                    {option === "TEXT" ? tx("Text") : option === "EXCEL" ? "Excel" : option}
                                </label>
                            ))}
                        </div>
                    </div>
                ) : (
                    <label htmlFor={formatId}>
                        {formatLabel}
                        <Select
                            id={formatId}
                            aria-label={formatLabel}
                            aria-describedby={guidanceId}
                            appearance="default-dropdown"
                            size="compact"
                            disabled={readOnly}
                            escapeClosesSelectOnly
                            value={format}
                            onValueChange={(value) => changeFormat(value as FileFormat)}
                        >
                            <SelectItem value="CSV">CSV</SelectItem>
                            <SelectItem value="JSON">JSON</SelectItem>
                            <SelectItem value="EXCEL">{tx("Excel (.xlsx)")}</SelectItem>
                        </Select>
                    </label>
                )}
                {fileExtension && (
                    <div className="vq-dataset-import-file">
                        {!standalone && <span>{tx("Import file")}</span>}
                        <input
                            key={format}
                            {...getInputProps({
                                "aria-label": tx("Import file"),
                                disabled: readOnly,
                                accept: fileExtension,
                                hidden: true,
                                multiple: false,
                                style: undefined,
                            })}
                        />
                        <fieldset
                            {...getRootProps({
                                className: "vq-dataset-control-lock",
                                role: "group",
                                onDragOver: (event) => {
                                    if (!event.dataTransfer.types.includes("Files")) return;
                                    setDragging(true);
                                },
                                onDragLeave: (event) => {
                                    const next = event.relatedTarget;
                                    if (!(next instanceof Node) || !event.currentTarget.contains(next))
                                        setDragging(false);
                                },
                            })}
                            onDragOverCapture={(event) => {
                                if (!isLocked() || !event.dataTransfer.types.includes("Files")) return;
                                event.preventDefault();
                                event.stopPropagation();
                                event.dataTransfer.dropEffect = "none";
                                setDragging(false);
                            }}
                            onDropCapture={(event) => {
                                if (!isLocked() || !event.dataTransfer.types.includes("Files")) return;
                                event.preventDefault();
                                event.stopPropagation();
                                setDragging(false);
                            }}
                        >
                            <button
                                ref={chooseFile}
                                type="button"
                                className="vq-dataset-dropzone"
                                data-dragging={dragging || undefined}
                                aria-label={tx("Choose import file")}
                                aria-describedby={uploadHintId}
                                disabled={readOnly}
                                onClick={open}
                            >
                                <span className="vq-dataset-upload-icon">
                                    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none">
                                        <path
                                            d="M12 16V4m-5 5 5-5 5 5M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"
                                            stroke="currentColor"
                                            strokeWidth="1.5"
                                            strokeLinecap="round"
                                            strokeLinejoin="round"
                                        />
                                    </svg>
                                </span>
                                <span
                                    className="vq-dataset-upload-title"
                                    data-selected={!!selectedFile || undefined}
                                    aria-live="polite"
                                >
                                    {selectedFile?.name ?? tx("Drop a file here or browse")}
                                </span>
                                <span id={uploadHintId} className="vq-dataset-upload-hint">
                                    {tx("{{extension}} file · up to {{size}} MiB", {
                                        extension: fileExtension,
                                        size: importSizeMiB,
                                    })}
                                </span>
                            </button>
                            {fileProgress !== undefined && (
                                <div className="vq-dataset-upload-progress" data-filled={fileProgress >= 60}>
                                    <progress aria-label={tx("Import file progress")} value={fileProgress} max={100} />
                                    <span aria-hidden="true">{fileProgress}%</span>
                                </div>
                            )}
                        </fieldset>
                    </div>
                )}
            </div>
            {(format === "TEXT" || (!standalone && format !== "EXCEL")) && (
                <label className="vq-dataset-import-text">
                    {!standalone && tx("Import text")}
                    <textarea
                        ref={textarea}
                        disabled={readOnly}
                        aria-label={tx("Import text")}
                        aria-describedby={guidanceId}
                        value={text}
                        onChange={(e) => {
                            const contents = e.target.value;
                            clear();
                            setSelectedFile(undefined);
                            setText(contents);
                            scheduleTextPreview(contents, format);
                        }}
                    />
                </label>
            )}
            {pending === "preview" && (fileProgress === undefined || fileProgress === 100) && (
                <Spinner label={tx("Checking import…")} size="compact" />
            )}
            {error && <p role="alert">{error}</p>}
            {result &&
                (result.issues.length ? (
                    <ImportIssues issues={result.issues} inline />
                ) : (
                    <>
                        {result.plan && <ImportPlanNotes plan={result.plan} />}
                        <ImportRowPreview
                            rows={result.rows}
                            plan={result.plan}
                            fields={dataset.fields}
                            tree={dataset.shape === "TREE"}
                            allowTableExport={allowTableExport && !readOnly}
                            readOnly={readOnly}
                            renaming={pending === "rename"}
                            onRename={renameField}
                            editing={editingColumn}
                            setEditing={setEditingColumn}
                            onReadyChange={setPreviewReady}
                        />
                    </>
                ))}
            {draftActions ? (
                <div className="vq-actions vq-dataset-draft-actions vq-dataset-import-actions">
                    {applyButton}
                    {draftActions}
                </div>
            ) : (
                <div className="vq-dataset-import-actions">{applyButton}</div>
            )}
        </div>
    );
    return standalone ? body : <Section title={tx("Import rows")}>{body}</Section>;
}
