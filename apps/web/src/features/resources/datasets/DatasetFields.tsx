import { rowSortFields } from "./row-sorting";
import { Tooltip } from "../../../components/Tooltip";
import { Spinner } from "../../../components/Spinner";
import { RowActions, TableActionCell, TableActionHeader } from "../../../components/TableActions";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Checkbox, DialogActions, Button } from "@veriq/ui";
import {
    accepts,
    validateSchema,
    datasetFieldNameLimit,
    writableDatasetField,
    valueType,
    type DataFieldV2,
    type DataRowV2,
    type DatasetV2,
    type JsonValue,
} from "@veriq/contracts";
import { Select, SelectItem } from "../../../components/Select";
import { Button as ActionButton, IconButton } from "../../../components/Button";
import { Field } from "../../../components/Field";
import { FormDialog } from "../../../components/FormDialog";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { tx, useAppLocale } from "../../../i18n/locale";
import {
    isIdentifierField,
    TableViewport,
    Table,
    TableStateCell,
    DataTable,
    type TableExportColumn,
} from "../../../components/table-view";
import {
    useTemporaryTable,
    TemporaryTableStatus,
    type DatasetDraftSource,
} from "../../temporary-tables/temporary-table";
import { JsonValueControl, useSet } from "../fields";
import { usePrimitiveRows } from "./row-identity";
import { formJson } from "./dataset-import";
import { ImportRows } from "./DatasetImportRows";
import { ParentNodeCombobox } from "../catalog/ParentNodeCombobox";
import { DatasetRowDrawer } from "./DatasetRowDrawer";

const initialValues: Record<DataFieldV2["type"], JsonValue> = {
    string: "",
    number: 0,
    integer: 0,
    boolean: false,
    object: {},
    array: [],
};
const defaultField: DataFieldV2 = { type: "string", required: true, nullable: false };
type FieldEdit = { original?: string; key: string; field: DataFieldV2; pointer?: string };
const without = <T,>(record: Record<string, T>, key: string) =>
    Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

function DatasetFieldDialog({
    editing,
    close,
    afterClose,
    duplicate,
    apply,
}: {
    editing: FieldEdit;
    close: () => void;
    afterClose: () => void;
    duplicate: (key: string) => boolean;
    apply: (key: string, field: DataFieldV2, pointer?: string) => boolean;
}) {
    const id = useId();
    const [key, setKey] = useState(editing.key);
    const [field, setField] = useState({ ...editing.field });
    const [pointer, setPointer] = useState(editing.pointer);
    const [unavailable, setUnavailable] = useState(false);
    const [invalidKey, setInvalidKey] = useState(false);
    const issue =
        key.length > datasetFieldNameLimit
            ? tx("Dataset field too long")
            : duplicate(key)
              ? tx("Duplicate dataset field name")
              : unavailable
                ? tx("Dataset field unavailable")
                : undefined;
    return (
        <FormDialog
            open
            onOpenChange={(open) => {
                if (!open) close();
            }}
            title={tx(editing.original ? "Edit field" : "Add field")}
            description={tx("Set the field name and the type of value it holds.")}
            onAfterClose={afterClose}
        >
            <form
                className="vq-workspace-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const invalid = !writableDatasetField(key);
                    setInvalidKey(invalid);
                    if (invalid) return;
                    if (!issue && !apply(key, field, pointer)) setUnavailable(true);
                }}
            >
                <Field
                    label={tx("Field name")}
                    required
                    htmlFor={`${id}-name`}
                    hint={tx("Dataset field name format")}
                    invalid={invalidKey}
                >
                    <input
                        id={`${id}-name`}
                        value={key}
                        maxLength={160}
                        required
                        aria-describedby={issue ? `${id}-error` : undefined}
                        onFocus={() => setInvalidKey(false)}
                        onChange={(event) => {
                            setKey(event.target.value);
                            setUnavailable(false);
                        }}
                    />
                </Field>
                <Field label={tx("Field type")} hint={tx("Dataset type guidance")} required htmlFor={`${id}-type`}>
                    <Select
                        id={`${id}-type`}
                        value={field.type}
                        appearance="default-dropdown"
                        escapeClosesSelectOnly
                        onValueChange={(type) =>
                            setField((previous) => ({ ...previous, type: type as DataFieldV2["type"] }))
                        }
                    >
                        {Object.keys(initialValues).map((type) => (
                            <SelectItem key={type} value={type}>
                                {type}
                            </SelectItem>
                        ))}
                    </Select>
                </Field>
                {pointer !== undefined && (
                    <Field label={tx("Field pointer")} hint={tx("Dataset pointer guidance")} htmlFor={`${id}-pointer`}>
                        <input
                            id={`${id}-pointer`}
                            value={pointer}
                            onChange={(event) => setPointer(event.target.value)}
                        />
                    </Field>
                )}
                <div className="vq-dataset-field-options">
                    {(["required", "nullable"] as const).map((flag) => (
                        <div key={flag}>
                            <label className="vq-check">
                                <Checkbox
                                    aria-describedby={id + "-" + flag}
                                    checked={field[flag]}
                                    onChange={(event) =>
                                        setField((previous) => ({ ...previous, [flag]: event.target.checked }))
                                    }
                                />
                                {tx(flag === "required" ? "Required" : "Nullable")}
                            </label>
                            <span className="vq-field-hint" id={id + "-" + flag}>
                                {tx(flag === "required" ? "Dataset required hint" : "Dataset nullable hint")}
                            </span>
                        </div>
                    ))}
                </div>
                {issue && (
                    <p id={`${id}-error`} role="alert">
                        {issue}
                    </p>
                )}
                <DialogActions>
                    <ActionButton tone="secondary" onClick={close}>
                        {tx("Cancel")}
                    </ActionButton>
                    <ActionButton type="submit" disabled={!!issue}>
                        {tx("Apply")}
                    </ActionButton>
                </DialogActions>
            </form>
        </FormDialog>
    );
}

