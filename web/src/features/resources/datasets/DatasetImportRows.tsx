import { useEffect, useMemo, useId, useRef, useState } from "react";
import { useDropzone } from "react-dropzone";
import { Button, Section } from "@veriq/ui";
import type { DataRowV2, DatasetV2 } from "@veriq/contracts";
import { Select, SelectItem } from "../../../components/Select";
import { tx, useAppLocale } from "../../../i18n/locale";
import { DataTable } from "../../../components/table-view";
import {
    useTemporaryTable,
    TemporaryTableStatus,
    useTemporaryTableTransport,
} from "../../temporary-tables/temporary-table";
import {
    datasetImportLimit,
    parseDatasetImport,
    type DatasetImportPlan,
    type DatasetImportResult,
} from "./dataset-import";

const acceptedFile = { CSV: ".csv", JSON: ".json", EXCEL: ".xlsx" };
type FileFormat = keyof typeof acceptedFile;
type ImportFormat = FileFormat | "TEXT";
const formatOptions = ["CSV", "JSON", "EXCEL", "TEXT"] as const;
const importSizeMiB = datasetImportLimit / (1024 * 1024);

/**
 * The import-row preview and the dataset working copy use the same backend query protocol; paging and search change
 * only the current query page and neither apply imports nor save a permanent draft.
 */
