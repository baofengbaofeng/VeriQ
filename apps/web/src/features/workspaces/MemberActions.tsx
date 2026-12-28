import { UuidText } from "@veriq/ui";
import { RowActions, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { Tooltip } from "../../components/Tooltip";
import { IconButton } from "../../components/Button";
import { DialogActions, DialogHeading, DialogSurface } from "@veriq/ui";
import { canExportWorkspaceTable, hasWorkspacePermission } from "./workspace-access";
import { useCollectionPage } from "../../components/collection-page";
/**
 * Workspace member management uses authorized member records; the user-selected role and membership status are
 * submitted together, and owner-related changes are re-verified by the server.
 */
import { requestErrorMessage, retryTable } from "../../components/ErrorState";
import { StatusTag } from "../../components/StatusTag";
import { useContext, useId, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";

import { workspaceApi, type Member, type Workspace } from "./adapters";
import { Auth } from "../accounts/auth-context";
import icons from "../../styles/admin-icons.svg?no-inline";
import { Button, Field, Select, SelectItem } from "../../components";
import { tx, useAppLocale } from "../../i18n/locale";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { useAction } from "../../components/ui";
import { useWorkspace } from "./WorkspaceContext";

type ActionMember = Pick<Member, "revision" | "email" | "userId" | "role" | "status" | "userDisabled">;
type Management = { ws: Workspace; refresh: () => Promise<void> };
const roles = ["OWNER", "ADMIN", "EDITOR", "EXECUTOR", "VIEWER"] as const;

export function MemberTextCell({ value, kind }: { value: string; kind: "email" | "id" | "name" }) {
    return (
        <td className={`vq-member-${kind}`} data-vq-identifier={kind === "id" || undefined}>
            <Tooltip content={value}>
                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users can reveal the full value. */}
                <span tabIndex={0}>{kind === "id" ? <UuidText withTooltip={false}>{value}</UuidText> : value}</span>
            </Tooltip>
        </td>
    );
}

export function MemberActions({ ws, member, refresh }: Management & { member: ActionMember }) {
    useAppLocale();
    const { signal } = useWorkspace();
    const { user } = useContext(Auth);
    const self = !user || user.id === member.userId;
    const [open, setOpen] = useState(false);
    const [role, setRole] = useState(member.role);
    const [status, setStatus] = useState(member.status);
    const [revision, setRevision] = useState(member.revision);
    const action = useAction();
    const roleId = useId();
    const statusId = useId();
    if (
        ws.archived ||
        !hasWorkspacePermission(ws, "manage_members") ||
        (member.role === "OWNER" && !hasWorkspacePermission(ws, "ownership"))
    )
        return null;
    return (
        <RowActions className="vq-workspace-member-actions">
            <Dialog.Root
                open={open}
                onOpenChange={(next) => {
                    if (next) {
                        setRole(member.role);
                        setStatus(member.status);
                        setRevision(member.revision);
                    }
                    setOpen(next);
                }}
            >
                <Dialog.Trigger asChild>
                    <IconButton
                        tone="secondary"
                        disabled={self}
                        aria-label={tx("Edit membership")}
                        tooltip={tx("Edit membership")}
                    >
                        <svg aria-hidden="true" width="16" height="16">
                            <use href={`${icons}#edit`} />
                        </svg>
                    </IconButton>
                </Dialog.Trigger>
                <DialogSurface>
                    <DialogHeading
                        title={tx("Edit membership")}
                        description={tx("Set the workspace role and access status for {{email}}.", {
                            email: member.email,
                        })}
                    />
                    <form
                        className="stack"
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (
                                self ||
                                action.busy ||
                                signal?.aborted ||
                                (role === member.role && status === member.status)
                            )
                                return;
                            const submitter = (event.nativeEvent as SubmitEvent).submitter;
                            void action.submit(
                                async (complete) => {
                                    await workspaceApi.updateMember(
                                        ws.id,
                                        member.userId,
                                        { role, status, expectedRevision: revision },
                                        signal,
                                    );
                                    if (signal?.aborted) return;
                                    complete("Membership updated", () => setOpen(false));
                                    await refresh();
                                },
                                { waitingFrom: submitter, signal, dismissible: false },
                            );
                        }}
                    >
                        <Field htmlFor={roleId} label={tx("Role")} hint={tx("Member role guidance")} required>
                            <Select
                                id={roleId}
                                value={role}
                                required
                                onValueChange={(value) => {
                                    const choice = roles.find((candidate) => candidate === value);
                                    if (choice) setRole(choice);
                                }}
                            >
                                {roles
                                    .filter((value) => value !== "OWNER" || hasWorkspacePermission(ws, "ownership"))
                                    .map((value) => (
                                        <SelectItem
                                            key={value}
                                            value={value}
                                            disabled={value === "OWNER" && member.userDisabled}
                                        >
                                            {tx(value)}
                                        </SelectItem>
                                    ))}
                            </Select>
                        </Field>
                        <Field
                            htmlFor={statusId}
                            label={tx("Membership status")}
                            hint={tx("Member status guidance")}
                            required
                        >
                            <Select
                                id={statusId}
                                value={status}
                                required
                                onValueChange={(value) => {
                                    if (value === "ACTIVE" || value === "DISABLED") setStatus(value);
                                }}
                            >
                                <SelectItem value="ACTIVE">{tx("Active")}</SelectItem>
                                <SelectItem value="DISABLED">{tx("Disabled")}</SelectItem>
                            </Select>
                        </Field>
                        <DialogActions>
                            <Dialog.Close asChild>
                                <Button type="button" tone="secondary">
                                    {tx("Cancel")}
                                </Button>
                            </Dialog.Close>
                            <Button
                                type="submit"
                                disabled={action.busy || (role === member.role && status === member.status)}
                            >
                                {tx("Save member")}
                            </Button>
                        </DialogActions>
                    </form>
                </DialogSurface>
            </Dialog.Root>
            <ConfirmDialog
                title="Remove member"
                trigger="Remove member"
                triggerClassName="vq-icon-button vq-workspace-member-remove"
                triggerIcon={
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                        <circle cx="9" cy="7" r="3" stroke="currentColor" strokeWidth="1.6" />
                        <path
                            d="M3 21v-2a6 6 0 0 1 12 0v2m2-9h6"
                            stroke="currentColor"
                            strokeWidth="1.6"
                            strokeLinecap="round"
                        />
                    </svg>
                }
                triggerTitle={tx(self ? "You cannot remove yourself from this Workspace." : "Remove member")}
                confirmLabel={tx("Remove member")}
                confirmClassName="vq-danger"
                disabled={action.busy || self}
                confirmAfterClose
                onConfirm={(trigger) => {
                    if (!trigger || self || signal?.aborted) return;
                    void action.submit(
                        async (complete) => {
                            await workspaceApi.removeMember(ws.id, member.userId, member.revision, signal);
                            complete("Member removed");
                            await refresh();
                        },
                        { waitingFrom: trigger, signal },
                    );
                }}
            >
                <p>{tx("Remove {{email}} from this Workspace?", { email: member.email })}</p>
            </ConfirmDialog>
        </RowActions>
    );
}