const displayString = (raw: string) => raw.replace(/\r\n?/gu, "\n");

/**
 * The native multiline input displays CRLF and CR uniformly as LF; replace only the actually changed range, preserving
 * the original newline style in unedited text before and after it.
 * Browser selection ranges count in UTF-16 units, and source positions are computed in the same units, avoiding
 * treating a character spanning two units as a single offset.
 */
function editedString(previous: string, next: string, caret: number) {
    if (!previous.includes("\r")) return next;
    const visible = displayString(previous);
    let start = 0,
        oldEnd = visible.length,
        newEnd = next.length;
    // After an input event, the caret sits at the end of the replacement. First pin the unchanged suffix to its
    // right, preventing consecutive identical line boundaries from being mistaken for a left prefix.
    while (oldEnd > 0 && newEnd > caret && visible[oldEnd - 1] === next[newEnd - 1]) {
        oldEnd--;
        newEnd--;
    }
    while (start < oldEnd && start < newEnd && visible[start] === next[start]) start++;
    function originalOffset(displayOffset: number) {
        let offset = 0;
        for (let i = 0; i < displayOffset; i++, offset++) {
            if (previous[offset] === "\r" && previous[offset + 1] === "\n") offset++;
        }
        return offset;
    }
    // At the join, if a lone CR meets LF, widen the left line boundary to CRLF while keeping the right's standalone
    // LF, so the two visible newlines are not merged.
    const join = (left: string, right: string) =>
        left.endsWith("\r") && right.startsWith("\n") ? left + "\n" + right : left + right;
    const prefix = previous.slice(0, originalOffset(start));
    const suffix = previous.slice(originalOffset(oldEnd));
    const result = join(join(prefix, next.slice(start, newEnd)), suffix);
    return displayString(result) === next ? result : next;
}

function multiline(label: string, value: string, change: (value: string) => void) {
    return (
        <label>
            {label}
            <Tooltip content={value}>
                <textarea
                    aria-label={label}
                    rows={1}
                    value={displayString(value)}
                    onChange={({ currentTarget }) =>
                        change(editedString(value, currentTarget.value, currentTarget.selectionStart))
                    }
                />
            </Tooltip>
        </label>
    );
}

/**
 * Creating a static dataset includes one immediately savable field and one data row; tree rows additionally carry an
 * explicit root marker and sibling order value.
 */
