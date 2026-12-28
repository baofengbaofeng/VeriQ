import { useTableSort } from "../../components/table-sort";
import { PageLoading } from "../../components/PageLoading";
import { retryTable } from "../../components/ErrorState";
/**
 * The user management page is owned by the current system administrator identity; the list keeps the submitted
 * filters and current page number, and operation results appear only after server confirmation.
 * A reset link lives only in the current administrator's dialog and is dropped on dismissal or unmount.
 */

import { TableActionCell, RowActions, TableActionHeader } from "../../components/TableActions";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Navigate } from "react-router-dom";
import { accountApi, type ResetLink, type User, type UserListQuery } from "./adapters";
import { ApiError } from "../../transport/api";
import { Auth } from "./auth-context";
import { copyForAudit, useUiAudit } from "../audit/audit-context";
import { Avatar, Button, Field, IconButton, Input, Select, SelectItem, ToggleSwitch } from "../../components";
import { TableFilters } from "../../components/TableFilters";
import { tx, useAppLocale } from "../../i18n/locale";
import { useDisplayTimestamp } from "../../i18n/display-time-zone";
import { OneTimeTokenField } from "../../components/OneTimeTokenField";
import { defaultTablePageSize } from "../../lib/page-query";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { Notice, Panel, useAction, values } from "../../components/ui";
import { nonBlankTextPattern } from "../../components/inline-form-validation";
import { Tooltip } from "../../components/Tooltip";
import adminIcons from "../../styles/admin-icons.svg?no-inline";
import "./account-management.css";
import { FormDialog } from "../../components/FormDialog";

const firstUserPage = { number: 1, total: 0, pageCount: 1 };
const userPageSizes = [1, 5, 10, 20, 25, 50, 100];
type ListFailure = { message: string; number: number };

/**
 * The workbook exposes a localized access summary without internal identifiers or session operation credentials.
 */
function userAccess(user: User) {
    if (user.disabled) return tx("Disabled");
    return tx(user.systemAdmin ? "System administrator" : "User");
}

/**
 * The permission guard sits outside the list and drawer; switching identity unmounts write receipts and in-memory
 * one-time links while also ending list requests.
 */
export function AdminUsers() {
    useAppLocale();
    const { user } = useContext(Auth);
    if (!user) return <Navigate to="/login" />;
    if (!user.systemAdmin)
        return (
            <Panel title={tx("Access restricted")}>
                <p role="alert">{tx("System administrator permission is required.")}</p>
            </Panel>
        );
    return <UserDirectory key={user.id} userId={user.id} />;
}

/**
 * Mounts the directory only under an identity with administrative permission. Input drafts, submitted filters,
 * query state, and business receipts each keep their own state.
 */
