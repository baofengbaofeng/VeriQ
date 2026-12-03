/**
 * The user management page is owned by the current system administrator identity; the list keeps the submitted
 * filters and current page number, and operation results appear only after server confirmation.
 * One-time reset links remain in this page's component state and are discarded after sign-out, loss of
 * administrator permission, or closing the page.
 */

import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Navigate } from "react-router-dom";
import { accountApi, type ResetLink, type User, type UserListQuery } from "./adapters";
import { ApiError } from "../../transport/api";
import { Auth } from "./auth-context";
import { copyForAudit, useUiAudit } from "../audit/audit-context";
import { Button, Field, Input } from "../../components";
import { ChoiceFilter } from "../workspaces/ChoiceFilter";
import { tx, useAppLocale } from "../../i18n/locale";
import { DataTable } from "../../components/table-view";
import { Notice, Panel, useAction, values } from "../../components/ui";
import "./account-management.css";
import { FormDialog } from "../../components/FormDialog";

const firstUserPage = { number: 1, total: 0, pageCount: 1 };
const userPageSizes = [1, 5, 10, 20, 25, 50, 100];
type ListFailure = { message: string; number: number };

/**
 * Export and account-access badges use the same localized state, avoiding writes of internal identifiers or
 * session operation credentials into user directory files.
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
    const { user, refresh } = useContext(Auth);
    if (!user) return <Navigate to="/login" />;
    if (!user.systemAdmin)
        return (
            <Panel title={tx("Access restricted")}>
                <p role="alert">{tx("System administrator permission is required.")}</p>
            </Panel>
        );
    return <UserDirectory key={user.id} userId={user.id} refresh={refresh} />;
}

/**
 * Mounts the directory only under an identity with administrative permission. Input drafts, submitted filters,
 * query state, and business receipts each keep their own state.
 */
