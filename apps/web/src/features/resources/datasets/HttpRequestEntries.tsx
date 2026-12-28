import { Tooltip } from "../../../components/Tooltip";
/**
 * HTTP request declarations use one compact table and controlled dialog; query and form parameters preserve duplicate
 * keys and order, and record fields are written back whole to preserve dotted key names.
 * Search and pagination are handled by the temporary query, the browser renders only the current page, and
 * edit/delete always target the original configuration item.
 */
import { RowActions, TableActionCell, TableActionHeader } from "../../../components/TableActions";
import { DialogActions } from "@veriq/ui";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { DatasetHttpSource } from "@veriq/contracts";
import { datasetTypeLabel } from "./field-type";
import { IconButton, Button, AddIcon } from "../../../components/Button";
import { Field } from "../../../components/Field";
import { FormDialog } from "../../../components/FormDialog";
import { Select, SelectItem } from "../../../components/Select";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../../components/table-view";
import { TemporaryTableStatus, useTemporaryTable } from "../../temporary-tables/temporary-table";
import { tx } from "../../../i18n/locale";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { types, useSet } from "../fields";
import { RequestParameterSelect } from "../editor-choices";

type Mode = "parameters" | "query" | "headers" | "form";
type Pair = DatasetHttpSource["query"][number];
type Edit = { original?: number; pair: Pair };
const titles: Record<Mode, string> = {
    parameters: "Declared parameters",
    query: "Query parameters",
    headers: "Request headers",
    form: "Form parameters",
};
type EntryRow = { type: Mode; index: number; terms: string[] };
type EntryTable = ReturnType<typeof useTemporaryTable<EntryRow>>;
const rowId = (row: EntryRow) => row.type + ":" + row.index;

function useEntries(mode: Mode, rows: EntryRow[], shared?: EntryTable["shared"], enabled = true) {
    return useTemporaryTable(rows, {
        kind: "FORM_ROWS",
        shared,
        enabled,
        rowType: mode,
        sorting: {
            table: (
                { parameters: "httpParameters", headers: "httpHeaders", query: "httpQuery", form: "httpForm" } as const
            )[mode],
            fields: { position: tx("Original order") },
        },
        rowId,
    });
}

// One working copy per request. Each table has its own server-side filter, sorting and page, even when empty.
export function useHttpRequestTables(source: DatasetHttpSource) {
    const form = source.body && "form" in source.body ? source.body.form : undefined;
    const { rows, pairs } = useMemo(() => {
        const record = (values: Record<string, string>) =>
            Object.entries(values).map(([name, value]) => ({ name, value }));
        const pairs: Record<Mode, Pair[]> = {
            parameters: record(source.parameters),
            query: source.query,
            headers: record(source.headers),
            form: form ?? [],
        };
        const rows = (Object.keys(pairs) as Mode[]).flatMap((type) =>
            pairs[type].map(({ name, value }, index) => ({
                type,
                index,
                terms: [name, typeof value === "string" ? value : value.parameter],
            })),
        );
        return { rows, pairs };
    }, [source.parameters, source.query, source.headers, form]);
    const parameters = useEntries("parameters", rows);
    const query = useEntries("query", rows, parameters.shared);
    const headers = useEntries("headers", rows, parameters.shared);
    const body = useEntries("form", rows, parameters.shared, !!form);
    return { pairs, parameters, query, headers, form: body };
}

