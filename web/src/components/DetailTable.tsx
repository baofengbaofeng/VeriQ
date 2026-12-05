import type { ReactNode } from "react";
import { tx, useAppLocale } from "../i18n/locale";
import { TableViewport, Table, DataTable, TableBody } from "./table-view";
import "./detail-table.css";

export function DetailTable({
    label,
    fields,
}: {
    label: string;
    fields: readonly { label: string; value: ReactNode }[];
}) {
    useAppLocale();
    return (
        <div className="vq-detail-table">
            <DataTable label={label}>
                <TableViewport pinEdges={false}>
                    <Table numberRows={false}>
                        <caption className="vq-visually-hidden">{label}</caption>
                        <TableBody columns={2}>
                            {fields.map(({ label, value }) => (
                                <tr key={label}>
                                    <th scope="row">{tx("Detail field label", { label })}</th>
                                    <td>{value}</td>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </div>
    );
}