function ImportRowPreview({ rows, allowTableExport }: { rows: DataRowV2[]; allowTableExport: boolean }) {
    const indexed = useMemo(() => rows.map((row, index) => ({ row, index })), [rows]);
    const state = useTemporaryTable(indexed, { kind: "DATASET_ROWS" });
    return (
        <DataTable
            label={tx("Import preview")}
            view={state.view}
            busy={state.busy}
            searchLabel={tx("Search row keys")}
            exportAllowed={allowTableExport}
            exportColumns={[
                { label: tx("数据行 key / Row key"), value: ({ row }) => row.key },
                { label: tx("Value"), value: ({ row }) => JSON.stringify(row.values) },
            ]}
        >
            <TemporaryTableStatus state={state} />
            <div className="table-scroll vq-dataset-import-preview">
                <table aria-label={tx("Import preview")}>
                    <thead>
                        <tr>
                            <th scope="col">{tx("数据行 key / Row key")}</th>
                            <th scope="col">{tx("Value")}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {!state.busy && !state.error && state.view.filteredCount === 0 && (
                            <tr>
                                <td className="vq-table-empty" colSpan={2}>
                                    {tx("No dataset rows.")}
                                </td>
                            </tr>
                        )}
                        {state.view.rows.map(({ row, index }) => (
                            <tr key={index}>
                                <td>{row.key}</td>
                                <td>
                                    <pre>{JSON.stringify(row, null, 2)}</pre>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </DataTable>
    );
}

/**
 * Column mappings show additions or renames first; pagination limits on-screen rendering while search and download
 * still cover every field mapping obtained by preflight.
 */
function ImportModelPreview({
    plan,
    currentFields,
    allowTableExport,
    hideEmptyMapping,
}: {
    plan: DatasetImportPlan;
    currentFields: DatasetV2["fields"];
    allowTableExport: boolean;
    hideEmptyMapping: boolean;
}) {
    const columns = useMemo(
        () =>
            plan.columns.map((column) => ({
                ...column,
                _known: column.header === column.field && Object.hasOwn(currentFields, column.field),
            })),
        [plan.columns, currentFields],
    );
    const state = useTemporaryTable(columns, { kind: "IMPORT_MAPPING" });
    const view = state.view;
    return (
        <>
            <p>
                {plan.rowKey === null
                    ? tx("Row keys will be generated in file order.")
                    : tx("Row key uses column {{header}}.", { header: plan.rowKey })}
            </p>
            {plan.tree && (
                <p>
                    {tx("Parent key uses column {{header}}.", { header: plan.tree.parentKey })}{" "}
                    {plan.tree.order === null
                        ? tx("Sibling order will be generated within each parent group in file order.")
                        : tx("Sibling order uses column {{header}}.", { header: plan.tree.order })}
                </p>
            )}
            {plan.removedStarter && <p>{tx("The blank starter field name will be removed.")}</p>}
            {(!hideEmptyMapping || columns.length > 0) && (
                <DataTable
                    label={tx("Imported column mapping")}
                    view={view}
                    busy={state.busy}
                    searchLabel={tx("Search column mappings")}
                    exportAllowed={allowTableExport}
                    exportColumns={[
                        { label: tx("File header"), value: ({ header }) => header },
                        { label: tx("Dataset field"), value: ({ field }) => field },
                        { label: tx("Field type"), value: ({ type }) => type },
                    ]}
                >
                    <TemporaryTableStatus state={state} />
                    <div className="table-scroll vq-dataset-table-scroll">
                        <table className="vq-dataset-import-columns" aria-label={tx("Imported column mapping")}>
                            <thead>
                                <tr>
                                    <th scope="col">{tx("File header")}</th>
                                    <th scope="col">{tx("Dataset field")}</th>
                                    <th scope="col">{tx("Field type")}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {view.filteredCount === 0 && (
                                    <tr>
                                        <td className="vq-table-empty" colSpan={3}>
                                            {tx(
                                                columns.length ? "No matching column mappings." : "No column mappings.",
                                            )}
                                        </td>
                                    </tr>
                                )}
                                {view.rows.map(({ header, field, type }) => (
                                    <tr key={field}>
                                        <td>{header}</td>
                                        <td>{field}</td>
                                        <td>{type}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </DataTable>
            )}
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
}: {
    dataset: Extract<DatasetV2, { source: { kind: "STATIC" } }>;
    apply: (rows: DataRowV2[], fields: DatasetV2["fields"]) => void;
    readOnly: boolean;
    allowTableExport: boolean;
    standalone?: boolean;
}) {
    useAppLocale();
    const formatId = useId();
    const guidanceId = useId();
    const uploadHintId = useId();
    const formatLabel = tx("Import format");
    const transport = useTemporaryTableTransport();
    const previewRequest = useRef<AbortController>();
    const [format, setFormat] = useState<ImportFormat>("CSV"),
        [text, setText] = useState("");
    const [selectedFile, setSelectedFile] = useState<File>();
    const [dragging, setDragging] = useState(false);
    const [preview, setPreview] = useState<{ baseline: string; result: DatasetImportResult }>();
    const [error, setError] = useState(""),
        [pending, setPending] = useState(false),
        loading = useRef(0);
    const textarea = useRef<HTMLTextAreaElement>(null);
    useEffect(
        () => () => {
            loading.current++;
            previewRequest.current?.abort();
        },
        [],
    );
    const baseline = useMemo(() => JSON.stringify(dataset), [dataset]),
        result = preview?.baseline === baseline ? preview.result : undefined;
    const fileExtension = format === "TEXT" ? undefined : acceptedFile[format];
    const clear = () => {
        loading.current++;
        previewRequest.current?.abort();
        setPreview(undefined);
        setError("");
        setPending(false);
    };
    // Switching format cancels the selected file and any pending read; pasted content in the separate tab does not
    // participate in preflight as file content for the new format.
    const changeFormat = (next: ImportFormat) => {
        clear();
        setSelectedFile(undefined);
        setDragging(false);
        if (standalone) setText("");
        setFormat(next);
    };
    // When the ancestor field group is disabled, both text and file controls refuse preflight or apply, and drag and
    // drop cannot bypass the read-only and saving control restrictions.
    const isLocked = () => readOnly || inputRef.current?.matches(":disabled") || textarea.current?.matches(":disabled");
    async function acceptFiles(files: File[]) {
        const file = files[0];
        if (isLocked() || !fileExtension || !file) return;
        clear();
        setText("");
        setSelectedFile(undefined);
        if (standalone && format === "EXCEL" && files.length === 1 && /\.xls$/iu.test(file.name)) {
            setError(tx("For .xls files, save as .xlsx or export as CSV"));
            return;
        }
        if (files.length !== 1 || !file.name.toLowerCase().endsWith(fileExtension)) {
            setError(tx("Choose one {{extension}} file.", { extension: fileExtension }));
            return;
        }
        if (file.size > datasetImportLimit) {
            setError("DATASET_SIZE_LIMIT");
            return;
        }
        setSelectedFile(file);
        if (format === "EXCEL") return;
        // If the user selects another file, switches format, or starts typing while waiting, old content is not
        // eligible to overwrite the user's current selection.
        const current = loading.current;
        try {
            const contents = await file.text();
            if (current === loading.current && !isLocked()) setText(contents);
        } catch {
            if (current === loading.current && !isLocked()) setError("FILE_READ_FAILED");
        }
    }
    const { getInputProps, getRootProps, inputRef, open, clearFiles } = useDropzone({
        // The file picker and drag-and-drop hand files to the same preflight entry, with format and size checks
        // reusing existing judgments and returning localized errors.
        onDrop: (files) => {
            setDragging(false);
            void acceptFiles(files);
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
    async function readPreview() {
        if (isLocked()) return;
        clear();
        if (!transport || (format === "EXCEL" && !selectedFile)) return;
        const current = loading.current;
        const controller = new AbortController();
        previewRequest.current = controller;
        setPending(true);
        try {
            let candidate: DatasetImportResult;
            if (format === "EXCEL") {
                if (!selectedFile) return;
                const { readDatasetExcel } = await import("./dataset-excel");
                candidate = await readDatasetExcel(selectedFile, dataset);
            } else {
                const parser = format === "TEXT" ? (/^[[{]/u.test(text.trimStart()) ? "JSON" : "CSV") : format;
                candidate = parseDatasetImport(parser, text, dataset);
            }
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
                    controller.signal,
                );
                if (decision.issues.length) candidate = { rows: [], issues: decision.issues };
            }
            if (current === loading.current && !controller.signal.aborted) setPreview({ baseline, result: candidate });
        } catch (failure) {
            if (current === loading.current && !controller.signal.aborted)
                setError(failure instanceof Error ? failure.message : "FILE_READ_FAILED");
        } finally {
            if (current === loading.current && !controller.signal.aborted) setPending(false);
        }
    }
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
    return (
        <Section title={tx("Import rows")}>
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
                                        <input
                                            type="radio"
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
                                    <span className="vq-dataset-upload-title" aria-live="polite">
                                        {selectedFile?.name ?? tx("Drop a file here or browse")}
                                    </span>
                                    <span id={uploadHintId} className="vq-dataset-upload-hint">
                                        {tx("{{extension}} file · up to {{size}} MiB", {
                                            extension: fileExtension,
                                            size: importSizeMiB,
                                        })}
                                    </span>
                                </button>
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
                                clear();
                                setSelectedFile(undefined);
                                setText(e.target.value);
                            }}
                        />
                    </label>
                )}
                <Button
                    className="vq-dataset-import-action"
                    tone="secondary"
                    disabled={readOnly || pending || (format === "EXCEL" ? !selectedFile : !text)}
                    onClick={() => void readPreview()}
                >
                    {tx("Preview import")}
                </Button>
                {pending && <p role="status">{tx("Reading Excel workbook…")}</p>}
                {error && <p role="alert">{error}</p>}
                {result &&
                    (result.issues.length ? (
                        <ul role="alert">
                            {[
                                ...new Set(
                                    result.issues.map((issue) => [issue.row, issue.field, issue.code].join(" · ")),
                                ),
                            ].map((message) => (
                                <li key={message}>{message}</li>
                            ))}
                        </ul>
                    ) : (
                        <>
                            <p role="status">
                                {tx("Rows ready to apply")} · {result.rows.length}
                            </p>
                            {result.plan && (
                                <ImportModelPreview
                                    plan={result.plan}
                                    currentFields={dataset.fields}
                                    allowTableExport={allowTableExport && !readOnly}
                                    hideEmptyMapping={standalone}
                                />
                            )}
                            <ImportRowPreview rows={result.rows} allowTableExport={allowTableExport && !readOnly} />
                        </>
                    ))}
                <Button
                    className="vq-dataset-import-action"
                    disabled={readOnly || !result || !!result.issues.length}
                    onClick={() => {
                        if (!isLocked() && result && !result.issues.length) {
                            apply(result.rows, result.plan?.fields ?? dataset.fields);
                            clear();
                            setText("");
                            setSelectedFile(undefined);
                        }
                    }}
                >
                    {tx("Apply import")}
                </Button>
            </div>
        </Section>
    );
}