export function HttpRequestEntries({
    name,
    mode,
    readOnly,
    tables,
}: {
    name: string;
    mode: Mode;
    readOnly: boolean;
    tables: ReturnType<typeof useHttpRequestTables>;
}) {
    const set = useSet();
    const ordered = mode === "query" || mode === "form";
    const table = tables[mode];
    const pairs = tables.pairs[mode];
    const [editing, setEditing] = useState<Edit>();
    const [removing, setRemoving] = useState<number>();
    const addButton = useRef<HTMLButtonElement>(null);
    const removed = useRef(false);
    const restoreAction = useRef<{ index: number; action: "up" | "down" | "edit" }>();
    // Refreshing the temporary query can unmount the trigger. Follow the source index, even in a sorted view.
    useEffect(() => {
        const target = restoreAction.current;
        if (!target || table.busy) return;
        restoreAction.current = undefined;
        const add = addButton.current;
        if (!add || readOnly || document.activeElement !== document.body) return;
        const row = pairs[target.index]
            ? add.closest("section")?.querySelector(`tr[data-entry-index="${target.index}"]`)
            : undefined;
        const action = row?.querySelector<HTMLButtonElement>(`button[data-entry-action="${target.action}"]:enabled`);
        (action ?? row?.querySelector<HTMLButtonElement>('button[data-entry-action="edit"]:enabled') ?? add).focus();
    }, [table.busy, pairs, readOnly]);
    useEffect(() => {
        if (readOnly) {
            setEditing(undefined);
            setRemoving(undefined);
        }
    }, [readOnly]);
    const write = (next: Pair[]) => {
        if (!readOnly) set(name, ordered ? next : Object.fromEntries(next.map((pair) => [pair.name, pair.value])));
    };
    const addLabel = tx(
        mode === "parameters"
            ? "Add parameter"
            : mode === "headers"
              ? "Add header"
              : mode === "form"
                ? "Add form parameter"
                : "Add query parameter",
    );
    const title = tx(titles[mode]);
    const openAdd = () => setEditing({ pair: { name: "", value: mode === "parameters" ? "string" : "" } });
    const addAction = (
        <IconButton
            ref={addButton}
            tone="ghost"
            aria-label={addLabel}
            tooltip={addLabel}
            disabled={readOnly}
            onClick={openAdd}
        >
            <AddIcon />
        </IconButton>
    );
    return (
        <section className="vq-section vq-http-request-entries">
            <h3>{title}</h3>
            <DataTable
                label={title}
                view={table.view}
                busy={table.busy}
                searchLabel={title}
                exportAllowed={false}
                actions={addAction}
            >
                <TableViewport className="vq-dataset-table-scroll">
                    <Table className="vq-dataset-table vq-http-entries-table" aria-label={title} aria-busy={table.busy}>
                        <colgroup>
                            <col />
                            <col />
                            <col className={ordered ? "vq-http-ordered-actions" : "vq-http-entry-actions"} />
                        </colgroup>
                        <thead>
                            <tr>
                                <th scope="col">{tx("Name")}</th>
                                <th scope="col">{tx(mode === "parameters" ? "类型 / Type" : "Value")}</th>
                                <TableActionHeader className="vq-http-entry-action-cell" />
                            </tr>
                        </thead>
                        <TableBody columns={3} loading={table.busy && !table.error && !table.view.rows.length}>
                            {table.view.rows.length === 0 && (
                                <tr>
                                    <TableStateCell colSpan={3}>
                                        {table.error && <TemporaryTableStatus state={table} />}
                                    </TableStateCell>
                                </tr>
                            )}
                            {table.view.rows.map(({ index }) => {
                                const pair = pairs[index];
                                if (!pair) return null;
                                const move = (offset: number) => {
                                    if (readOnly || table.busy || index + offset < 0 || index + offset >= pairs.length)
                                        return;
                                    const next = [...pairs];
                                    [next[index], next[index + offset]] = [next[index + offset], next[index]];
                                    restoreAction.current = {
                                        index: index + offset,
                                        action: offset < 0 ? "up" : "down",
                                    };
                                    write(next);
                                };
                                const displayValue =
                                    typeof pair.value === "string"
                                        ? mode === "parameters"
                                            ? datasetTypeLabel(pair.value)
                                            : pair.value
                                        : `${tx("Parameter")}: ${pair.value.parameter}`;
                                return (
                                    <tr key={index} data-entry-index={index}>
                                        <Tooltip focusable content={pair.name}>
                                            <td>{pair.name}</td>
                                        </Tooltip>
                                        <Tooltip focusable content={displayValue}>
                                            <td>{displayValue}</td>
                                        </Tooltip>
                                        <TableActionCell className="vq-http-entry-action-cell">
                                            <RowActions className="vq-http-entry-actions">
                                                {ordered && (
                                                    <>
                                                        <IconButton
                                                            tone="secondary"
                                                            aria-label={tx("Move up")}
                                                            data-entry-action="up"
                                                            tooltip={tx("Move up")}
                                                            disabled={readOnly || table.busy || index === 0}
                                                            onClick={() => move(-1)}
                                                        >
                                                            <span aria-hidden="true">↑</span>
                                                        </IconButton>
                                                        <IconButton
                                                            tone="secondary"
                                                            aria-label={tx("Move down")}
                                                            data-entry-action="down"
                                                            tooltip={tx("Move down")}
                                                            disabled={
                                                                readOnly || table.busy || index === pairs.length - 1
                                                            }
                                                            onClick={() => move(1)}
                                                        >
                                                            <span aria-hidden="true">↓</span>
                                                        </IconButton>
                                                    </>
                                                )}
                                                <IconButton
                                                    tone="secondary"
                                                    aria-label={tx("Edit entry")}
                                                    data-entry-action="edit"
                                                    tooltip={tx("Edit entry")}
                                                    disabled={readOnly || table.busy}
                                                    onClick={() => setEditing({ original: index, pair: { ...pair } })}
                                                >
                                                    <svg aria-hidden="true" width="16" height="16">
                                                        <use href={`${icons}#edit`} />
                                                    </svg>
                                                </IconButton>
                                                <IconButton
                                                    tone="danger"
                                                    aria-label={tx("Remove entry")}
                                                    tooltip={tx("Remove entry")}
                                                    disabled={readOnly || table.busy}
                                                    onClick={() => setRemoving(index)}
                                                >
                                                    <svg aria-hidden="true" width="16" height="16">
                                                        <use href={`${icons}#trash`} />
                                                    </svg>
                                                </IconButton>
                                            </RowActions>
                                        </TableActionCell>
                                    </tr>
                                );
                            })}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {editing && !readOnly && (
                <RequestEntryDialog
                    editing={editing}
                    mode={mode}
                    title={editing.original === undefined ? addLabel : tx("Edit entry")}
                    close={() => setEditing(undefined)}
                    duplicate={(key) =>
                        !ordered && pairs.some((pair, index) => index !== editing.original && pair.name === key)
                    }
                    apply={(pair) => {
                        if (readOnly) return;
                        if (editing.original !== undefined)
                            restoreAction.current = { index: editing.original, action: "edit" };
                        write(
                            editing.original === undefined
                                ? [...pairs, pair]
                                : pairs.map((item, index) => (index === editing.original ? pair : item)),
                        );
                        setEditing(undefined);
                    }}
                />
            )}
            <FormDialog
                confirmation
                open={removing !== undefined && !readOnly}
                onOpenChange={(open) => {
                    if (!open) setRemoving(undefined);
                }}
                title={tx("Remove entry")}
                description={tx("Remove request entry prompt")}
                onAfterClose={() => {
                    if (removed.current) addButton.current?.focus({ preventScroll: true });
                    removed.current = false;
                }}
            >
                <DialogActions>
                    <Button tone="secondary" onClick={() => setRemoving(undefined)}>
                        {tx("Cancel")}
                    </Button>
                    <Button
                        tone="danger"
                        disabled={readOnly || removing === undefined || !pairs[removing]}
                        onClick={() => {
                            if (readOnly || removing === undefined) return;
                            removed.current = true;
                            write(pairs.filter((_, index) => index !== removing));
                            setRemoving(undefined);
                        }}
                    >
                        {tx("Remove entry")}
                    </Button>
                </DialogActions>
            </FormDialog>
        </section>
    );
}