/**
 * Regular workspace members obtain names, account status, and roles from the members API; the server's system
 * account directory is used only in the global administrator view.
 */
export function MemberRoster({ ws, refresh }: Management) {
    const { signal } = useWorkspace();
    const members = useCollectionPage({
        sorting: {
            table: "members",
            fields: { role: tx("Role"), status: tx("Membership status"), createdAt: tx("Created") },
        },
        queryKey: ["workspace-members", ws.id],
        queryFn: ({ pageParam, signal: request }) =>
            workspaceApi.members(ws.id, pageParam, signal ? AbortSignal.any([signal, request]) : request),
    });
    const view = {
        ...members.view,
        rows: members.isSuccess ? members.data.items : [],
        filteredCount: members.isError ? 0 : members.view.filteredCount,
        pageCount: members.isError ? members.view.page : members.view.pageCount,
    };
    const manage = !ws.archived && hasWorkspacePermission(ws, "manage_members");
    const columns = manage ? 5 : 4;
    return (
        <DataTable
            label={tx("Members")}
            searchLabel={tx("Search users")}
            view={view}
            exportAllowed={members.isSuccess && canExportWorkspaceTable(ws)}
            busy={!members.isSuccess || members.isFetching}
            exportColumns={[
                { label: tx("Email"), value: (row) => row.email },
                { label: tx("Display name"), value: (row) => row.displayName },
                { label: tx("Role"), value: (row) => tx(row.role) },
                { label: tx("Membership status"), value: (row) => tx(row.status === "ACTIVE" ? "Active" : "Disabled") },
            ]}
        >
            <TableViewport>
                <Table appearance="standard" className="vq-workspace-table vq-directory-table vq-directory-roster">
                    <caption className="vq-visually-hidden">{tx("Members")}</caption>
                    <thead>
                        <tr>
                            <th className="vq-directory-email">{tx("Email")}</th>
                            <th className="vq-directory-name">{tx("Display name")}</th>
                            <th className="vq-table-compact">{tx("Role")}</th>
                            <th className="vq-table-center vq-table-compact">{tx("Membership status")}</th>
                            {manage && <TableActionHeader className="vq-workspace-actions-column" />}
                        </tr>
                    </thead>
                    <TableBody
                        columns={columns}
                        loading={members.isFetching && !view.rows.length}
                        loadingLabel={tx("Loading users…")}
                    >
                        {view.rows.map((row) => (
                            <tr key={row.userId}>
                                <MemberTextCell kind="email" value={row.email} />
                                <MemberTextCell kind="name" value={row.displayName} />
                                <td>{tx(row.role)}</td>
                                <td>
                                    <StatusTag tone={row.status === "ACTIVE" ? "success" : "neutral"}>
                                        {tx(row.status === "ACTIVE" ? "Active" : "Disabled")}
                                    </StatusTag>
                                </td>
                                {manage && (
                                    <TableActionCell className="vq-workspace-actions-column">
                                        <MemberActions ws={ws} member={row} refresh={refresh} />
                                    </TableActionCell>
                                )}
                            </tr>
                        ))}
                        {!view.rows.length && (
                            <tr>
                                <TableStateCell colSpan={columns}>
                                    {members.error ? (
                                        <div role="alert" className="vq-query-error">
                                            <span>{requestErrorMessage(members.error)}</span>
                                            <Button
                                                tone="secondary"
                                                onClick={(event) => retryTable(event.currentTarget, members.refetch)}
                                            >
                                                {tx("Retry members")}
                                            </Button>
                                        </div>
                                    ) : (
                                        tx("No matching users.")
                                    )}
                                </TableStateCell>
                            </tr>
                        )}
                    </TableBody>
                </Table>
            </TableViewport>
        </DataTable>
    );
}