function UserDirectory({ userId, refresh }: { userId: string; refresh: () => Promise<void> }) {
    const action = useAction();
    const recordAudit = useUiAudit();
    const { language } = useAppLocale();
    const [users, setUsers] = useState<User[] | null>(null);
    const [listing, setListing] = useState(true);
    const [failure, setFailure] = useState<ListFailure>();
    const [link, setLink] = useState<ResetLink>();
    const [createOpen, setCreateOpen] = useState(false);
    const [filters, setFilters] = useState<UserListQuery>({ size: 25 });
    const [query, setQuery] = useState("");
    const [disabled, setDisabled] = useState("");
    const [systemAdmin, setSystemAdmin] = useState("");
    const hasFilters = !!filters.q?.trim() || filters.disabled !== undefined || filters.systemAdmin !== undefined;
    const [pagination, setPagination] = useState(firstUserPage);
    const createTrigger = useRef<HTMLButtonElement>(null);
    const resetTrigger = useRef<HTMLButtonElement | null>(null);
    const key = JSON.stringify(filters);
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
                const page = await accountApi.users({ ...filters, page: number }, signal);
                if (!current()) return;
                setUsers(page.items);
                setPagination({ number, total: page.total, pageCount: Math.max(1, page.totalPages) });
            } catch (error) {
                if (current())
                    setFailure({
                        message: error instanceof ApiError ? error.message : "Unable to reach VeriQ. Please try again.",
                        number,
                    });
            } finally {
                if (current()) setListing(false);
            }
        },
        [filters, key],
    );
    useEffect(() => {
        void load();
    }, [load]);

    /**
     * Modifying yourself affects the current identity, so it re-reads through the existing authentication entry.
     * Staying able to sign out until that re-read, and operations that lost their scope must not emit late
     * receipts.
     */
    function update(
        target: User,
        changes: { disabled?: boolean; systemAdmin?: boolean },
        message: string,
        trigger: HTMLButtonElement,
    ) {
        const request = owner.current;
        void action.submit(
            async (complete) => {
                await accountApi.updateUser(target.id, changes);
                if (target.id === userId) {
                    try {
                        await refresh();
                    } finally {
                        complete(message);
                    }
                } else if (!request.controller.signal.aborted) {
                    complete(message);
                    await load();
                }
            },
            target.id === userId ? undefined : { waitingFrom: trigger, signal: request.controller.signal },
        );
    }

    /**
     * A link returned by the network is delivered to the inline copy area only while the current directory is
     * alive; the operation result carries only the issued summary and must not be written back into an old filter
     * scope.
     */
    function issueResetLink(targetId: string, trigger: HTMLButtonElement) {
        const request = owner.current;
        void action.submit(
            async (complete) => {
                const issued = await accountApi.resetLink(targetId);
                if (!request.controller.signal.aborted && complete("Reset link generated.")) {
                    resetTrigger.current = trigger;
                    setLink(issued);
                }
            },
            { waitingFrom: trigger, signal: request.controller.signal },
        );
    }

    function createUser(event: FormEvent<HTMLFormElement>) {
        const input = values(event);
        const submitter = (event.nativeEvent as SubmitEvent).submitter;
        void action.submit(
            async (complete) => {
                await accountApi.createUser({
                    email: input.email,
                    displayName: input.displayName,
                    password: input.password,
                    systemAdmin: input.systemAdmin === "on",
                });
                complete("User created.", () => setCreateOpen(false));
                await load();
            },
            { waitingFrom: submitter, dismissible: false },
        );
    }

    /**
     * Submits only the new conditions from the search and filter drafts; changing the page size keeps the
     * submitted conditions, and the existing query-ownership mechanism re-reads the first page.
     */
    function applyFilters(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!locked)
            setFilters({
                q: query,
                disabled: disabled === "" ? undefined : disabled === "true",
                systemAdmin: systemAdmin === "" ? undefined : systemAdmin === "true",
                size: filters.size,
            });
    }

    const pageSize = filters.size ?? 25;

    return (
        <Panel
            title={tx("Users")}
            action={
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
                    {tx("Create user")}
                </Button>
            }
        >
            <FormDialog
                open={createOpen}
                onOpenChange={setCreateOpen}
                title={tx("Create user")}
                description={tx("Create accounts, manage access and issue one-time password reset links.")}
                busy={action.busy}
                onAfterClose={() => createTrigger.current?.focus({ preventScroll: true })}
            >
                <CreateUserForm busy={action.busy} onSubmit={createUser} onCancel={() => setCreateOpen(false)} />
            </FormDialog>
            <Notice error={action.error} />
            {link && (
                <aside className="vq-admin-reset-link" aria-labelledby="vq-admin-reset-title">
                    <h2 id="vq-admin-reset-title">{tx("One-time reset link")}</h2>
                    <p>
                        {tx("Expires ")}
                        {new Date(link.expiresAt).toLocaleString(language === "zh" ? "zh-CN" : "en", {
                            timeZone: "Asia/Shanghai",
                        })}
                        {tx(". Share privately with this user.")}
                    </p>
                    <div className="vq-admin-user-actions">
                        <Input aria-label={tx("Reset link")} readOnly value={link.url} />
                        <Button
                            size="compact"
                            tone="secondary"
                            disabled={locked}
                            onClick={() =>
                                void action.submit(async (complete) => {
                                    await copyForAudit(recordAudit, "copyPasswordResetLink", link.url);
                                    complete("Link copied.");
                                })
                            }
                        >
                            {tx("Copy link")}
                        </Button>
                        <Button
                            size="compact"
                            tone="ghost"
                            onClick={() => {
                                setLink(undefined);
                                const trigger = resetTrigger.current;
                                if (trigger?.isConnected && !trigger.disabled) trigger.focus();
                                else createTrigger.current?.focus();
                                resetTrigger.current = null;
                            }}
                        >
                            {tx("Dismiss")}
                        </Button>
                    </div>
                </aside>
            )}
            <form aria-label={tx("User list filters")} className="vq-admin-user-list" onSubmit={applyFilters}>
                <DataTable
                    label={tx("All users")}
                    searchLabel={tx("Search email or display name")}
                    searchMaxLength={254}
                    pageSizeLabel={tx("Users per page")}
                    pageSizes={userPageSizes}
                    paginationLabel={tx("User table pagination")}
                    busy={locked || !!failure}
                    view={{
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
                    filters={
                        <div className="vq-admin-user-filters">
                            <ChoiceFilter
                                label={tx("Account status")}
                                value={disabled}
                                onChange={setDisabled}
                                choices={[
                                    ["", tx("All statuses")],
                                    ["false", tx("Enabled")],
                                    ["true", tx("Disabled")],
                                ]}
                            />
                            <ChoiceFilter
                                label={tx("Permission")}
                                value={systemAdmin}
                                onChange={setSystemAdmin}
                                choices={[
                                    ["", tx("All users")],
                                    ["true", tx("System administrators")],
                                    ["false", tx("Users without system administration")],
                                ]}
                            />
                            <Button type="submit" size="compact" tone="secondary" disabled={locked}>
                                {tx("Apply filters")}
                            </Button>
                        </div>
                    }
                >
                    {failure && (
                        <div className="vq-admin-user-query-error">
                            <Notice error={`${tx("Users could not be loaded.")} ${tx(failure.message)}`} />
                            <Button
                                size="compact"
                                tone="secondary"
                                onClick={() => void load(failure.number)}
                                disabled={listing}
                            >
                                {tx("Retry users")}
                            </Button>
                        </div>
                    )}
                    {users === null && !failure && <p role="status">{tx("Loading users…")}</p>}
                    {users && (
                        <div className="table-scroll">
                            <table className="vq-user-table vq-admin-user-table">
                                <caption className="vq-visually-hidden">{tx("All users")}</caption>
                                <thead>
                                    <tr>
                                        <th scope="col">{tx("User")}</th>
                                        <th scope="col">{tx("Access")}</th>
                                        <th scope="col">{tx("Actions")}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {users.length === 0 && (
                                        <tr>
                                            <td className="vq-table-empty" colSpan={3}>
                                                {tx(hasFilters ? "No matching users." : "No users found.")}
                                            </td>
                                        </tr>
                                    )}
                                    {users.map((target) => (
                                        <tr key={target.id}>
                                            <td>
                                                {target.displayName} <small>{target.email}</small>
                                            </td>
                                            <td>
                                                <span
                                                    className="vq-state vq-workspace-state"
                                                    data-tone={target.disabled ? "neutral" : "success"}
                                                >
                                                    {userAccess(target)}
                                                </span>
                                            </td>
                                            <td>
                                                <div className="vq-admin-user-actions">
                                                    <Button
                                                        size="compact"
                                                        tone={target.disabled ? "secondary" : "danger"}
                                                        disabled={locked}
                                                        onClick={(event) =>
                                                            update(
                                                                target,
                                                                { disabled: !target.disabled },
                                                                target.disabled ? "User enabled." : "User disabled.",
                                                                event.currentTarget,
                                                            )
                                                        }
                                                    >
                                                        {target.disabled ? tx("Enable") : tx("Disable")}
                                                    </Button>
                                                    <Button
                                                        size="compact"
                                                        tone="secondary"
                                                        disabled={locked || target.disabled}
                                                        onClick={(event) =>
                                                            issueResetLink(target.id, event.currentTarget)
                                                        }
                                                    >
                                                        {tx("Reset link")}
                                                    </Button>
                                                    <Button
                                                        size="compact"
                                                        tone="danger"
                                                        disabled={locked}
                                                        onClick={(event) =>
                                                            void action.submit(
                                                                async (complete) => {
                                                                    await accountApi.revokeUser(target.id);
                                                                    complete("Sessions revoked.");
                                                                    if (target.id === userId) await refresh();
                                                                },
                                                                target.id === userId
                                                                    ? undefined
                                                                    : { waitingFrom: event.currentTarget },
                                                            )
                                                        }
                                                    >
                                                        {tx("Revoke sessions")}
                                                    </Button>
                                                    <Button
                                                        size="compact"
                                                        tone={target.systemAdmin ? "danger" : "secondary"}
                                                        disabled={locked}
                                                        onClick={(event) =>
                                                            update(
                                                                target,
                                                                { systemAdmin: !target.systemAdmin },
                                                                target.systemAdmin
                                                                    ? "System administrator permission removed."
                                                                    : "System administrator permission granted.",
                                                                event.currentTarget,
                                                            )
                                                        }
                                                    >
                                                        {target.systemAdmin ? tx("Remove admin") : tx("Make admin")}
                                                    </Button>
                                                </div>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </DataTable>
            </form>
        </Panel>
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
    onSubmit: (event: FormEvent<HTMLFormElement>) => void;
    onCancel: () => void;
}) {
    return (
        <form className="vq-admin-user-create" onSubmit={onSubmit}>
            <Field htmlFor="new-user-email" label={tx("Email")} hint={tx("Email used to sign in")} required>
                <Input id="new-user-email" name="email" type="email" autoComplete="off" maxLength={254} required />
            </Field>
            <Field htmlFor="new-user-name" label={tx("Display name")} hint={tx("Name shown to other members")} required>
                <Input id="new-user-name" name="displayName" autoComplete="off" maxLength={160} required />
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
            <div className="vq-admin-user-check">
                <label className="check">
                    <input type="checkbox" name="systemAdmin" aria-describedby="new-user-admin-help" />
                    {tx("System administrator")}
                </label>
                <p id="new-user-admin-help" className="vq-field-hint">
                    {tx("System administrator guidance")}
                </p>
            </div>
            <div className="vq-admin-user-actions">
                <Button size="regular" tone="secondary" disabled={busy} onClick={onCancel}>
                    {tx("Cancel")}
                </Button>
                <Button type="submit" size="regular" disabled={busy}>
                    {busy ? tx("Working…") : tx("Create user")}
                </Button>
            </div>
        </form>
    );
}