function RequestEntryDialog({
    editing,
    mode,
    title,
    close,
    duplicate,
    apply,
}: {
    editing: Edit;
    mode: Mode;
    title: string;
    close: () => void;
    duplicate: (key: string) => boolean;
    apply: (pair: Pair) => void;
}) {
    const id = useId();
    const [pair, setPair] = useState(editing.pair);
    const literal = typeof pair.value === "string";
    const record = mode === "parameters" || mode === "headers";
    const namePattern = mode === "parameters" ? "[A-Za-z_][A-Za-z0-9_]*" : record ? String.raw`.*\S.*` : undefined;
    const nameTaken = duplicate(pair.name);
    const cannotApply = nameTaken || (typeof pair.value !== "string" && !pair.value.parameter);
    return (
        <FormDialog
            open
            onOpenChange={(open) => {
                if (!open) close();
            }}
            title={title}
            description={tx("Set the value to use for this request entry.")}
        >
            <form
                className="vq-workspace-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!cannotApply) apply(pair);
                }}
            >
                <Field
                    label={tx("Name")}
                    htmlFor={`${id}-name`}
                    hint={tx(
                        mode === "parameters"
                            ? "Request parameter name format"
                            : mode === "headers"
                              ? "HTTP header name hint"
                              : mode === "form"
                                ? "HTTP form name hint"
                                : "HTTP query name hint",
                    )}
                    required={record}
                >
                    <input
                        id={`${id}-name`}
                        value={pair.name}
                        required={record}
                        pattern={namePattern}
                        onChange={(event) => setPair({ ...pair, name: event.target.value })}
                    />
                </Field>
                {mode === "parameters" ? (
                    <Field
                        label={tx("类型 / Type")}
                        hint={tx("HTTP parameter type hint")}
                        htmlFor={`${id}-type`}
                        required
                    >
                        <Select
                            id={`${id}-type`}
                            value={pair.value as string}
                            appearance="default-dropdown"
                            escapeClosesSelectOnly
                            onValueChange={(value) => setPair({ ...pair, value })}
                        >
                            {types.map((type) => (
                                <SelectItem key={type} value={type}>
                                    {datasetTypeLabel(type)}
                                </SelectItem>
                            ))}
                        </Select>
                    </Field>
                ) : (
                    <>
                        {!record && (
                            <Field
                                label={tx(mode === "form" ? "Form input" : "Query input")}
                                hint={tx("Raw input hint")}
                                htmlFor={`${id}-input`}
                            >
                                <Select
                                    id={`${id}-input`}
                                    value={literal ? "literal" : "parameter"}
                                    appearance="default-dropdown"
                                    escapeClosesSelectOnly
                                    onValueChange={(value) =>
                                        setPair({ ...pair, value: value === "literal" ? "" : { parameter: "" } })
                                    }
                                >
                                    <SelectItem value="literal">{tx("Literal")}</SelectItem>
                                    <SelectItem value="parameter">{tx("Parameter")}</SelectItem>
                                </Select>
                            </Field>
                        )}
                        <Field
                            label={tx(literal ? "Value" : "Parameter name")}
                            htmlFor={`${id}-value`}
                            hint={tx(
                                !literal
                                    ? "HTTP parameter choice hint"
                                    : mode === "headers"
                                      ? "HTTP header value hint"
                                      : "HTTP entry value hint",
                            )}
                            required={!literal}
                        >
                            {literal ? (
                                <input
                                    id={`${id}-value`}
                                    value={pair.value as string}
                                    onChange={(event) => setPair({ ...pair, value: event.target.value })}
                                />
                            ) : (
                                <RequestParameterSelect
                                    id={`${id}-value`}
                                    value={(pair.value as { parameter: string }).parameter}
                                    onChange={(parameter) => setPair({ ...pair, value: { parameter } })}
                                />
                            )}
                        </Field>
                    </>
                )}
                {nameTaken && <p role="alert">{tx("Duplicate request entry name")}</p>}
                <DialogActions>
                    <Button tone="secondary" onClick={close}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit" disabled={cannotApply}>
                        {tx("Apply")}
                    </Button>
                </DialogActions>
            </form>
        </FormDialog>
    );
}
