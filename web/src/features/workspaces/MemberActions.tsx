import { canExportWorkspaceTable, hasWorkspacePermission } from "./workspace-access";
import { useCollectionPage } from "../../components/collection-page";
/**
 * Workspace member management uses authorized member records; the user-selected role and membership status are
 * submitted together, and owner-related changes are re-verified by the server.
 */
import { useContext, useId, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import type { PlatformComponents } from "@veriq/contracts";
import { workspaceApi, type Workspace } from "./adapters";
import { Auth } from "../accounts/auth-context";
import icons from "../../styles/admin-icons.svg?no-inline";
import { Button, Select, SelectItem } from "../../components";
import { tx } from "../../i18n/locale";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { DataTable } from "../../components/table-view";
import { useAction } from "../../components/ui";
import { useWorkspace } from "./WorkspaceContext";

type Member = PlatformComponents["schemas"]["MemberDTO"];
type ActionMember = Pick<Member, "email" | "userId" | "role" | "status" | "userDisabled">;
type Management = { ws: Workspace; refresh: () => Promise<void> };
const roles = ["OWNER", "ADMIN", "EDITOR", "EXECUTOR", "VIEWER"] as const;

export function MemberActions({ ws, member, refresh }: Management & { member: ActionMember }) {
    const { signal } = useWorkspace();
    const { user } = useContext(Auth);
    const self = !user || user.id === member.userId;
    const [open, setOpen] = useState(false);
    const [role, setRole] = useState(member.role);
    const [status, setStatus] = useState(member.status);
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
        <div className="vq-workspace-member-actions">
            <Dialog.Root
                open={open}
                onOpenChange={(next) => {
                    if (next) {
                        setRole(member.role);
                        setStatus(member.status);
                    }
                    setOpen(next);
                }}
            >
                <Dialog.Trigger asChild>
                    <Button
                        size="compact"
                        tone="secondary"
                        className="vq-icon-button"
                        aria-label={tx("Edit membership")}
                        title={tx("Edit membership")}
                    >
                        <svg aria-hidden="true" width="16" height="16">
                            <use href={`${icons}#edit`} />
                        </svg>
                    </Button>
                </Dialog.Trigger>
                <Dialog.Portal>
                    <Dialog.Overlay className="vq-overlay vq-workspace-overlay" />
                    <Dialog.Content className="vq-dialog vq-workspace-dialog">
                        <Dialog.Title>{tx("Edit membership")}</Dialog.Title>
                        <Dialog.Description>{member.email}</Dialog.Description>
                        <form
                            className="stack"
                            onSubmit={(event) => {
                                event.preventDefault();
                                if (
                                    action.busy ||
                                    signal?.aborted ||
                                    (role === member.role && status === member.status)
                                )
                                    return;
                                void action.submit(async (complete) => {
                                    await workspaceApi.updateMember(ws.id, member.userId, { role, status }, signal);
                                    if (signal?.aborted) return;
                                    setOpen(false);
                                    complete("Membership updated");
                                    await refresh();
                                });
                            }}
                        >
                            <label htmlFor={roleId}>
                                {tx("Role")}
                                <Select
                                    id={roleId}
                                    aria-label={tx("Role")}
                                    value={role}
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
                            </label>
                            <label htmlFor={statusId}>
                                {tx("Membership status")}
                                <Select
                                    id={statusId}
                                    aria-label={tx("Membership status")}
                                    value={status}
                                    onValueChange={(value) => {
                                        if (value === "ACTIVE" || value === "DISABLED") setStatus(value);
                                    }}
                                >
                                    <SelectItem value="ACTIVE">{tx("Active")}</SelectItem>
                                    <SelectItem value="DISABLED">{tx("Disabled")}</SelectItem>
                                </Select>
                            </label>
                            <div className="vq-workspace-form-actions">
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
                            </div>
                        </form>
                    </Dialog.Content>
                </Dialog.Portal>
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
                            await workspaceApi.removeMember(ws.id, member.userId, signal);
                            complete("Member removed");
                            await refresh();
                        },
                        { waitingFrom: trigger, signal },
                    );
                }}
            >
                <p>{tx("Remove {{email}} from this Workspace?", { email: member.email })}</p>
            </ConfirmDialog>
        </div>
    );
}

/**
 * Regular workspace members obtain names, account status, and roles from the members API; the server's system
 * account directory is used only in the global administrator view.
 */
export function MemberRoster({ ws, refresh }: Management) {
    const { signal } = useWorkspace();
    const members = useCollectionPage({
        queryKey: ["workspace-members", ws.id],
        queryFn: ({ pageParam, signal: request }) =>
            workspaceApi.members(ws.id, pageParam, signal ? AbortSignal.any([signal, request]) : request),
    });
    const view = { ...members.view, rows: members.isSuccess ? members.data.items : [] };
    const manage = !ws.archived && hasWorkspacePermission(ws, "manage_members");
    return (
        <DataTable
            label={tx("Members")}
            searchLabel={tx("Search users")}
            view={view}
            exportAllowed={canExportWorkspaceTable(ws)}
            busy={!members.isSuccess || members.isFetching}
            exportColumns={[
                { label: tx("Email"), value: (row) => row.email },
                { label: tx("Display name"), value: (row) => row.displayName },
                { label: tx("Role"), value: (row) => tx(row.role) },
                { label: tx("Membership status"), value: (row) => tx(row.status === "ACTIVE" ? "Active" : "Disabled") },
            ]}
        >
            {members.isError ? (
                <Button tone="secondary" onClick={() => void members.refetch()}>
                    {tx("Retry members")}
                </Button>
            ) : (
                <div className="table-scroll">
                    <table className="vq-user-table vq-workspace-table">
                        <caption className="vq-visually-hidden">{tx("Members")}</caption>
                        <thead>
                            <tr>
                                <th>{tx("Email")}</th>
                                <th>{tx("Display name")}</th>
                                <th>{tx("Role")}</th>
                                <th>{tx("Membership status")}</th>
                                {manage && (
                                    <th className="vq-workspace-actions-column">
                                        <span className="vq-workspace-member-actions-label">{tx("Actions")}</span>
                                    </th>
                                )}
                            </tr>
                        </thead>
                        <tbody>
                            {view.rows.map((row) => (
                                <tr key={row.userId}>
                                    <td>{row.email}</td>
                                    <td>{row.displayName}</td>
                                    <td>{tx(row.role)}</td>
                                    <td>{tx(row.status === "ACTIVE" ? "Active" : "Disabled")}</td>
                                    {manage && (
                                        <td className="vq-workspace-actions-column">
                                            <MemberActions ws={ws} member={row} refresh={refresh} />
                                        </td>
                                    )}
                                </tr>
                            ))}
                            {!view.rows.length && (
                                <tr>
                                    <td className="vq-table-empty" colSpan={manage ? 5 : 4}>
                                        {tx(members.isPending ? "Loading users…" : "No matching users.")}
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>
            )}
        </DataTable>
    );
}
