/**
 * HTTP request declarations use one compact table and controlled dialog; query and form parameters preserve duplicate
 * keys and order, and record fields are written back whole to preserve dotted key names.
 * Search and pagination are handled by the temporary query, the browser renders only the current page, and
 * edit/delete always target the original configuration item.
 */
import { useEffect, useId, useMemo, useState } from "react";
import type { DatasetHttpSource } from "@veriq/contracts";
import { Button } from "../../../components/Button";
import { Field } from "../../../components/Field";
import { FormDialog } from "../../../components/FormDialog";
import { Select, SelectItem } from "../../../components/Select";
import { DataTable } from "../../../components/table-view";
import { TemporaryTableStatus, useTemporaryTable } from "../../temporary-tables/temporary-table";
import { tx } from "../../../i18n/locale";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { types, useSet, useValue } from "../fields";
import { EditorChoiceSelect } from "../editor-choices";

type Mode = "parameters" | "query" | "headers" | "form";
type Pair = DatasetHttpSource["query"][number];
type Edit = { original?: number; pair: Pair };
const titles: Record<Mode, string> = {
    parameters: "Declared parameters",
    query: "Query parameters",
    headers: "Request headers",
    form: "Form parameters",
};
const rowId = (row: { index: number }) => String(row.index);
const removeIconPath = "M3 4h10M6 4V2h4v2M4 4l1 10h6l1-10M7 7v4M9 7v4";