function UserDirectory({ userId }: { userId: string }) {
    const action = useAction();
    const recordAudit = useUiAudit();
    const displayTime = useDisplayTimestamp();
    const [users, setUsers] = useState<User[] | null>(null);
    const [listing, setListing] = useState(true);
    const [failure, setFailure] = useState<ListFailure>();
    const [link, setLink] = useState<ResetLink>();
    const [createOpen, setCreateOpen] = useState(false);
    const [filters, setFilters] = useState<UserListQuery>({ size: defaultTablePageSize });
    const [query, setQuery] = useState("");
    const hasFilters =
        !!filters.q?.trim() || filters.disabled !== undefined || filters.accountRole || filters.permissions;
    const [pagination, setPagination] = useState(firstUserPage);
    const createTrigger = useRef<HTMLButtonElement>(null);
    const resetTrigger = useRef<HTMLButtonElement | null>(null);
    const sort = useTableSort({
        table: "users",
        fields: {
            disabled: tx("Enabled status"),
            systemAdmin: tx("Administrator permission"),
            createdAt: tx("Created"),
        },
    });
    const key = JSON.stringify([filters, sort.value]);
    const owner = useRef({ key, request: 0, controller: new AbortController() });
    const locked = listing || action.busy;

    /**
     * Search and filter drafts do not start requests; only submission replaces the query ownership. A stale query,
     * or a stale refresh after a write, must not clear the new query's page number and data.
     */
    useLayoutEffect(() => {
        const controller = new AbortController();
        owner.current = { key, request: 0, controller };
        setUsers(null);
        setListing(true);
        setFailure(undefined);
        setPagination(firstUserPage);
        return () => controller.abort();
    }, [key]);

    /**
     * Reads the given page and shows the server's current user list; failures stay in the list area and retry the
     * original query, and late responses from an old identity must not overwrite the results.
     */
    const load = useCallback(
        async (number = 1): Promise<void> => {
            const active = owner.current;
            const signal = active.controller.signal;
            if (signal.aborted || active.key !== key) return;
            const request = ++active.request;
            const current = () => !signal.aborted && active.request === request;
            setListing(true);
            setFailure(undefined);
            try {
                const page = await accountApi.users({ ...filters, page: number, sort: sort.value }, signal);
                if (!current()) return;
                setUsers(page.items);
                setPagination({ number, total: page.total, pageCount: Math.max(1, page.totalPages) });
            } catch (error) {
                if (current()) {
                    setUsers(null);
                    setPagination(firstUserPage);
                    setFailure({
                        message: error instanceof ApiError ? error.message : "Unable to reach VeriQ. Please try again.",
                        number,
                    });
                }
            } finally {
                if (current()) setListing(false);
            }
        },
        [filters, key, sort.value],
    );
    useEffect(() => {
        void load();
    }, [load]);

    /**
     * Refresh only the directory that submitted the confirmed write.
     */
    function update(
        target: User,
        changes: { disabled?: boolean; systemAdmin?: boolean },
        message: string,
        trigger: HTMLButtonElement,
    ) {
        if (target.id === userId) return;
        const request = owner.current;
        void action.submit(
            async (complete) => {
                await accountApi.updateUser(target.id, changes);
                if (!request.controller.signal.aborted) {
                    complete(message);
                    await load();
                }
            },
            { waitingFrom: trigger, signal: request.controller.signal },
        );
    }

    /**
     * Deliver the link directly to its dialog only while the requesting directory is still active.
     */
    function issueResetLink(targetId: string, trigger: HTMLButtonElement) {
        if (targetId === userId) return;
        const request = owner.current;
        void action.submit(
            async () => {
                const issued = await accountApi.resetLink(targetId);
                if (!request.controller.signal.aborted) {
                    resetTrigger.current = trigger;
                    setLink(issued);
                }
            },
            { waitingFrom: trigger, signal: request.controller.signal, dismissible: false },
        );
    }

    function createUser(event: FormEvent<HTMLFormElement>, systemAdmin: boolean) {
        const input = values(event);
        const submitter = (event.nativeEvent as SubmitEvent).submitter;
        void action.submit(
            async (complete) => {
                await accountApi.createUser({
                    email: input.email,
                    displayName: input.displayName,
                    password: input.password,
                    systemAdmin,
                });
                complete("User created.", () => setCreateOpen(false));
                await load();
            },
            { waitingFrom: submitter, dismissible: false },
        );
    }

    /**
     * Submit search and menu conditions together, resetting the page while retaining its size.
     */
    function submitFilters(next: UserListQuery) {
        if (action.busy) return;
        if (JSON.stringify(next) !== key) setFilters(next);
        else if (pagination.number !== 1) void load();
    }

    function submitSearch(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        submitFilters({ ...filters, q: query.trim() || undefined });
    }

    const pageSize = filters.size ?? defaultTablePageSize;

    return (
        <Panel title={tx("Users")} hideTitle>
            <FormDialog
                open={createOpen}
                onOpenChange={setCreateOpen}
                title={tx("Create user")}
                description={tx("Enter the account details and choose a platform role.")}
                busy={action.busy}
                onAfterClose={() => createTrigger.current?.focus({ preventScroll: true })}
            >
                <CreateUserForm busy={action.busy} onSubmit={createUser} onCancel={() => setCreateOpen(false)} />
            </FormDialog>
            {link && (
                <FormDialog
                    open
                    size="large"
                    title={tx("One-time reset link")}
                    description={tx("Reset link expiry", { time: displayTime(link.expiresAt) })}
                    onOpenChange={(open) => {
                        if (!open) setLink(undefined);
                    }}
                    onAfterClose={() => {
                        const trigger = resetTrigger.current;
                        resetTrigger.current = null;
                        const target = trigger?.isConnected && !trigger.disabled ? trigger : createTrigger.current;
                        target?.focus({ preventScroll: true });
                    }}
                >
                    <OneTimeTokenField
                        token={link.url}
                        label={tx("Reset link")}
                        hideLabel
                        copyLabel={tx("Copy link")}
                        copiedLabel={tx("Reset link copied")}
                        copyError={tx("Reset link copy failed")}
                        copiedDurationMs={2000}
                        copyValue={(url) => copyForAudit(recordAudit, "copyPasswordResetLink", url)}
                    />
                </FormDialog>
            )}
            <form aria-label={tx("User list filters")} className="vq-admin-user-list" onSubmit={submitSearch}>
                <button type="submit" hidden />
                <DataTable
                    actions={
                        <Button
                            ref={createTrigger}
                            className="vq-admin-user-create-trigger"
                            size="regular"
                            aria-disabled={locked}
                            onClick={() => {
                                if (locked) return;
                                setCreateOpen(true);
                            }}
                        >
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                <path
                                    d="M8 3v10M3 8h10"
                                    stroke="currentColor"
                                    strokeWidth="1.5"
                                    strokeLinecap="round"
                                />
                            </svg>
                            {tx("Create user")}
                        </Button>
                    }
                    label={tx("All users")}
                    searchLabel={tx("Search email or display name")}
                    searchMaxLength={254}
                    pageSizeLabel={tx("Users per page")}
                    pageSizes={userPageSizes}
                    paginationLabel={tx("User table pagination")}
                    busy={locked || !!failure}
                    view={{
                        sort,
                        exportSource: {
                            key,
                            requireManifest: true,
                            read: (page, size, signal) =>
                                accountApi.users(
                                    { ...filters, page, size, sort: sort.value, export: true },
                                    AbortSignal.any([signal, owner.current.controller.signal]),
                                ),
                        },
                        rows: users ?? [],
                        search: query,
                        setSearch: setQuery,
                        pageSize,
                        setPageSize: (limit) => {
                            if (!locked && limit !== pageSize) setFilters({ ...filters, size: limit });
                        },
                        page: pagination.number,
                        pageCount: pagination.pageCount,
                        filteredCount: users ? pagination.total : undefined,
                        setPage: (page) => {
                            if (page !== pagination.number) void load(page);
                        },
                    }}
                    exportColumns={[
                        { label: tx("Display name"), value: (user) => user.displayName },
                        { label: tx("Email"), value: (user) => user.email },
                        { label: tx("Access"), value: userAccess },
                    ]}
                    beforeDownload={
                        <TableFilters
                            filters={[
                                {
                                    label: tx("Account status"),
                                    value: String(filters.disabled ?? ""),
                                    choices: [
                                        ["", tx("All statuses")],
                                        ["false", tx("Enabled")],
                                        ["true", tx("Disabled")],
                                    ],
                                    onChange: (value) =>
                                        submitFilters({
                                            ...filters,
                                            q: query.trim() || undefined,
                                            disabled: value === "" ? undefined : value === "true",
                                        }),
                                },
                                {
                                    label: tx("Permission"),
                                    multiple: true,
                                    value: filters.permissions?.split(",") ?? [],
                                    choices: [
                                        ["administrator", tx("System administrators")],
                                        ["standard", tx("Users without system administration")],
                                    ],
                                    onChange: (value) =>
                                        submitFilters({
                                            ...filters,
                                            q: query.trim() || undefined,
                                            permissions: value.join(",") || undefined,
                                        }),
                                },
                                {
                                    label: tx("Role"),
                                    multiple: true,
                                    value: filters.accountRole?.split(",") ?? [],
                                    choices: [
                                        ["administrator", tx("System administrator")],
                                        ["standard", tx("Standard user")],
                                    ],
                                    onChange: (value) =>
                                        submitFilters({
                                            ...filters,
                                            q: query.trim() || undefined,
                                            accountRole: value.join(",") || undefined,
                                        }),
                                },
                            ]}
                            onReset={() => {
                                if (action.busy) return;
                                setQuery("");
                                submitFilters({ size: pageSize });
                            }}
                        />
                    }
                >
                    <PageLoading pending={!users && !failure} initialOnly />
                    <TableViewport>
                        <Table appearance="standard" className="vq-admin-user-table vq-directory-table">
                            <caption className="vq-visually-hidden">{tx("All users")}</caption>
                            <thead>
                                <tr>
                                    <th scope="col">{tx("User")}</th>
                                    <th scope="col">{tx("Email")}</th>
                                    <th scope="col" className="vq-table-compact">
                                        {tx("Role")}
                                    </th>
                                    <th scope="col" className="vq-table-center vq-table-compact">
                                        {tx("Enabled status")}
                                    </th>
                                    <th scope="col" className="vq-table-center vq-table-compact">
                                        {tx("Administrator permission")}
                                    </th>
                                    <TableActionHeader scope="col" />
                                </tr>
                            </thead>
                            <TableBody
                                columns={6}
                                loading={(!users || listing) && !users?.length && !failure}
                                loadingLabel={tx("Loading users…")}
                            >
                                {failure && (
                                    <tr>
                                        <TableStateCell colSpan={6}>
                                            <div className="vq-query-error">
                                                <Notice
                                                    error={`${tx("Users could not be loaded.")} ${tx(failure.message)}`}
                                                />
                                                <Button
                                                    tone="secondary"
                                                    onClick={(event) =>
                                                        retryTable(event.currentTarget, () => load(failure.number))
                                                    }
                                                    disabled={listing}
                                                >
                                                    {tx("Retry users")}
                                                </Button>
                                            </div>
                                        </TableStateCell>
                                    </tr>
                                )}
                                {users?.length === 0 && !failure && (
                                    <tr>
                                        <TableStateCell colSpan={6}>
                                            {tx(hasFilters ? "No matching users." : "No users found.")}
                                        </TableStateCell>
                                    </tr>
                                )}
                                {users?.map((target) => (
                                    <tr key={target.id}>
                                        <td>
                                            <Tooltip
                                                focusable
                                                content={`${target.displayName} · ${target.id}`}
                                                disableHoverableContent
                                            >
                                                <span className="vq-admin-user-identity">
                                                    <Avatar name={target.displayName} showTitle={false} />
                                                    <span className="vq-admin-user-name">{target.displayName}</span>
                                                </span>
                                            </Tooltip>
                                        </td>
                                        <td>
                                            <Tooltip focusable content={target.email} disableHoverableContent>
                                                <span className="vq-admin-user-email">{target.email}</span>
                                            </Tooltip>
                                        </td>
                                        <td>{tx(target.systemAdmin ? "System administrator" : "Standard user")}</td>
                                        <td>
                                            <UserAccessSwitch
                                                label={tx("Enabled for {{name}}", { name: target.displayName })}
                                                checked={!target.disabled}
                                                disabled={locked || target.id === userId}
                                                title={target.disabled ? "Enable user" : "Disable user"}
                                                description={tx(
                                                    target.disabled
                                                        ? "{{name}} will be able to sign in."
                                                        : "{{name}} will be signed out and " +
                                                              "will no longer be able to sign in.",
                                                    { name: target.displayName },
                                                )}
                                                onConfirm={(trigger) =>
                                                    update(
                                                        target,
                                                        { disabled: !target.disabled },
                                                        target.disabled ? "User enabled." : "User disabled.",
                                                        trigger,
                                                    )
                                                }
                                            />
                                        </td>
                                        <td>
                                            <UserAccessSwitch
                                                label={tx("Administrator permission for {{name}}", {
                                                    name: target.displayName,
                                                })}
                                                checked={target.systemAdmin}
                                                disabled={locked || target.id === userId}
                                                title={
                                                    target.systemAdmin
                                                        ? "Remove administrator permission"
                                                        : "Grant administrator permission"
                                                }
                                                description={tx(
                                                    target.systemAdmin
                                                        ? "{{name}} will lose access to system administration."
                                                        : "{{name}} will gain access to system administration.",
                                                    { name: target.displayName },
                                                )}
                                                onConfirm={(trigger) =>
                                                    update(
                                                        target,
                                                        { systemAdmin: !target.systemAdmin },
                                                        target.systemAdmin
                                                            ? "System administrator permission removed."
                                                            : "System administrator permission granted.",
                                                        trigger,
                                                    )
                                                }
                                            />
                                        </td>
                                        <TableActionCell>
                                            <RowActions className="vq-admin-user-actions">
                                                <IconButton
                                                    className="vq-admin-user-row-action"
                                                    aria-label={tx("Reset link")}
                                                    tooltip={tx("Reset link")}
                                                    disabled={locked || target.id === userId || target.disabled}
                                                    onClick={(event) => issueResetLink(target.id, event.currentTarget)}
                                                >
                                                    <UserActionIcon icon="reset-password" />
                                                </IconButton>
                                                <ConfirmDialog
                                                    title="Revoke sessions"
                                                    trigger={
                                                        <IconButton
                                                            className="vq-admin-user-row-action"
                                                            aria-label={tx("Revoke sessions")}
                                                            tooltip={tx("Revoke sessions")}
                                                            tone="danger"
                                                        >
                                                            <UserActionIcon icon="logout" />
                                                        </IconButton>
                                                    }
                                                    confirmLabel={tx("Revoke sessions")}
                                                    confirmClassName="vq-danger"
                                                    confirmAfterClose
                                                    disabled={locked || target.id === userId}
                                                    onConfirm={(trigger) => {
                                                        if (!trigger || locked || target.id === userId) return;
                                                        void action.submit(
                                                            async (complete) => {
                                                                await accountApi.revokeUser(target.id);
                                                                complete("Sessions revoked.");
                                                            },
                                                            {
                                                                waitingFrom: trigger,
                                                                signal: owner.current.controller.signal,
                                                            },
                                                        );
                                                    }}
                                                >
                                                    {tx("Revoke user sessions hint", { name: target.displayName })}
                                                </ConfirmDialog>
                                            </RowActions>
                                        </TableActionCell>
                                    </tr>
                                ))}
                            </TableBody>
                        </Table>
                    </TableViewport>
                </DataTable>
            </form>
        </Panel>
    );
}

