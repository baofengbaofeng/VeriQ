import { useMemo } from "react";
import { IconButton, AddIcon } from "../../../components/Button";
import { DataTable, Table, TableBody, TableStateCell, TableViewport } from "../../../components/table-view";
import { TableActionCell, TableActionHeader } from "../../../components/TableActions";
import { tx } from "../../../i18n/locale";
import { TemporaryTableStatus, useTemporaryTable } from "../../temporary-tables/temporary-table";
import { usePrimitiveRows } from "../datasets/row-identity";
import { DraftFieldTarget, ResourceRowAction, useSet, useValue } from "../fields";

const rowId = (row: { id: string }) => row.id;

export function EnvironmentValues({
    name,
    label,
    required = false,
    describedBy,
}: {
    name: string;
    label: string;
    required?: boolean;
    describedBy?: string;
}) {
    const addLabel = tx("添加 / Add ") + label;
    const values = useValue<string[] | undefined>(name) ?? [];
    const rows = usePrimitiveRows(values.length);
    const set = useSet();
    const indexed = useMemo(
        () => values.map((value, index) => ({ id: rows.keys[index], index, terms: [value] })),
        [values, rows.keys],
    );
    const table = useTemporaryTable(indexed, { kind: "FORM_ROWS", rowId });
    return (
        <DraftFieldTarget name={name} group>
            <div className="vq-environment-values">
                <TemporaryTableStatus state={table} />
                <DataTable
                    label={label}
                    view={table.view}
                    busy={table.busy}
                    searchLabel={label}
                    actions={
                        <IconButton
                            aria-label={addLabel}
                            tooltip={addLabel}
                            tone="ghost"
                            disabled={table.busy}
                            onClick={() => {
                                rows.append();
                                set(name, [...values, ""]);
                                table.view.revealLastPage();
                            }}
                        >
                            <AddIcon />
                        </IconButton>
                    }
                >
                    <TableViewport>
                        <Table aria-label={label}>
                            <thead>
                                <tr>
                                    <th>
                                        {required && (
                                            <span className="vq-field-required" aria-hidden="true">
                                                *
                                            </span>
                                        )}
                                        {label}
                                    </th>
                                    <TableActionHeader />
                                </tr>
                            </thead>
                            <TableBody columns={2} loading={table.busy && !table.view.rows.length}>
                                {!table.view.rows.length && (
                                    <tr>
                                        <TableStateCell colSpan={2}>{tx("No matching values")}</TableStateCell>
                                    </tr>
                                )}
                                {table.view.rows.map(({ id, index }) => (
                                    <tr key={id}>
                                        <td>
                                            <input
                                                aria-label={label + " " + (index + 1)}
                                                aria-describedby={describedBy}
                                                value={values[index] ?? ""}
                                                aria-required="true"
                                                onChange={(event) =>
                                                    set(
                                                        name,
                                                        values.map((value, i) =>
                                                            i === index ? event.target.value : value,
                                                        ),
                                                    )
                                                }
                                            />
                                        </td>
                                        <TableActionCell>
                                            <ResourceRowAction
                                                icon="remove"
                                                label={tx("删除 / Remove") + " · " + label + " " + (index + 1)}
                                                disabled={table.busy || (required && values.length === 1)}
                                                onClick={() => {
                                                    rows.remove(index);
                                                    set(
                                                        name,
                                                        values.filter((_, i) => i !== index),
                                                    );
                                                }}
                                            />
                                        </TableActionCell>
                                    </tr>
                                ))}
                            </TableBody>
                        </Table>
                    </TableViewport>
                </DataTable>
            </div>
        </DraftFieldTarget>
    );
}
