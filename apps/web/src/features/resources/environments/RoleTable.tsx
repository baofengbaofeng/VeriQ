import { useMemo, useState, type ReactNode } from "react";
import type { EnvironmentRoleV1 } from "@veriq/contracts";
import { Button, DialogActions, Section, UuidText } from "@veriq/ui";
import { IconButton, AddIcon } from "../../../components/Button";
import { FormDialog } from "../../../components/FormDialog";
import { DataTable, Table, TableBody, TableViewport, TableStateCell } from "../../../components/table-view";
import { TableActionCell, TableActionHeader, RowActions } from "../../../components/TableActions";
import { tx } from "../../../i18n/locale";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { useTemporaryTable, TemporaryTableStatus } from "../../temporary-tables/temporary-table";
import { DraftFieldTarget, ResourceRowAction, useSet, useValue } from "../fields";
import { StepFieldEditor } from "../cases/StepFieldFlow";

const path = "content.document.roles";

export function RoleTable({
    readOnly,
    busy,
    fields,
    settings,
}: {
    readOnly: boolean;
    busy: boolean;
    fields: (path: string) => ReactNode;
    settings?: ReactNode;
}) {
    const roles = useValue<EnvironmentRoleV1[]>(path);
    const set = useSet();
    const [editing, edit] = useState<number>();
    const [removing, remove] = useState<number>();
    const indexed = useMemo(
        () => roles.map(({ roleKey, secretRef }, index) => ({ index, terms: [roleKey, secretRef] })),
        [roles],
    );
    const table = useTemporaryTable(indexed, { kind: "FORM_ROWS" });
    const title = tx("业务角色身份 / Business role identities");
    const locked = readOnly || busy;
    const adding = editing === roles.length;
    const target =
        editing === undefined
            ? undefined
            : (roles[editing] ?? { roleKey: "", authAdapterVersionId: "", secretRef: "", secretVersionId: "" });
    function move(index: number, to: number) {
        if (locked || table.busy || to < 0 || to >= roles.length) return;
        const next = [...roles];
        next.splice(to, 0, ...next.splice(index, 1));
        set(path, next);
        if (!table.view.search) table.view.revealPage(Math.floor(to / table.view.pageSize) + 1);
    }
    return (
        <Section title={title}>
            <DraftFieldTarget name={path} group>
                <TemporaryTableStatus state={table} />
                <DataTable
                    view={table.view}
                    label={title}
                    busy={table.busy}
                    searchLabel={tx("Search environment roles")}
                    actions={
                        <>
                            {settings}
                            {!readOnly && (
                                <IconButton
                                    tone="ghost"
                                    aria-label={tx("Add environment role")}
                                    tooltip={tx("Add environment role")}
                                    disabled={busy || table.busy}
                                    onClick={() => edit(roles.length)}
                                >
                                    <AddIcon />
                                </IconButton>
                            )}
                        </>
                    }
                >
                    <TableViewport>
                        <Table aria-label={title}>
                            <thead>
                                <tr>
                                    <th>{tx("业务角色 Key / Role key")}</th>
                                    <th>{tx("Pinned adapter")}</th>
                                    <th>{tx("凭证引用 / Secret reference")}</th>
                                    <th>{tx("Pinned credential")}</th>
                                    <th>{tx("Allowed identities")}</th>
                                    {!readOnly && <TableActionHeader />}
                                </tr>
                            </thead>
                            <TableBody
                                columns={readOnly ? 5 : 6}
                                loading={table.busy && !table.view.rows.length}
                                loadingLabel={tx("Loading")}
                            >
                                {!table.view.rows.length && (
                                    <tr>
                                        <TableStateCell colSpan={readOnly ? 5 : 6}>
                                            {tx("No environment roles")}
                                        </TableStateCell>
                                    </tr>
                                )}
                                {table.view.rows.map(({ index }) => {
                                    const role = roles[index];
                                    if (!role) return null;
                                    const label = tx("Case step item edit", { name: role.roleKey });
                                    return (
                                        <tr key={index}>
                                            <td data-vq-identifier>{role.roleKey}</td>
                                            <td>
                                                <UuidText>{role.authAdapterVersionId}</UuidText>
                                            </td>
                                            <td data-vq-identifier>{role.secretRef}</td>
                                            <td>
                                                <UuidText>{role.secretVersionId}</UuidText>
                                            </td>
                                            <td data-vq-identifier>
                                                <UuidText>{role.allowedIdentityIds?.join(", ") ?? ""}</UuidText>
                                            </td>
                                            {!readOnly && (
                                                <TableActionCell>
                                                    <RowActions>
                                                        <ResourceRowAction
                                                            icon="up"
                                                            label={tx("Move row {{position}} up", {
                                                                position: index + 1,
                                                            })}
                                                            disabled={table.busy || !index}
                                                            onClick={() => move(index, index - 1)}
                                                        />
                                                        <ResourceRowAction
                                                            icon="down"
                                                            label={tx("Move row {{position}} down", {
                                                                position: index + 1,
                                                            })}
                                                            disabled={table.busy || index === roles.length - 1}
                                                            onClick={() => move(index, index + 1)}
                                                        />
                                                        <IconButton
                                                            tone="ghost"
                                                            tooltip={label}
                                                            aria-label={label}
                                                            disabled={table.busy}
                                                            onClick={() => edit(index)}
                                                        >
                                                            <svg aria-hidden="true" width="16" height="16">
                                                                <use href={icons + "#edit"} />
                                                            </svg>
                                                        </IconButton>
                                                        <ResourceRowAction
                                                            icon="remove"
                                                            label={tx("Case step item remove", { name: role.roleKey })}
                                                            disabled={table.busy || roles.length === 1}
                                                            onClick={() => remove(index)}
                                                        />
                                                    </RowActions>
                                                </TableActionCell>
                                            )}
                                        </tr>
                                    );
                                })}
                            </TableBody>
                        </Table>
                    </TableViewport>
                </DataTable>
            </DraftFieldTarget>
            <FormDialog
                open={!!target && !locked}
                onOpenChange={(open) => {
                    if (!open) edit(undefined);
                }}
                title={tx(adding ? "Add environment role" : "Edit environment role")}
                description={tx("Environment role hint")}
                size="wide"
            >
                {target && editing !== undefined && !locked && (
                    <StepFieldEditor
                        item={target}
                        schema="EnvironmentRoleV1"
                        readOnly={false}
                        fields={fields}
                        close={() => edit(undefined)}
                        apply={(role) => {
                            const next = [...roles];
                            next[editing] = role;
                            set(path, next);
                            edit(undefined);
                            if (adding) table.view.revealLastPage();
                        }}
                    />
                )}
            </FormDialog>
            <FormDialog
                confirmation
                open={!locked && removing !== undefined}
                onOpenChange={(open) => {
                    if (!open) remove(undefined);
                }}
                title={tx("Remove environment role")}
                description={tx("Confirm environment role removal", { name: roles[removing ?? -1]?.roleKey })}
            >
                <DialogActions>
                    <Button tone="secondary" onClick={() => remove(undefined)}>
                        {tx("Cancel")}
                    </Button>
                    <Button
                        tone="danger"
                        disabled={locked}
                        onClick={() => {
                            if (locked || removing === undefined || roles.length <= 1) return;
                            set(
                                path,
                                roles.filter((_, index) => index !== removing),
                            );
                            remove(undefined);
                        }}
                    >
                        {tx("移除 / Remove")}
                    </Button>
                </DialogActions>
            </FormDialog>
        </Section>
    );
}