/**
 * Opens the shared confirmation before the directory submits the intended access change.
 */
function UserAccessSwitch({
    label,
    checked,
    disabled,
    title,
    description,
    onConfirm,
}: {
    label: string;
    checked: boolean;
    disabled: boolean;
    title: string;
    description: string;
    onConfirm: (trigger: HTMLButtonElement) => void;
}) {
    return (
        <ConfirmDialog
            title={title}
            trigger={<ToggleSwitch label={label} checked={checked} />}
            disabled={disabled}
            confirmClassName={checked ? "vq-danger" : undefined}
            confirmAfterClose
            onConfirm={(trigger) => {
                if (trigger) onConfirm(trigger);
            }}
        >
            {description}
        </ConfirmDialog>
    );
}

function UserActionIcon({ icon }: { icon: string }) {
    return (
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
            <use href={`${adminIcons}#${icon}`} />
        </svg>
    );
}

/**
 * Dialog fields are held by the browser during a single edit; input is preserved when the server rejects it and
 * destroyed after a successful close. The password is explicitly labeled as the new account password.
 */
function CreateUserForm({
    busy,
    onSubmit,
    onCancel,
}: {
    busy: boolean;
    onSubmit: (event: FormEvent<HTMLFormElement>, systemAdmin: boolean) => void;
    onCancel: () => void;
}) {
    const [role, setRole] = useState("standard");
    return (
        <form className="vq-admin-user-create" onSubmit={(event) => onSubmit(event, role === "administrator")}>
            <Field htmlFor="new-user-email" label={tx("Email")} hint={tx("Email used to sign in")} required>
                <Input id="new-user-email" name="email" type="email" autoComplete="off" maxLength={254} required />
            </Field>
            <Field htmlFor="new-user-name" label={tx("Display name")} hint={tx("Name shown to other members")} required>
                <Input
                    id="new-user-name"
                    name="displayName"
                    autoComplete="off"
                    maxLength={160}
                    pattern={nonBlankTextPattern(160)}
                    required
                />
            </Field>
            <Field
                htmlFor="new-user-password"
                label={tx("Initial password (at least 12 characters)")}
                hint={tx("Initial password guidance")}
                required
            >
                <Input
                    id="new-user-password"
                    name="password"
                    type="password"
                    autoComplete="new-password"
                    minLength={12}
                    maxLength={1024}
                    required
                />
            </Field>
            <Field htmlFor="new-user-role" label={tx("Platform role")} hint={tx("Platform role guidance")} required>
                <Select
                    id="new-user-role"
                    value={role}
                    onValueChange={setRole}
                    disabled={busy}
                    required
                    escapeClosesSelectOnly
                >
                    <SelectItem value="standard">{tx("Standard user")}</SelectItem>
                    <SelectItem value="administrator">{tx("System administrator")}</SelectItem>
                </Select>
            </Field>
            <div className="vq-admin-user-actions">
                <Button size="regular" tone="secondary" disabled={busy} onClick={onCancel}>
                    {tx("Cancel")}
                </Button>
                <Button type="submit" size="regular" disabled={busy}>
                    {tx("Create user")}
                </Button>
            </div>
        </form>
    );
}
