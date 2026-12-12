import { UuidText } from "@veriq/ui";
import type { ReactNode } from "react";
import { tx, useAppLocale } from "../i18n/locale";
import { TableViewport, Table, DataTable, TableBody } from "./table-view";
import "./detail-table.css";

export function DetailTable({
    label,
    fields,
    trailingColumn = false,
}: {
    label: string;
    fields: readonly { label: string; value: ReactNode; trailing?: ReactNode; identifier?: boolean }[];
    trailingColumn?: boolean;
}) {
    useAppLocale();
    return (
        <div className="vq-detail-table">
            <DataTable label={label}>
                <TableViewport pinEdges={false}>
                    <Table numberRows={false}>
                        <caption className="vq-visually-hidden">{label}</caption>
                        <TableBody layout="fields" columns={trailingColumn ? 3 : 2}>
                            {fields.map(({ label, value, trailing, identifier }) => (
                                <tr key={label}>
                                    <th scope="row">{tx("Detail field label", { label })}</th>
                                    <td data-vq-identifier={identifier || undefined}>
                                        {typeof value === "string" ? (
                                            <UuidText abbreviate={false}>{value}</UuidText>
                                        ) : (
                                            value
                                        )}
                                    </td>
                                    {trailingColumn && <td className="vq-detail-table-trailing">{trailing}</td>}
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </div>
    );
}