export function HttpRequestEntries({ name, mode, readOnly }: { name: string; mode: Mode; readOnly: boolean }) {
    const value = useValue<Record<string, string> | Pair[]>(name);
    const set = useSet();
    const ordered = mode === "query" || mode === "form";
    const pairs = useMemo<Pair[]>(
        () => (ordered ? (value as Pair[]) : Object.entries(value).map(([name, value]) => ({ name, value }))),
        [ordered, value],
    );
    const projected = useMemo(
        () =>
            pairs.map((pair, index) => ({
                index,
                terms: [pair.name, typeof pair.value === "string" ? pair.value : pair.value.parameter],
            })),
        [pairs],
    );
    const table = useTemporaryTable(projected, { kind: "FORM_ROWS", rowId, enabled: pairs.length > 0 });
    const [editing, setEditing] = useState<Edit>();
    const [removing, setRemoving] = useState<number>();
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
    return (
        <section className="vq-section vq-http-request-entries">
            <div className="vq-dataset-field-header">
                <h3>{title}</h3>
                <Button
                    size="compact"
                    disabled={readOnly}
                    onClick={() => setEditing({ pair: { name: "", value: mode === "parameters" ? "string" : "" } })}
                >
                    <span aria-hidden="true">+ </span>
                    {addLabel}
                </Button>
            </div>
            {pairs.length === 0 ? (
                <p className="vq-http-entries-empty">{tx("No request entries.")}</p>
            ) : (
                <>
                    {table.error && <TemporaryTableStatus state={table} />}
                    <DataTable
                        label={title}
                        view={table.view}
                        busy={table.busy}
                        searchLabel={title}
                        allowPageJump={false}
                        exportAllowed={false}
                    >
                        <div className="table-scroll vq-dataset-table-scroll">
                            <table
                                className="vq-dataset-table vq-http-entries-table"
                                aria-label={title}
                                aria-busy={table.busy}
                            >
                                <colgroup>
                                    <col />
                                    <col />
                                    <col className={ordered ? "vq-http-ordered-actions" : "vq-http-entry-actions"} />
                                </colgroup>
                                <thead>
                                    <tr>
                                        <th scope="col">{tx("Name")}</th>
                                        <th scope="col">{tx(mode === "parameters" ? "Type" : "Value")}</th>
                                        <th scope="col" className="vq-http-entry-action-cell">
                                            <span
                                                className={
                                                    ordered
                                                        ? "vq-http-ordered-actions-label"
                                                        : "vq-http-entry-actions-label"
                                                }
                                            >
                                                {tx("Actions")}
                                            </span>
                                        </th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {table.view.rows.length === 0 && (
                                        <tr>
                                            <td colSpan={3} className="vq-table-empty">
                                                {tx(table.busy ? "正在加载 / Loading…" : "No matching entries.")}
                                            </td>
                                        </tr>
                                    )}
                                    {table.view.rows.map(({ index }) => {
                                        const pair = pairs[index];
                                        if (!pair) return null;
                                        const move = (offset: number) => {
                                            if (
                                                readOnly ||
                                                table.busy ||
                                                index + offset < 0 ||
                                                index + offset >= pairs.length
                                            )
                                                return;
                                            const next = [...pairs];
                                            [next[index], next[index + offset]] = [next[index + offset]!, next[index]!];
                                            write(next);
                                        };
                                        return (
                                            <tr key={index}>
                                                <td title={pair.name}>{pair.name || "—"}</td>
                                                <td
                                                    title={
                                                        typeof pair.value === "string"
                                                            ? pair.value
                                                            : pair.value.parameter
                                                    }
                                                >
                                                    {typeof pair.value === "string"
                                                        ? pair.value
                                                        : `${tx("Parameter")}: ${pair.value.parameter}`}
                                                </td>
                                                <td className="vq-http-entry-action-cell">
                                                    <div className="vq-http-entry-actions">
                                                        {ordered && (
                                                            <>
                                                                <Button
                                                                    tone="secondary"
                                                                    className="vq-icon-button"
                                                                    aria-label={tx("Move up")}
                                                                    title={tx("Move up")}
                                                                    disabled={readOnly || table.busy || index === 0}
                                                                    onClick={() => move(-1)}
                                                                >
                                                                    <span aria-hidden="true">↑</span>
                                                                </Button>
                                                                <Button
                                                                    tone="secondary"
                                                                    className="vq-icon-button"
                                                                    aria-label={tx("Move down")}
                                                                    title={tx("Move down")}
                                                                    disabled={
                                                                        readOnly ||
                                                                        table.busy ||
                                                                        index === pairs.length - 1
                                                                    }
                                                                    onClick={() => move(1)}
                                                                >
                                                                    <span aria-hidden="true">↓</span>
                                                                </Button>
                                                            </>
                                                        )}
                                                        <Button
                                                            tone="secondary"
                                                            className="vq-icon-button"
                                                            aria-label={tx("Edit entry")}
                                                            title={tx("Edit entry")}
                                                            disabled={readOnly || table.busy}
                                                            onClick={() =>
                                                                setEditing({ original: index, pair: { ...pair } })
                                                            }
                                                        >
                                                            <svg aria-hidden="true" width="16" height="16">
                                                                <use href={`${icons}#edit`} />
                                                            </svg>
                                                        </Button>
                                                        <Button
                                                            tone="danger"
                                                            className="vq-icon-button"
                                                            aria-label={tx("Remove entry")}
                                                            title={tx("Remove entry")}
                                                            disabled={readOnly || table.busy}
                                                            onClick={() => setRemoving(index)}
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
                                                                <path d={removeIconPath} />
                                                            </svg>
                                                        </Button>
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    </DataTable>
                </>
            )}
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
                open={removing !== undefined && !readOnly}
                onOpenChange={(open) => {
                    if (!open) setRemoving(undefined);
                }}
                title={tx("Remove entry")}
                description={tx("Remove request entry prompt")}
            >
                <p className="vq-catalog-removal-key">
                    <code>{removing === undefined ? "" : pairs[removing]?.name}</code>
                </p>
                <div className="vq-workspace-form-actions">
                    <Button tone="secondary" onClick={() => setRemoving(undefined)}>
                        {tx("Cancel")}
                    </Button>
                    <Button
                        tone="danger"
                        disabled={readOnly || removing === undefined || !pairs[removing]}
                        onClick={() => {
                            if (readOnly || removing === undefined) return;
                            write(pairs.filter((_, index) => index !== removing));
                            setRemoving(undefined);
                        }}
                    >
                        {tx("Remove entry")}
                    </Button>
                </div>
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
    const invalidName = mode === "parameters" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(pair.name);
    const invalid = (record && !pair.name.trim()) || invalidName || duplicate(pair.name);
    return (
        <FormDialog
            open
            onOpenChange={(open) => {
                if (!open) close();
            }}
            title={title}
        >
            <form
                className="vq-workspace-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!invalid) apply(pair);
                }}
            >
                <Field label={tx("Name")} htmlFor={`${id}-name`} required={record}>
                    <input
                        id={`${id}-name`}
                        value={pair.name}
                        required={record}
                        onChange={(event) => setPair({ ...pair, name: event.target.value })}
                    />
                </Field>
                {mode === "parameters" ? (
                    <Field label={tx("Type")} htmlFor={`${id}-type`} required>
                        <Select
                            id={`${id}-type`}
                            value={pair.value as string}
                            appearance="default-dropdown"
                            escapeClosesSelectOnly
                            onValueChange={(value) => setPair({ ...pair, value })}
                        >
                            {types.map((type) => (
                                <SelectItem key={type} value={type}>
                                    {type}
                                </SelectItem>
                            ))}
                        </Select>
                    </Field>
                ) : (
                    <>
                        {!record && (
                            <Field label={tx("Query input")} htmlFor={`${id}-input`}>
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
                            required={!literal}
                        >
                            {literal ? (
                                <input
                                    id={`${id}-value`}
                                    value={pair.value as string}
                                    onChange={(event) => setPair({ ...pair, value: event.target.value })}
                                />
                            ) : (
                                <EditorChoiceSelect
                                    id={`${id}-value`}
                                    field="parameters"
                                    label={tx("Parameter name")}
                                    value={(pair.value as { parameter: string }).parameter}
                                    onChange={(parameter) => setPair({ ...pair, value: { parameter } })}
                                />
                            )}
                        </Field>
                    </>
                )}
                {duplicate(pair.name) && <p role="alert">{tx("Duplicate request entry name")}</p>}
                {invalidName && pair.name && <p role="alert">{tx("Invalid request parameter name")}</p>}
                <div className="vq-workspace-form-actions">
                    <Button tone="secondary" onClick={close}>
                        {tx("Cancel")}
                    </Button>
                    <Button type="submit" disabled={invalid}>
                        {tx("Apply")}
                    </Button>
                </div>
            </form>
        </FormDialog>
    );
}