export function newStaticDataset(shape: DatasetV2["shape"]): Extract<DatasetV2, { source: { kind: "STATIC" } }> {
    const base = { schemaVersion: "2.0" as const, fields: { name: defaultField } };
    const row = { key: "row_1", values: { name: "" } };
    return shape === "TREE"
        ? { ...base, shape, source: { kind: "STATIC", rows: [{ ...row, parentKey: null, order: 0 }] } }
        : { ...base, shape, source: { kind: "STATIC", rows: [row] } };
}

/**
 * The dataset writes to the form only through a fixed document path; business field keys may contain dots or match
 * prototype keys and must not be concatenated into form paths.
 * A successful import writes preflighted fields and data rows at once and rebuilds local row identities, preventing
 * the previous draft's JSON input state from lingering in the new array.
 * The separate import tab passes its own apply counter, and the graphical form rebuilds only data rows; the embedded
 * form performs the same operation locally.
 * Field cards fully display the current draft definition; static sources sync row values and HTTP sources sync field
 * pointers, always preserving the original connection and request configuration.
 */
export function DatasetFields({
    dataset,
    readOnly = false,
    allowTableExport = true,
    externalImportGeneration,
    actions,
    draftSource,
}: {
    dataset: DatasetV2;
    readOnly?: boolean;
    allowTableExport?: boolean;
    externalImportGeneration?: number;
    actions?: ReactNode;
    draftSource?: DatasetDraftSource;
}) {
    useAppLocale();
    const set = useSet();
    const [generation, setGeneration] = useState(0);
    const [editing, setEditing] = useState<FieldEdit>();
    const [removal, setRemoval] = useState<string>();
    const addFieldButton = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        if (readOnly) {
            setEditing(undefined);
            setRemoval(undefined);
        }
    }, [readOnly]);
    // The read-only state allows browsing the table, all graphical field writes still pass through the same guard,
    // and page or search changes never modify the draft.
    const http = dataset.source.kind === "HTTP" ? dataset.source : undefined;
    const update = (fields: DatasetV2["fields"], rows: DataRowV2[], change?: { key: string; pointer?: string }) => {
        if (readOnly) return;
        const source = http
            ? {
                  ...http,
                  mapping: {
                      ...http.mapping,
                      values: Object.fromEntries(
                          Object.keys(fields).map((key) => [
                              key,
                              change?.key === key ? (change.pointer ?? "") : (http.mapping.values[key] ?? ""),
                          ]),
                      ),
                  },
              }
            : { kind: "STATIC" as const, rows };
        set("content.document", formJson({ ...dataset, fields, source }));
    };
    const rows = dataset.source.kind === "STATIC" ? dataset.source.rows : [];
    const entries = useMemo(() => Object.entries(dataset.fields), [dataset.fields]);
    return (
        <>
            <section className="vq-section vq-dataset-field-section">
                <div className="vq-dataset-field-header">
                    <h3>{tx("Dataset fields")}</h3>
                    <Button
                        ref={addFieldButton}
                        className="vq-dataset-add-action"
                        disabled={readOnly}
                        onClick={() => {
                            let i = 1;
                            while (Object.hasOwn(dataset.fields, "field_" + i)) i++;
                            const key = "field_" + i;
                            setEditing({ key, field: { ...defaultField }, ...(http ? { pointer: `/${key}` } : {}) });
                        }}
                    >
                        <span className="vq-dataset-add-icon" aria-hidden="true">
                            +
                        </span>
                        {tx("Add field")}
                    </Button>
                </div>
                <fieldset className="vq-dataset-field-grid" aria-label={tx("Dataset fields")}>
                    {entries.length === 0 && (
                        <div className="vq-table-empty vq-dataset-field-empty">{tx("No data")}</div>
                    )}
                    {entries.map(([key, field]) => (
                        <div key={key} className="vq-dataset-field-card">
                            <div className="vq-dataset-field-heading">
                                <Tooltip content={key}>
                                    <code className="vq-dataset-field-name">{key}</code>
                                </Tooltip>
                                <RowActions className="vq-dataset-field-actions">
                                    <IconButton
                                        tone="secondary"
                                        aria-label={tx("Edit field")}
                                        tooltip={tx("Edit field")}
                                        disabled={readOnly}
                                        onClick={() =>
                                            setEditing({
                                                original: key,
                                                key,
                                                field: { ...field },
                                                ...(http ? { pointer: http.mapping.values[key] ?? "" } : {}),
                                            })
                                        }
                                    >
                                        <svg aria-hidden="true" width="16" height="16">
                                            <use href={`${icons}#edit`} />
                                        </svg>
                                    </IconButton>
                                    <IconButton
                                        tone="danger"
                                        aria-label={tx("Remove field")}
                                        tooltip={tx("Remove field")}
                                        disabled={readOnly}
                                        onClick={() => setRemoval(key)}
                                    >
                                        <svg
                                            aria-hidden="true"
                                            width="16"
                                            height="16"
                                            viewBox="0 0 16 16"
                                            fill="none"
                                            stroke="currentColor"
                                            strokeWidth="1.5"
                                        >
                                            <path d="M3 4h10M6 4V2h4v2M4 4l1 10h6l1-10M7 7v4M9 7v4" />
                                        </svg>
                                    </IconButton>
                                </RowActions>
                            </div>
                            <div className="vq-dataset-field-metadata">
                                <code>{field.type}</code>
                                <div className="vq-dataset-field-constraints">
                                    <span>{tx(field.required ? "Required" : "Optional field")}</span>
                                    <span>{tx(field.nullable ? "Nullable" : "Not nullable")}</span>
                                </div>
                            </div>
                            {http && (
                                <Tooltip content={http.mapping.values[key]}>
                                    <code className="vq-dataset-field-pointer">
                                        {http.mapping.values[key] || tx("Root pointer")}
                                    </code>
                                </Tooltip>
                            )}
                        </div>
                    ))}
                </fieldset>
            </section>
            <FormDialog
                confirmation
                open={!!removal && !readOnly}
                onOpenChange={(open) => {
                    if (!open) setRemoval(undefined);
                }}
                title={tx("Remove field")}
                description={
                    <>
                        {tx(http ? "Remove HTTP dataset field prompt" : "Remove dataset field prompt")}
                        {removal && (
                            <>
                                <br />
                                <code>{removal}</code>
                            </>
                        )}
                    </>
                }
                onAfterClose={() => {
                    if (document.activeElement === document.body)
                        addFieldButton.current?.focus({ preventScroll: true });
                }}
            >
                <DialogActions>
                    <ActionButton tone="secondary" size="regular" onClick={() => setRemoval(undefined)}>
                        {tx("Cancel")}
                    </ActionButton>
                    <ActionButton
                        tone="danger"
                        size="regular"
                        disabled={readOnly || !removal}
                        onClick={() => {
                            if (readOnly || !removal) return;
                            if (Object.hasOwn(dataset.fields, removal)) {
                                update(
                                    without(dataset.fields, removal),
                                    rows.map((row) => ({ ...row, values: without(row.values, removal) })),
                                );
                            }
                            setRemoval(undefined);
                        }}
                    >
                        {tx("Remove field")}
                    </ActionButton>
                </DialogActions>
            </FormDialog>
            {editing && !readOnly && (
                <DatasetFieldDialog
                    editing={editing}
                    close={() => setEditing(undefined)}
                    afterClose={() => {
                        if (document.activeElement === document.body)
                            addFieldButton.current?.focus({ preventScroll: true });
                    }}
                    duplicate={(key) => key !== editing.original && Object.hasOwn(dataset.fields, key)}
                    apply={(key, field, pointer) => {
                        if (
                            readOnly ||
                            !writableDatasetField(key) ||
                            (key !== editing.original && Object.hasOwn(dataset.fields, key))
                        )
                            return false;
                        if (editing.original) {
                            const previous = editing.original;
                            if (!Object.hasOwn(dataset.fields, previous)) return false;
                            const fields = Object.fromEntries(
                                Object.entries(dataset.fields).map(([name, value]) =>
                                    name === previous ? [key, field] : [name, value],
                                ),
                            );
                            const nextRows =
                                key === previous
                                    ? rows
                                    : rows.map((row) => ({
                                          ...row,
                                          values: Object.fromEntries(
                                              Object.entries(row.values).map(([name, value]) => [
                                                  name === previous ? key : name,
                                                  value,
                                              ]),
                                          ),
                                      }));
                            update(fields, nextRows, { key, pointer });
                        } else {
                            update(
                                { ...dataset.fields, [key]: field },
                                rows.map((row) => ({
                                    ...row,
                                    values: { ...row.values, [key]: initialValues[field.type] },
                                })),
                                { key, pointer },
                            );
                        }
                        setEditing(undefined);
                        return true;
                    }}
                />
            )}
            {dataset.source.kind === "STATIC" && (
                <DatasetRows
                    key={externalImportGeneration ?? generation}
                    dataset={dataset as Extract<DatasetV2, { source: { kind: "STATIC" } }>}
                    visibleFields={entries}
                    readOnly={readOnly}
                    allowTableExport={allowTableExport}
                    actions={actions}
                    draftSource={draftSource}
                    update={(next) => update(dataset.fields, next)}
                />
            )}
            {dataset.source.kind === "STATIC" && externalImportGeneration === undefined && (
                <ImportRows
                    dataset={dataset as Extract<DatasetV2, { source: { kind: "STATIC" } }>}
                    readOnly={readOnly}
                    allowTableExport={allowTableExport}
                    apply={(nextRows, nextFields) => {
                        if (readOnly) return;
                        update(nextFields, nextRows);
                        setGeneration((value) => value + 1);
                    }}
                />
            )}
        </>
    );
}

/**
 * The business key is committed on blur and syncs the parent reference of all child nodes; continuous typing does
 * not change React row identity, and ordering and parent key are independent.
 * A missing field uses a separate set operation, while an existing value reuses the generic JSON editor, allowing
 * explicit entry of nulls as well as objects and arrays.
 */
function DatasetRows({
    dataset,
    update,
    visibleFields,
    readOnly,
    allowTableExport,
    actions,
    draftSource,
}: {
    dataset: Extract<DatasetV2, { source: { kind: "STATIC" } }>;
    update: (rows: DataRowV2[]) => void;
    visibleFields: readonly [string, DataFieldV2][];
    readOnly: boolean;
    allowTableExport: boolean;
    actions?: ReactNode;
    draftSource?: DatasetDraftSource;
}) {
    const [adding, setAdding] = useState<"open" | "closing">();
    const [removal, setRemoval] = useState<{ id: string; key: string }>();
    const addButton = useRef<HTMLButtonElement>(null);
    const viewport = useRef<HTMLDivElement>(null);
    const [viewportWidth, setViewportWidth] = useState(0);
    useEffect(() => {
        if (readOnly) {
            setAdding(undefined);
            setRemoval(undefined);
        }
    }, [readOnly]);
    useEffect(() => {
        const node = viewport.current;
        if (!node) return;
        const observer = new ResizeObserver(([entry]) => setViewportWidth(entry?.contentRect.width ?? 0));
        observer.observe(node);
        return () => observer.disconnect();
    }, []);
    const rows = dataset.source.rows,
        ids = usePrimitiveRows(rows.length);
    const removalIndex = removal ? ids.keys.indexOf(removal.id) : -1;
    // Paging and filtering only change visible positions; edit, delete, and tree-node rename must still use the
    // original array index and persistent component identity.
    const indexedRows = useMemo(() => rows.map((row, index) => ({ row, index })), [rows]);
    const rowId = useCallback(({ index }: { index: number }) => ids.keys[index] ?? String(index), [ids.keys]);
    const state = useTemporaryTable(indexedRows, {
        kind: "DATASET_ROWS",
        sorting: { table: "datasetRows", fields: rowSortFields(dataset.shape === "TREE", visibleFields) },
        rowId,
        draftSource,
    });
    const view = state.view;
    const tree = dataset.shape === "TREE";
    const title = tx("数据行 / Dataset rows");
    const exportColumns: TableExportColumn<(typeof indexedRows)[number]>[] = [
        { label: tx("数据行 Key / Row key"), value: ({ row }) => row.key },
    ];
    if (tree) {
        exportColumns.push(
            { label: tx("Parent node"), value: ({ row }) => ("parentKey" in row ? row.parentKey : undefined) },
            { label: tx("Sibling order"), value: ({ row }) => ("order" in row ? row.order : undefined) },
        );
    }
    exportColumns.push(
        ...visibleFields.map(([key]) => ({
            label: key,
            value: ({ row }: (typeof indexedRows)[number]) => {
                const value = Object.hasOwn(row.values, key) ? row.values[key] : undefined;
                return typeof value === "object" ? JSON.stringify(value) : value;
            },
        })),
    );
    const addRow = (
        <ActionButton
            className="vq-dataset-add-action"
            ref={addButton}
            disabled={readOnly || state.busy}
            onClick={() => setAdding("open")}
        >
            <span className="vq-dataset-add-icon" aria-hidden="true">
                +
            </span>
            {tx("Add row")}
        </ActionButton>
    );
    return (
        <section className="vq-section vq-dataset-row-section">
            <div className="vq-dataset-row-header">
                <h3>{title}</h3>
                <div className="vq-dataset-row-actions">
                    {addRow}
                    {actions}
                </div>
            </div>
            {state.error && <TemporaryTableStatus state={state} />}
            <DataTable
                label={title}
                view={view}
                busy={state.busy}
                searchLabel={tx("Search row keys")}
                pageSizeLabel={tx("Dataset rows per page")}
                paginationLabel={tx("Dataset row pagination")}
                exportAllowed={allowTableExport}
                exportColumns={exportColumns}
            >
                <TableViewport ref={viewport} className="vq-dataset-table-scroll">
                    <Table
                        className="vq-dataset-table vq-dataset-record-table"
                        aria-label={title}
                        aria-busy={state.busy}
                    >
                        <colgroup>
                            <col className="vq-dataset-key-column" />
                            {tree && (
                                <>
                                    <col className="vq-dataset-key-column" />
                                    <col className="vq-dataset-order-column" />
                                </>
                            )}
                            {visibleFields.map(([key]) => (
                                <col className="vq-dataset-field-column" key={key} />
                            ))}
                            <col className="vq-dataset-action-column" />
                        </colgroup>
                        <thead>
                            <tr>
                                <th scope="col">{tx("数据行 Key / Row key")}</th>
                                {tree && (
                                    <>
                                        <th scope="col">{tx("Parent node")}</th>
                                        <th scope="col" className="vq-table-center">
                                            {tx("Sibling order")}
                                        </th>
                                    </>
                                )}
                                {visibleFields.map(([key]) => (
                                    <Tooltip content={key} key={key}>
                                        <th scope="col">{key}</th>
                                    </Tooltip>
                                ))}
                                <TableActionHeader scope="col" className="vq-dataset-actions-column" />
                            </tr>
                        </thead>
                        <tbody>
                            {state.busy && view.rows.length === 0 && (
                                <tr>
                                    <TableStateCell
                                        className="vq-dataset-placeholder-cell"
                                        colSpan={visibleFields.length + (tree ? 4 : 2)}
                                    >
                                        <div
                                            className="vq-dataset-table-placeholder"
                                            style={{ width: viewportWidth || undefined }}
                                        >
                                            <Spinner label={tx("正在加载 / Loading…")} size="compact" />
                                        </div>
                                    </TableStateCell>
                                </tr>
                            )}
                            {!state.busy && !state.error && view.filteredCount === 0 && (
                                <tr>
                                    <TableStateCell
                                        className="vq-dataset-placeholder-cell"
                                        colSpan={visibleFields.length + (tree ? 4 : 2)}
                                    >
                                        <span
                                            className="vq-dataset-table-placeholder"
                                            style={{ width: viewportWidth || undefined }}
                                        >
                                            {tx("No data")}
                                        </span>
                                    </TableStateCell>
                                </tr>
                            )}
                            {view.rows.map(({ row, index }) => {
                                const patch = (change: Partial<DataRowV2>) =>
                                    update(rows.map((item, i) => (i === index ? { ...item, ...change } : item)));
                                const values = (key: string, value: JsonValue) =>
                                    patch({ values: { ...row.values, [key]: value } });
                                return (
                                    <tr key={ids.keys[index]}>
                                        <td>
                                            <input
                                                aria-label={tx("数据行 Key / Row key")}
                                                disabled={readOnly}
                                                defaultValue={row.key}
                                                onBlur={(e) => {
                                                    const key = e.target.value;
                                                    if (key === row.key) return;
                                                    if (
                                                        validateSchema("Key", key).length ||
                                                        rows.some((item) => item.key === key)
                                                    ) {
                                                        e.target.value = row.key;
                                                        return;
                                                    }
                                                    update(
                                                        rows.map((item, i) => ({
                                                            ...item,
                                                            ...(i === index ? { key } : {}),
                                                            ...("parentKey" in item && item.parentKey === row.key
                                                                ? { parentKey: key }
                                                                : {}),
                                                        })),
                                                    );
                                                }}
                                            />
                                        </td>
                                        {tree && "parentKey" in row && (
                                            <>
                                                <td>
                                                    <ParentNodeCombobox
                                                        value={row.parentKey}
                                                        shared={state.shared}
                                                        disabled={readOnly}
                                                        onChange={(parentKey) => patch({ parentKey })}
                                                    />
                                                </td>
                                                <td>
                                                    <input
                                                        aria-label={tx("Sibling order")}
                                                        disabled={readOnly}
                                                        type="number"
                                                        step="any"
                                                        value={row.order}
                                                        onChange={(e) => {
                                                            if (Number.isFinite(e.target.valueAsNumber))
                                                                patch({ order: e.target.valueAsNumber });
                                                        }}
                                                    />
                                                </td>
                                            </>
                                        )}
                                        {visibleFields.map(([key, field]) => (
                                            <td key={key} data-vq-identifier={isIdentifierField(key) || undefined}>
                                                {Object.hasOwn(row.values, key) ? (
                                                    <DatasetValueCell
                                                        field={field}
                                                        readOnly={readOnly}
                                                        label={key}
                                                        value={row.values[key]}
                                                        onChange={(v) => values(key, v)}
                                                        onClear={() => patch({ values: without(row.values, key) })}
                                                    />
                                                ) : (
                                                    <Button
                                                        className="vq-dataset-set"
                                                        disabled={readOnly}
                                                        onClick={() => values(key, initialValues[field.type])}
                                                    >
                                                        {tx("设置值 / Set ")} {key}
                                                    </Button>
                                                )}
                                            </td>
                                        ))}
                                        <TableActionCell className="vq-dataset-actions-column">
                                            <IconButton
                                                tone="danger"
                                                aria-label={tx("Remove row")}
                                                tooltip={tx("Remove row")}
                                                disabled={readOnly || state.busy}
                                                onClick={() => setRemoval({ id: ids.keys[index], key: row.key })}
                                            >
                                                <svg
                                                    aria-hidden="true"
                                                    width="16"
                                                    height="16"
                                                    viewBox="0 0 16 16"
                                                    fill="none"
                                                    stroke="currentColor"
                                                    strokeWidth="1.5"
                                                >
                                                    <path d="M3 4h10M6 4V2h4v2M4 4l1 10h6l1-10M7 7v4M9 7v4" />
                                                </svg>
                                            </IconButton>
                                        </TableActionCell>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </Table>
                </TableViewport>
            </DataTable>
            <FormDialog
                confirmation
                open={!!removal && !readOnly}
                onOpenChange={(open) => {
                    if (!open) setRemoval(undefined);
                }}
                title={tx("Remove row")}
                description={
                    <>
                        {tx("Remove dataset row prompt")}
                        {removal && (
                            <>
                                <br />
                                <code>{removal.key}</code>
                            </>
                        )}
                    </>
                }
                onAfterClose={() => {
                    if (document.activeElement === document.body) addButton.current?.focus({ preventScroll: true });
                }}
            >
                <DialogActions>
                    <ActionButton tone="secondary" size="regular" onClick={() => setRemoval(undefined)}>
                        {tx("Cancel")}
                    </ActionButton>
                    <ActionButton
                        tone="danger"
                        size="regular"
                        disabled={readOnly || state.busy || removalIndex < 0}
                        onClick={() => {
                            if (readOnly || state.busy || removalIndex < 0) return;
                            ids.remove(removalIndex);
                            update(rows.filter((_, index) => index !== removalIndex));
                            setRemoval(undefined);
                        }}
                    >
                        {tx("Remove row")}
                    </ActionButton>
                </DialogActions>
            </FormDialog>
            {adding && !readOnly && (
                <DatasetRowDrawer
                    open={adding === "open"}
                    fields={visibleFields}
                    tree={tree}
                    order={rows.length}
                    shared={state.shared}
                    duplicate={(key) => rows.some((row) => row.key === key)}
                    close={() => setAdding("closing")}
                    afterClose={() => {
                        setAdding(undefined);
                        addButton.current?.focus({ preventScroll: true });
                    }}
                    confirm={(row) => {
                        if (readOnly || rows.some((item) => item.key === row.key)) return false;
                        ids.append();
                        update([...rows, row]);
                        setAdding("closing");
                        return true;
                    }}
                />
            )}
        </section>
    );
}

/**
 * Top-level cells are edited by the field declaration, while nodes of undeclared type inside a container still use
 * the recursive editor; changing a field declaration preserves the original value until the user explicitly resets.
 * An explicit null is only a valid value for a nullable field, while absence is expressed separately by clearing; the
 * two are preserved separately in the dataset.
 */
function DatasetValueCell({
    field,
    readOnly,
    label,
    value,
    onChange,
    onClear,
}: {
    field: DataFieldV2;
    readOnly: boolean;
    label: string;
    value: JsonValue;
    onChange: (value: JsonValue) => void;
    onClear: () => void;
}) {
    const actual = valueType(value);
    const cellRef = useRef<HTMLDivElement>(null);
    const editingNull = useRef(false);
    useLayoutEffect(() => {
        if (!editingNull.current || actual === "null") return;
        editingNull.current = false;
        // After replacing a focused null-value control, hand focus to the new input control in the same cell, avoiding
        // focus falling back or a popup following the scroll.
        cellRef.current?.querySelector<HTMLElement>("input, textarea, summary")?.focus({ preventScroll: true });
    }, [actual]);
    const assignDefault = () => onChange(initialValues[field.type]);
    let editor: ReactNode;
    if (actual === "null" && field.nullable) {
        editor = (
            <div className="vq-dataset-cell-state vq-dataset-cell-null">
                <code>null</code>
                <ActionButton
                    tone="ghost"
                    className="vq-dataset-edit-null"
                    onClick={() => {
                        editingNull.current = true;
                        assignDefault();
                    }}
                >
                    {tx("Edit value")}
                </ActionButton>
            </div>
        );
    } else if (!accepts(field.type, actual)) {
        editor = (
            <div className="vq-dataset-cell-state">
                <small>
                    {tx("Expected {{expected}}. Current type is {{actual}}.", { expected: field.type, actual })}
                </small>
                <Button tone="secondary" onClick={assignDefault}>
                    {tx("Reset value")}
                </Button>
            </div>
        );
    } else {
        editor = (
            <JsonValueControl
                declaredType={field.type}
                label={label}
                value={value}
                onChange={onChange}
                renderString={multiline}
            />
        );
        if (actual === "object" || actual === "array") {
            editor = (
                <details>
                    <summary>{tx("JSON value")}</summary>
                    {editor}
                </details>
            );
        }
    }
    const missing = tx("设为缺失 / Mark missing");
    const setNull = tx("Set to null");
    const cell = (
        <div ref={cellRef} className="vq-dataset-cell">
            {editor}
            {field.nullable && actual !== "null" && (
                <Button tone="secondary" onClick={() => onChange(null)} aria-label={setNull} tooltip={setNull}>
                    null
                </Button>
            )}
            <Button tone="secondary" onClick={onClear} aria-label={missing} tooltip={missing} data-vq-icon-only="">
                <span aria-hidden="true">×</span>
            </Button>
        </div>
    );
    return readOnly ? (
        <fieldset className="vq-dataset-control-lock" disabled>
            {cell}
        </fieldset>
    ) : (
        cell
    );
}
