import { useCollectionPage } from "../../components/collection-page";
/**
 * Workspace management page: create/rename/archive spaces, and manage member roles, invitations, and invitation
 * acceptance. After archiving, the member and invitation lists remain readable in read-only mode.
 * The list goes through workspaceApi.workspaces; members and invitations are nested under the selected workspaceId.
 */

import { tx, useAppLocale } from "../../i18n/locale";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { DataTable } from "../../components/table-view";
import { useCallback, useContext, useEffect, useLayoutEffect, useId, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { accountApi } from "../accounts/adapters";
import { workspaceApi, type Workspace } from "./adapters";
import { ApiError } from "../../transport/api";
import icons from "../../styles/admin-icons.svg?no-inline";
import { Button, Field as FormField, Input, Select, SelectItem } from "../../components";
import * as Dialog from "@radix-ui/react-dialog";
import { FormDialog } from "../../components/FormDialog";
import { Auth } from "../accounts/auth-context";
import { copyForAudit, useUiAudit } from "../audit/audit-context";
import { Field, Notice, Panel, useAction, values } from "../../components/ui";
import { useOperationFeedback } from "../../components/operation-feedback";
import { useWorkspaceDirectory, WorkspaceStatus } from "./WorkspaceDirectory";
import { useWorkspace } from "./WorkspaceContext";
import { SettingsPanel } from "../../components/SettingsTabs";
import { WorkspaceIdentityManager } from "./identities/IdentityManager";
import { SettingsTabs, visibleSettingsTabs, type SettingsTab } from "./SettingsTabs";
import { RolePolicy } from "./RolePolicy";
import { canExportWorkspaceTable, hasWorkspacePermission } from "./workspace-access";
import { MemberActions, MemberRoster } from "./MemberActions";
import { WorkspaceTableFilters } from "./WorkspaceTableFilters";
import "./workspace-management.css";
const invitationRevokeClass = "vq-icon-button vq-workspace-revoke-trigger";

const message = (error: Error | null) =>
    error instanceof ApiError ? error.message : error ? "Unable to load Workspace data. Please retry." : "";

/**
 * Workspace information and the member and invitation tables share Shanghai-time-zone timestamp display; table
 * downloads reuse the same conversion so original records can be cross-checked.
 */
const workspaceTimestamp = (value: string, locale?: string) =>
    new Date(value).toLocaleString(locale, { timeZone: "Asia/Shanghai" });

/**
 * When a background query fails temporarily, already-read results can still be viewed; when the service explicitly
 * denies current access, stale data must not remain displayed.
 */
function deniesWorkspaceAccess(error: Error | null) {
    return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

/**
 * Each query reports loading and failure in its owning table or detail area; a button retries only that request,
 * and published write receipts are managed independently by the shared result dialog.
 */
function WorkspaceQueryFeedback({
    loading,
    error,
    loadingLabel,
    retryLabel,
    retry,
}: {
    loading: boolean;
    error: Error | null;
    loadingLabel: string;
    retryLabel: string;
    retry: () => void;
}) {
    if (error)
        return (
            <div className="vq-workspace-query-error">
                <Notice error={message(error)} />
                <Button size="compact" tone="secondary" onClick={retry}>
                    {tx(retryLabel)}
                </Button>
            </div>
        );
    if (loading)
        return (
            <p role="status" className="vq-table-loading">
                {tx(loadingLabel)}
            </p>
        );
    return null;
}

/**
 * Manages the basic information, members, and invitations of the workspace selected in the top bar; each settings
 * tab reuses the current identity, space authorization, and its own query state.
 */
type PageProps = {
    pinned?: SettingsTab;
    renderAiProviders: (workspace: Workspace) => React.ReactNode;
};

export function WorkspacePage({ pinned, renderAiProviders }: PageProps) {
    useAppLocale();
    const { user } = useContext(Auth),
        { workspace } = useWorkspaceDirectory();
    if (!user) return <Navigate to="/login" />;
    if (pinned) {
        return workspace ? (
            <WorkspaceDetail
                key={user.id + workspace.id}
                id={workspace.id}
                identity={user.id}
                pinned={pinned}
                renderAiProviders={renderAiProviders}
            />
        ) : (
            <WorkspaceStatus />
        );
    }
    return (
        <Panel title={workspace ? `${tx("Workspaces")}: ${workspace.name}` : tx("Workspaces")}>
            <p>{tx("One project is one Workspace. Membership controls access to its resources.")}</p>
            <WorkspaceStatus />
            {workspace && (
                <WorkspaceDetail
                    key={user.id + workspace.id}
                    id={workspace.id}
                    identity={user.id}
                    renderAiProviders={renderAiProviders}
                />
            )}
        </Panel>
    );
}

function WorkspaceDetail({ id, identity, pinned, renderAiProviders }: PageProps & { id: string; identity: string }) {
    useAppLocale();
    const client = useQueryClient(),
        { signal } = useWorkspace();
    const location = useLocation();
    const navigate = useNavigate();
    const prefix = useId();
    const params = new URLSearchParams(location.search);
    const requestedTab = useRef<{ fromLocationKey: string; tab: SettingsTab; search: string }>();
    useLayoutEffect(() => {
        if (requestedTab.current?.fromLocationKey !== location.key) requestedTab.current = undefined;
    }, [location.key]);
    function activate(next: SettingsTab) {
        // A next click may arrive before the route-switch commit; reuse the most recent selection and parameters,
        // while browser history or workspace switching uses the actual address.
        const previous = requestedTab.current?.tab ?? tab;
        if (next === previous) return;
        const query = new URLSearchParams(requestedTab.current?.search ?? location.search);
        if (!query.has("fromAgentForm") && previous === "auth-credentials") query.delete("workspaceId");
        if (next === "basic") query.delete("tab");
        else query.set("tab", next);
        const search = query.toString();
        requestedTab.current = { fromLocationKey: location.key, tab: next, search };
        void navigate({ pathname: location.pathname, search, hash: location.hash });
    }
    const key = ["workspace", identity, id];
    const detail = useQuery({
        queryKey: [...key, "detail"],
        queryFn: ({ signal }) => workspaceApi.workspace(id, signal),
    });
    const canConfigurePermissions =
        !!detail.data?.permissions && hasWorkspacePermission(detail.data, "manage_role_policy");
    const tabs = visibleSettingsTabs(canConfigurePermissions);
    const tab = pinned ?? tabs.find((entry) => entry.id === params.get("tab"))?.id ?? "basic";
    const [invitation, setInvitation] = useState("");
    const accessGeneration = useRef(0);
    const clearInvitation = useCallback(() => {
        accessGeneration.current++;
        setInvitation("");
    }, []);
    const accessFailure = deniesWorkspaceAccess(detail.error);
    const denied =
        accessFailure ||
        (detail.isSuccess && (!hasWorkspacePermission(detail.data, "manage_members") || detail.data.archived));
    // Keep an issued one-time link while details fail temporarily, clear it immediately once revocation of
    // management permission is confirmed, and stop an earlier async submission from putting the link back.
    useLayoutEffect(() => {
        if (denied) clearInvitation();
    }, [denied, clearInvitation]);
    const generation = accessGeneration.current;
    function issued(link: string) {
        if (!signal?.aborted && generation === accessGeneration.current) setInvitation(link);
    }
    const refresh = async () => {
        if (signal?.aborted) return;
        await client.invalidateQueries({ queryKey: key });
        if (signal?.aborted) return;
        await client.invalidateQueries({ queryKey: ["workspaces", identity] });
        await client.invalidateQueries({ queryKey: ["directory-entry", identity, id] });
        await client.invalidateQueries({ queryKey: ["workspace-invites", id] });
        await Promise.all([
            client.invalidateQueries({ queryKey: ["workspace-members", id] }),
            client.invalidateQueries({ queryKey: ["workspace-users", id] }),
        ]);
    };
    const status = (
        <WorkspaceQueryFeedback
            loading={detail.isPending}
            error={detail.error}
            loadingLabel="Loading Workspace…"
            retryLabel="Retry Workspace"
            retry={() => void detail.refetch()}
        />
    );
    const ws = detail.data;
    if (!ws || accessFailure) return status;
    const panels: Record<SettingsTab, React.ReactNode> = {
        basic: <WorkspaceBasics ws={ws} refresh={refresh} archiveOnly={!!pinned} />,
        members: (
            <WorkspaceMembers
                key={`${ws.role}-${ws.archived}`}
                ws={ws}
                active={tab === "members"}
                refresh={refresh}
                link={invitation}
                onIssued={issued}
                onClearIssued={clearInvitation}
                membersOnly={!!pinned}
            />
        ),
        "auth-credentials": tab === "auth-credentials" && <WorkspaceAuthentication workspace={ws} />,
        "ai-providers": tab === "ai-providers" && renderAiProviders(ws),
        "role-policy": tab === "role-policy" && canConfigurePermissions && (
            <RolePolicy workspaceId={id} identity={identity} signal={signal} archived={ws.archived} onSaved={refresh} />
        ),
    };
    return (
        <article className="vq-workspace-settings">
            {status}
            {pinned ? (
                panels[pinned]
            ) : (
                <>
                    <SettingsTabs
                        selected={tab}
                        prefix={prefix}
                        activate={activate}
                        canConfigurePermissions={canConfigurePermissions}
                    />
                    {tabs.map(({ id: tabId }) => (
                        <SettingsPanel key={tabId} tab={tabId} prefix={prefix} selected={tab}>
                            {panels[tabId]}
                        </SettingsPanel>
                    ))}
                </>
            )}
        </article>
    );
}

/**
 * Owners and administrators of the current space can read version summaries; archiving rebuilds the identity
 * panel in read-only mode and releases old forms and write requests.
 * Changing the active tab unmounts the panel; space changes are isolated by both the detail container key and the
 * space cancellation signal.
 */
function WorkspaceAuthentication({ workspace }: { workspace: Workspace }) {
    const { signal } = useWorkspace();
    return <WorkspaceIdentityManager workspace={workspace} signal={signal} />;
}

type SettingsProps = { ws: Workspace; refresh: () => Promise<void> };

/**
 * The overview centralizes the selected workspace's ID and status, offers archiving only to owners, and still
 * relies on server re-reads for name updates and permission status.
 */
function WorkspaceBasics({ ws, refresh, archiveOnly = false }: SettingsProps & { archiveOnly?: boolean }) {
    const recordAudit = useUiAudit();
    const { signal } = useWorkspace(),
        a = useAction();
    const { language } = useAppLocale();
    const { id } = ws;
    const canManage = hasWorkspacePermission(ws, "manage_workspace") && !ws.archived;
    const canArchive = hasWorkspacePermission(ws, "ownership") && !ws.archived;
    const titleId = useId();
    const renameTrigger = useRef<HTMLButtonElement>(null);
    const [renameOpen, setRenameOpen] = useState(false);
    const [archiveOpen, setArchiveOpen] = useState(false);
    const [copyState, setCopyState] = useState<"done" | "failed">();

    /**
     * Show copy success only after the operating system confirms the write; once the current space is lost, late
     * results do not update another space's accessibility prompt.
     */
    async function copyWorkspaceId() {
        if (signal?.aborted) return;
        setCopyState(undefined);
        try {
            await copyForAudit(recordAudit, "copyWorkspaceId", id, id);
            if (!signal?.aborted) setCopyState("done");
        } catch {
            if (!signal?.aborted) setCopyState("failed");
        }
    }

    return (
        <>
            <Dialog.Root
                open={renameOpen}
                onOpenChange={(open) => {
                    if (!a.busy) setRenameOpen(open);
                }}
            >
                <section className="vq-workspace-overview" aria-labelledby={titleId}>
                    <header className="vq-workspace-overview-head">
                        <div className="vq-workspace-overview-title">
                            <h2 id={titleId}>{ws.name}</h2>
                            <span
                                className="vq-state vq-workspace-state"
                                data-tone={ws.archived ? "neutral" : "success"}
                            >
                                {tx(ws.archived ? "Workspace state: archived" : "Workspace state: active")}
                            </span>
                        </div>
                    </header>
                    <dl className="vq-workspace-overview-details">
                        <div className="vq-workspace-overview-identity">
                            <dt>{tx("Workspace ID")}</dt>
                            <dd>
                                <span className="vq-workspace-overview-id" title={id}>
                                    {id}
                                </span>
                                <button
                                    type="button"
                                    className="vq-icon-button"
                                    title={tx("Copy Workspace ID")}
                                    aria-label={tx("Copy Workspace ID")}
                                    onClick={() => void copyWorkspaceId()}
                                >
                                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                                        {copyState === "done" ? (
                                            <use href={`${icons}#check`} />
                                        ) : (
                                            <>
                                                <rect x="9" y="9" width="13" height="13" rx="2" stroke="currentColor" />
                                                <path
                                                    d="M6 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v2"
                                                    stroke="currentColor"
                                                    strokeLinecap="round"
                                                />
                                            </>
                                        )}
                                    </svg>
                                </button>
                                <span className="vq-visually-hidden" role="status">
                                    {copyState === "done" && tx("Workspace ID copied.")}
                                    {copyState === "failed" && tx("Workspace ID could not be copied.")}
                                </span>
                            </dd>
                        </div>
                        <div>
                            <dt>{tx("Key")}</dt>
                            <dd title={ws.key}>{ws.key}</dd>
                        </div>
                        <div>
                            <dt>{tx("My role")}</dt>
                            <dd>{tx(ws.role)}</dd>
                        </div>
                        <div>
                            <dt>{tx("Created")}</dt>
                            <dd>
                                <time dateTime={ws.createdAt}>
                                    {workspaceTimestamp(ws.createdAt, language === "zh" ? "zh-CN" : "en")}
                                </time>
                            </dd>
                        </div>
                    </dl>
                </section>
                <Dialog.Portal>
                    <Dialog.Overlay className="vq-overlay vq-workspace-overlay" />
                    <Dialog.Content
                        className="vq-dialog vq-workspace-dialog"
                        onCloseAutoFocus={(event) => {
                            if (renameTrigger.current) {
                                event.preventDefault();
                                renameTrigger.current.focus({ preventScroll: true });
                            }
                        }}
                    >
                        <div className="vq-card-heading">
                            <Dialog.Title>{tx("Rename Workspace")}</Dialog.Title>
                            <Dialog.Close className="vq-sheet-close" aria-label={tx("Close")}>
                                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
                                    <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.5" />
                                </svg>
                            </Dialog.Close>
                        </div>
                        <Dialog.Description className="vq-visually-hidden">
                            {tx("Rename Workspace hint")}
                        </Dialog.Description>
                        <form
                            className="vq-workspace-form vq-workspace-compact-form"
                            onSubmit={(event) => {
                                const v = values(event);
                                const submitter = (event.nativeEvent as SubmitEvent).submitter;
                                void a.submit(
                                    async (complete) => {
                                        await workspaceApi.renameWorkspace(id, v.name, signal);
                                        complete("Workspace updated", () => setRenameOpen(false));
                                        await refresh();
                                    },
                                    { waitingFrom: submitter, signal, dismissible: false },
                                );
                            }}
                        >
                            <FormField
                                htmlFor="workspace-new-name"
                                label={tx("Name")}
                                hint={tx("Workspace name guidance")}
                                required
                            >
                                <Input
                                    id="workspace-new-name"
                                    name="name"
                                    defaultValue={ws.name}
                                    required
                                    maxLength={160}
                                />
                            </FormField>
                            <div className="vq-workspace-form-actions">
                                <Dialog.Close asChild>
                                    <Button size="regular" tone="secondary">
                                        {tx("Cancel")}
                                    </Button>
                                </Dialog.Close>
                                <Button type="submit" size="regular" disabled={a.busy}>
                                    {tx("Rename Workspace")}
                                </Button>
                            </div>
                        </form>
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog.Root>
            {!canManage && (
                <p className="vq-workspace-overview-readonly">
                    {ws.archived
                        ? tx("Archived Workspaces are read-only.")
                        : tx("Your role cannot manage this Workspace or its members.")}
                </p>
            )}
            <Notice error={a.error} />
            <Dialog.Root
                open={archiveOpen}
                onOpenChange={(open) => {
                    if (!a.busy) setArchiveOpen(open);
                }}
            >
                {((canManage && !archiveOnly) || canArchive) && (
                    <div className="vq-workspace-overview-actions">
                        {canManage && !archiveOnly && (
                            <Button
                                ref={renameTrigger}
                                size="regular"
                                tone="secondary"
                                className="vq-workspace-overview-action vq-workspace-overview-rename"
                                aria-haspopup="dialog"
                                onClick={() => setRenameOpen(true)}
                            >
                                {tx("Rename Workspace")}
                            </Button>
                        )}
                        {canArchive && (
                            <Dialog.Trigger asChild>
                                <Button
                                    size="regular"
                                    tone="danger"
                                    className="vq-workspace-overview-action"
                                    disabled={a.busy}
                                >
                                    {tx("Archive Workspace")}
                                </Button>
                            </Dialog.Trigger>
                        )}
                    </div>
                )}
                <Dialog.Portal>
                    <Dialog.Overlay className="vq-overlay vq-workspace-overlay" />
                    <Dialog.Content className="vq-dialog vq-workspace-dialog">
                        <div className="vq-card-heading">
                            <Dialog.Title>{tx("Archive Workspace")}</Dialog.Title>
                            <Dialog.Close className="vq-sheet-close" aria-label={tx("Close")}>
                                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
                                    <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.5" />
                                </svg>
                            </Dialog.Close>
                        </div>
                        <Dialog.Description className="vq-workspace-key-hint">
                            {tx("Archive Workspace hint")}
                        </Dialog.Description>
                        <div className="vq-workspace-form-actions">
                            <Dialog.Close asChild>
                                <Button size="regular" tone="secondary">
                                    {tx("Cancel")}
                                </Button>
                            </Dialog.Close>
                            <Button
                                size="regular"
                                tone="danger"
                                disabled={a.busy}
                                onClick={(event) =>
                                    void a.submit(
                                        async (complete) => {
                                            await workspaceApi.archiveWorkspace(id, signal);
                                            complete("Workspace archived", () => setArchiveOpen(false));
                                            await refresh();
                                        },
                                        { waitingFrom: event.currentTarget, signal, dismissible: false },
                                    )
                                }
                            >
                                {tx("Archive Workspace")}
                            </Button>
                        </div>
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog.Root>
        </>
    );
}

// Invitation badges use the current list's status values; awaiting acceptance and active revocation are highlighted
// separately, while expired status uses a plain neutral color.
const invitationStatusTones = {
    PENDING: "warning",
    ACCEPTED: "success",
    REVOKED: "danger",
    EXPIRED: "neutral",
} as const;

const memberRoles = ["OWNER", "ADMIN", "EDITOR", "EXECUTOR", "VIEWER"] as const;
const invitationRoles = ["ADMIN", "EDITOR", "EXECUTOR", "VIEWER"] as const;

/**
 * The member list requests only on the members tab; paging within the same workspace preserves a one-time
 * invitation link. Changing management permission or workspace identity clears the old link.
 */
function WorkspaceMembers({
    ws,
    active,
    refresh,
    link,
    onIssued,
    onClearIssued,
    membersOnly,
}: {
    ws: Workspace;
    active: boolean;
    refresh: () => Promise<void>;
    link: string;
    onIssued: (link: string) => void;
    onClearIssued: () => void;
    membersOnly: boolean;
}) {
    const recordAudit = useUiAudit();
    const { signal } = useWorkspace(),
        a = useAction();
    const canManage = hasWorkspacePermission(ws, "manage_members") && !ws.archived;
    const globalAdmin = useContext(Auth).user?.systemAdmin === true;
    const globalDirectory = globalAdmin && !membersOnly;
    const [q, setQ] = useState("");
    const [roleFilter, setRoleFilter] = useState<string[]>([]);
    const [membership, setMembership] = useState("");
    const [disabled, setDisabled] = useState("");
    const [systemAdmin, setSystemAdmin] = useState("");
    const [memberPageSize, setMemberPageSize] = useState(25);
    const [page, setPage] = useState(1);
    const users = useQuery({
        queryKey: ["workspace-users", ws.id, q, roleFilter, membership, disabled, systemAdmin, memberPageSize, page],
        queryFn: ({ signal: querySignal }) =>
            accountApi.users(
                {
                    workspaceId: ws.id,
                    q: q || undefined,
                    role: roleFilter.join(",") || undefined,
                    membership: (membership || undefined) as "member" | "non-member" | undefined,
                    disabled: disabled === "" ? undefined : disabled === "true",
                    systemAdmin: systemAdmin === "" ? undefined : systemAdmin === "true",
                    size: memberPageSize,
                    page,
                },
                signal ? AbortSignal.any([signal, querySignal]) : querySignal,
            ),
        enabled: active && globalDirectory,
    });
    const [inviteRoles, setInviteRoles] = useState<string[]>([]);
    const [inviteStatus, setInviteStatus] = useState("");
    const invites = useCollectionPage({
        queryKey: ["workspace-invites", ws.id, inviteRoles, inviteStatus],
        queryFn: ({ pageParam, signal: qs }) =>
            workspaceApi.invitations(
                ws.id,
                {
                    ...pageParam,
                    role: inviteRoles.join(",") || undefined,
                    status: (inviteStatus || undefined) as "PENDING" | undefined,
                },
                signal ? AbortSignal.any([signal, qs]) : qs,
            ),
        enabled: !!canManage && active,
    });
    const [linkOpen, setLinkOpen] = useState(false);
    const [deliveryMessage, setDeliveryMessage] = useState("");
    const [inviteOpen, setInviteOpen] = useState(false);
    const [inviteRole, setInviteRole] = useState("VIEWER");
    const inviteTrigger = useRef<HTMLButtonElement>(null);
    const showIssuedLink = useRef(false);
    const invitationAccess = useRef({ denied: false, revision: 0 });
    const invitationAccessDenied =
        deniesWorkspaceAccess(invites.error) || (!invites.isSuccess && invitationAccess.current.denied);
    /**
     * The invitation directory may discover revoked permission before the details do. Destroy the old link
     * immediately, and even when later retries restore reading, an old-generation link must not be delivered.
     * While a retry has not yet succeeded, keep the denied state to avoid opening a new issuance entry from cached
     * details.
     */
    useLayoutEffect(() => {
        const access = invitationAccess.current;
        access.denied = invitationAccessDenied;
        if (invitationAccessDenied) {
            access.revision++;
            onClearIssued();
            showIssuedLink.current = false;
            setInviteOpen(false);
            setLinkOpen(false);
        }
    }, [invitationAccessDenied, onClearIssued]);
    const activeMembers = useRef(active);
    useLayoutEffect(() => {
        activeMembers.current = active;
        return () => {
            activeMembers.current = false;
        };
    }, [active]);
    const inviteItems = invites.data?.items ?? [];
    const inviteView = { ...invites.view, rows: inviteItems };
    const memberRows = deniesWorkspaceAccess(users.error) ? undefined : users.data?.items;
    const hasMemberFilters = !!(q.trim() || roleFilter.length || membership || disabled || systemAdmin);
    const revokeWarning = tx("Revoking this invitation prevents it from being accepted.");
    return (
        <>
            {!globalDirectory && active && <MemberRoster ws={ws} refresh={refresh} />}
            {globalDirectory && (
                <DataTable
                    label={tx("Members")}
                    searchLabel={tx("Search users")}
                    searchMaxLength={254}
                    exportAllowed={canExportWorkspaceTable(ws)}
                    busy={users.isFetching || users.isError || !memberRows}
                    view={{
                        rows: memberRows ?? [],
                        search: q,
                        setSearch: (value) => {
                            setQ(value);
                            setPage(1);
                        },
                        pageSize: memberPageSize,
                        setPageSize: (size) => {
                            setMemberPageSize(size);
                            setPage(1);
                        },
                        page,
                        pageCount: users.data?.totalPages || 1,
                        filteredCount: users.data?.total,
                        setPage,
                    }}
                    exportColumns={[
                        { label: tx("ID"), value: (user) => user.id },
                        { label: tx("Email"), value: (user) => user.email },
                        { label: tx("Display name"), value: (user) => user.displayName },
                        { label: tx("Account status"), value: (user) => tx(user.disabled ? "Disabled" : "Active") },
                        { label: tx("System administrator"), value: (user) => tx(user.systemAdmin ? "Yes" : "No") },
                        { label: tx("Created"), value: (user) => workspaceTimestamp(user.createdAt) },
                        {
                            label: tx("Membership"),
                            value: (user) => tx(user.isMember && user.role ? user.role : "Non-member"),
                        },
                    ]}
                    beforeDownload={
                        <WorkspaceTableFilters
                            filters={[
                                {
                                    label: tx("Role"),
                                    multiple: true,
                                    value: roleFilter,
                                    choices: memberRoles.map((role) => [role, tx(role)] as const),
                                    onChange: (roles) => {
                                        setRoleFilter(roles);
                                        setPage(1);
                                    },
                                },
                                {
                                    label: tx("Membership"),
                                    value: membership,
                                    choices: [
                                        ["", tx("All")],
                                        ["member", tx("Member")],
                                        ["non-member", tx("Non-member")],
                                    ],
                                    onChange: (value) => {
                                        setMembership(value);
                                        setPage(1);
                                    },
                                },
                                {
                                    label: tx("Account status"),
                                    value: disabled,
                                    choices: [
                                        ["", tx("All")],
                                        ["false", tx("Active")],
                                        ["true", tx("Disabled")],
                                    ],
                                    onChange: (value) => {
                                        setDisabled(value);
                                        setPage(1);
                                    },
                                },
                                {
                                    label: tx("System administrator"),
                                    value: systemAdmin,
                                    choices: [
                                        ["", tx("All")],
                                        ["true", tx("Yes")],
                                        ["false", tx("No")],
                                    ],
                                    onChange: (value) => {
                                        setSystemAdmin(value);
                                        setPage(1);
                                    },
                                },
                            ]}
                            onReset={() => {
                                setQ("");
                                setRoleFilter([]);
                                setMembership("");
                                setDisabled("");
                                setSystemAdmin("");
                                setPage(1);
                            }}
                        />
                    }
                >
                    <WorkspaceQueryFeedback
                        loading={users.isPending}
                        error={users.error}
                        loadingLabel="Loading users…"
                        retryLabel="Retry members"
                        retry={() => void users.refetch()}
                    />
                    {memberRows && (
                        <div className="table-scroll">
                            <table className="vq-user-table vq-workspace-table">
                                <caption className="vq-visually-hidden">{tx("Members")}</caption>
                                <thead>
                                    <tr>
                                        <th>{tx("ID")}</th>
                                        <th>{tx("Email")}</th>
                                        <th>{tx("Display name")}</th>
                                        <th>{tx("Account status")}</th>
                                        <th>{tx("System administrator")}</th>
                                        <th>{tx("Created")}</th>
                                        <th>{tx("Membership")}</th>
                                        {canManage && (
                                            <th className="vq-workspace-actions-column">
                                                <span className="vq-workspace-member-actions-label">
                                                    {tx("Actions")}
                                                </span>
                                            </th>
                                        )}
                                    </tr>
                                </thead>
                                <tbody>
                                    {memberRows.length === 0 && (
                                        <tr>
                                            <td className="vq-table-empty" colSpan={canManage ? 8 : 7}>
                                                {tx(hasMemberFilters ? "No matching users." : "No users found.")}
                                            </td>
                                        </tr>
                                    )}
                                    {memberRows.map((user) => (
                                        <tr key={user.id}>
                                            <td className="vq-user-id">{user.id}</td>
                                            <td className="vq-user-email">{user.email}</td>
                                            <td>{user.displayName}</td>
                                            <td>
                                                <span
                                                    className="vq-state vq-workspace-state"
                                                    data-tone={user.disabled ? "neutral" : "success"}
                                                >
                                                    {user.disabled ? tx("Disabled") : tx("Active")}
                                                </span>
                                            </td>
                                            <td>{user.systemAdmin ? tx("Yes") : tx("No")}</td>
                                            <td>{workspaceTimestamp(user.createdAt)}</td>
                                            <td>
                                                {user.role ? tx(user.role) : tx("Non-member")}
                                                {user.role && !user.isMember && <> · {tx("Disabled")}</>}
                                            </td>
                                            {canManage && (
                                                <td className="vq-workspace-actions-column">
                                                    {user.role && (
                                                        <MemberActions
                                                            ws={ws}
                                                            refresh={refresh}
                                                            member={{
                                                                userId: user.id,
                                                                role: user.role,
                                                                email: user.email,
                                                                userDisabled: user.disabled,
                                                                status: user.isMember ? "ACTIVE" : "DISABLED",
                                                            }}
                                                        />
                                                    )}
                                                </td>
                                            )}
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </DataTable>
            )}
            {canManage && (
                <>
                    <FormDialog
                        open={inviteOpen && !invitationAccessDenied}
                        onOpenChange={setInviteOpen}
                        title={tx("Invite a member")}
                        description={tx(
                            "Links expire after seven days and can be used once. " +
                                "Existing accounts sign in with their own credentials.",
                        )}
                        busy={a.busy}
                        onAfterClose={() => {
                            inviteTrigger.current?.focus();
                            if (showIssuedLink.current) {
                                showIssuedLink.current = false;
                                setLinkOpen(true);
                            }
                        }}
                    >
                        <form
                            className="vq-workspace-form vq-workspace-compact-form"
                            onSubmit={(e) => {
                                const v = values(e);
                                const submitter = (e.nativeEvent as SubmitEvent).submitter;
                                const revision = invitationAccess.current.revision;
                                const canDeliver = () =>
                                    !signal?.aborted &&
                                    !invitationAccess.current.denied &&
                                    invitationAccess.current.revision === revision;
                                void a.submit(
                                    async (complete) => {
                                        const result = await workspaceApi.invite(
                                            ws.id,
                                            {
                                                email: v.email,
                                                role: inviteRole as "ADMIN" | "EDITOR" | "EXECUTOR" | "VIEWER",
                                                sendEmail: v.sendEmail === "on",
                                            },
                                            signal,
                                        );
                                        if (signal?.aborted) return;
                                        const delivery =
                                            result.delivery === "FAILED"
                                                ? "Email delivery failed. Copy the invitation link instead."
                                                : result.delivery === "SENT"
                                                  ? "Invitation emailed"
                                                  : "Invitation created";
                                        const receipt =
                                            result.delivery === "FAILED"
                                                ? "Invitation created. Email delivery failed."
                                                : delivery;
                                        // Deliver the link only after the Radix Dialog restores focus; the
                                        // receipt holds only the receipt and the callback.
                                        if (
                                            !complete(receipt, () => {
                                                if (activeMembers.current && canDeliver()) {
                                                    showIssuedLink.current = true;
                                                    setInviteOpen(false);
                                                }
                                            })
                                        )
                                            return;
                                        if (canDeliver()) onIssued(result.invitationUrl);
                                        setDeliveryMessage(delivery);
                                        await refresh();
                                    },
                                    { waitingFrom: submitter, signal, dismissible: false },
                                );
                            }}
                        >
                            <FormField
                                htmlFor="workspace-invite-email"
                                label={tx("Email")}
                                hint={tx("Invite email guidance")}
                                required
                            >
                                <Input id="workspace-invite-email" name="email" type="email" required maxLength={254} />
                            </FormField>
                            <FormField
                                htmlFor="workspace-invite-role"
                                label={tx("Role")}
                                hint={tx("Invite role guidance")}
                                required
                            >
                                <Select
                                    id="workspace-invite-role"
                                    value={inviteRole}
                                    onValueChange={setInviteRole}
                                    required
                                >
                                    {invitationRoles.map((role) => (
                                        <SelectItem key={role} value={role}>
                                            {tx(role)}
                                        </SelectItem>
                                    ))}
                                </Select>
                            </FormField>
                            <div className="vq-workspace-invite-delivery">
                                <label className="check">
                                    <input
                                        type="checkbox"
                                        name="sendEmail"
                                        aria-describedby="workspace-invite-delivery-help"
                                    />
                                    {tx("Send by configured SMTP")}
                                </label>
                                <p id="workspace-invite-delivery-help" className="vq-field-hint">
                                    {tx("Invite email delivery guidance")}
                                </p>
                            </div>
                            <div className="vq-workspace-form-actions">
                                <Button
                                    size="regular"
                                    tone="secondary"
                                    disabled={a.busy}
                                    onClick={() => setInviteOpen(false)}
                                >
                                    {tx("Cancel")}
                                </Button>
                                <Button type="submit" size="regular" disabled={a.busy}>
                                    {tx("Create invitation")}
                                </Button>
                            </div>
                        </form>
                    </FormDialog>
                    <Dialog.Root open={linkOpen && !!link && !invitationAccessDenied} onOpenChange={setLinkOpen}>
                        <Dialog.Portal>
                            <Dialog.Overlay className="vq-overlay vq-workspace-overlay" />
                            <Dialog.Content
                                className="vq-dialog vq-workspace-dialog"
                                onCloseAutoFocus={(event) => {
                                    event.preventDefault();
                                    inviteTrigger.current?.focus();
                                }}
                            >
                                <div className="vq-card-heading">
                                    <Dialog.Title>{tx("Invitation link")}</Dialog.Title>
                                    <Dialog.Close className="vq-sheet-close" aria-label={tx("Close")}>
                                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
                                            <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.5" />
                                        </svg>
                                    </Dialog.Close>
                                </div>
                                <Dialog.Description className="vq-workspace-key-hint">
                                    {tx(deliveryMessage)} {tx("Share this link privately with the invited user.")}
                                </Dialog.Description>
                                <Input
                                    className="vq-invite-link"
                                    aria-label={tx("Invitation link")}
                                    readOnly
                                    value={link}
                                    onFocus={(e) => e.currentTarget.select()}
                                />
                                <div className="vq-workspace-form-actions">
                                    <Dialog.Close asChild>
                                        <Button size="regular" tone="secondary">
                                            {tx("Close")}
                                        </Button>
                                    </Dialog.Close>
                                    <Button
                                        size="regular"
                                        disabled={a.busy}
                                        onClick={() =>
                                            void a.submit(async (complete) => {
                                                await copyForAudit(recordAudit, "copyInvitationLink", link, ws.id);
                                                complete("Link copied.");
                                            })
                                        }
                                    >
                                        {tx("Copy link")}
                                    </Button>
                                </div>
                            </Dialog.Content>
                        </Dialog.Portal>
                    </Dialog.Root>
                    <header className="vq-workspace-table-heading">
                        <h3>{tx("Invitations")}</h3>
                        <Button
                            ref={inviteTrigger}
                            type="button"
                            size="regular"
                            aria-label={tx("Invite a member")}
                            title={tx("Invite a member")}
                            aria-haspopup="dialog"
                            disabled={invitationAccessDenied}
                            onClick={() => setInviteOpen(true)}
                        >
                            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none">
                                <path
                                    d="M10 4v12M4 10h12"
                                    stroke="currentColor"
                                    strokeWidth="1.5"
                                    strokeLinecap="round"
                                />
                            </svg>
                            {tx("Invite a member")}
                        </Button>
                    </header>
                    <DataTable
                        label={tx("Invitations")}
                        view={invitationAccessDenied ? { ...inviteView, rows: [], filteredCount: 0 } : inviteView}
                        searchLabel={tx("Search email")}
                        searchMaxLength={254}
                        exportAllowed={canExportWorkspaceTable(ws)}
                        busy={invites.isFetching || invites.isError || invitationAccessDenied}
                        exportColumns={[
                            { label: tx("Email"), value: (invite) => invite.email },
                            { label: tx("Role"), value: (invite) => tx(invite.role) },
                            { label: tx("Status"), value: (invite) => tx(invite.status) },
                            { label: tx("Created"), value: (invite) => workspaceTimestamp(invite.createdAt) },
                            { label: tx("Expires"), value: (invite) => workspaceTimestamp(invite.expiresAt) },
                        ]}
                        beforeDownload={
                            <WorkspaceTableFilters
                                filters={[
                                    {
                                        label: tx("Role"),
                                        multiple: true,
                                        value: inviteRoles,
                                        choices: invitationRoles.map((role) => [role, tx(role)] as const),
                                        onChange: (roles) => {
                                            setInviteRoles(roles);
                                            inviteView.setPage(1);
                                        },
                                    },
                                    {
                                        label: tx("Status"),
                                        value: inviteStatus,
                                        choices: [
                                            ["", tx("All")],
                                            ["PENDING", tx("PENDING")],
                                            ["ACCEPTED", tx("ACCEPTED")],
                                            ["REVOKED", tx("REVOKED")],
                                            ["EXPIRED", tx("EXPIRED")],
                                        ],
                                        onChange: (value) => {
                                            setInviteStatus(value);
                                            inviteView.setPage(1);
                                        },
                                    },
                                ]}
                                onReset={() => {
                                    setInviteRoles([]);
                                    setInviteStatus("");
                                    inviteView.setSearch("");
                                }}
                            />
                        }
                    >
                        <WorkspaceQueryFeedback
                            loading={invites.isPending}
                            error={invites.error}
                            loadingLabel="Loading invitations…"
                            retryLabel="Retry invitations"
                            retry={() => void invites.refetch()}
                        />
                        {!invitationAccessDenied && !invites.isError && (
                            <div className="table-scroll">
                                <table className="vq-user-table vq-workspace-table">
                                    <caption className="vq-visually-hidden">{tx("Invitations")}</caption>
                                    <thead>
                                        <tr>
                                            <th>{tx("ID")}</th>
                                            <th>{tx("Email")}</th>
                                            <th>{tx("Role")}</th>
                                            <th>{tx("Status")}</th>
                                            <th>{tx("Created")}</th>
                                            <th>{tx("Expires")}</th>
                                            <th className="vq-workspace-actions-column">
                                                <span className="vq-workspace-invitation-actions-label">
                                                    {tx("Actions")}
                                                </span>
                                            </th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {inviteView.filteredCount === 0 && (
                                            <tr>
                                                <td className="vq-table-empty" colSpan={7}>
                                                    {tx(
                                                        inviteView.search || inviteRoles.length || inviteStatus
                                                            ? "No matching invitations."
                                                            : "No invitations yet.",
                                                    )}
                                                </td>
                                            </tr>
                                        )}
                                        {inviteView.rows.map((invite) => (
                                            <tr key={invite.id}>
                                                <td className="vq-user-id">{invite.id}</td>
                                                <td>{invite.email}</td>
                                                <td>{tx(invite.role)}</td>
                                                <td>
                                                    <span
                                                        className="vq-state vq-workspace-state"
                                                        data-tone={invitationStatusTones[invite.status]}
                                                    >
                                                        {tx(invite.status)}
                                                    </span>
                                                </td>
                                                <td>{workspaceTimestamp(invite.createdAt)}</td>
                                                <td>{workspaceTimestamp(invite.expiresAt)}</td>
                                                <td className="vq-workspace-actions-column">
                                                    {invite.status === "PENDING" && (
                                                        <ConfirmDialog
                                                            title="Revoke invitation"
                                                            trigger="Revoke invitation"
                                                            confirmLabel={tx("Revoke invitation")}
                                                            triggerClassName={invitationRevokeClass}
                                                            triggerIcon={
                                                                <svg
                                                                    aria-hidden="true"
                                                                    width="16"
                                                                    height="16"
                                                                    viewBox="0 0 24 24"
                                                                    fill="none"
                                                                >
                                                                    <circle
                                                                        cx="12"
                                                                        cy="12"
                                                                        r="9"
                                                                        stroke="currentColor"
                                                                        strokeWidth="1.6"
                                                                    />
                                                                    <path
                                                                        d="m5.6 5.6 12.8 12.8"
                                                                        stroke="currentColor"
                                                                        strokeWidth="1.6"
                                                                        strokeLinecap="round"
                                                                    />
                                                                </svg>
                                                            }
                                                            confirmClassName="vq-workspace-revoke-confirm"
                                                            disabled={a.busy}
                                                            confirmAfterClose
                                                            onConfirm={(trigger) => {
                                                                if (
                                                                    !trigger ||
                                                                    !activeMembers.current ||
                                                                    invitationAccess.current.denied ||
                                                                    signal?.aborted
                                                                )
                                                                    return;
                                                                void a.submit(
                                                                    async (complete) => {
                                                                        await workspaceApi.revokeInvitation(
                                                                            ws.id,
                                                                            invite.id,
                                                                            signal,
                                                                        );
                                                                        complete("Invitation revoked");
                                                                        await refresh();
                                                                    },
                                                                    { waitingFrom: trigger, signal },
                                                                );
                                                            }}
                                                        >
                                                            <p>{invite.email}</p>
                                                            <p>{revokeWarning}</p>
                                                        </ConfirmDialog>
                                                    )}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </DataTable>
                </>
            )}
        </>
    );
}

/**
 * The invitation token is held by a component outside the identity scope so the same submission can continue after
 * inline sign-in; other identity changes or leaving the page invalidate the old submission.
 */
export function AcceptInvitation({
    entry,
    render,
}: {
    entry?: string;
    render: (content?: React.ReactNode) => React.ReactNode;
}) {
    useAppLocale();
    const feedback = useOperationFeedback();
    const { user, refresh } = useContext(Auth);
    const [token, setToken] = useState("");
    const [newAccount, setNewAccount] = useState(false);
    const [accepted, setAccepted] = useState(false);
    const [busy, setBusy] = useState(false);
    const generation = useRef(0);
    const identity = user?.id;
    const previousUser = useRef(identity);
    const inlineLogin = useRef<string>();
    useLayoutEffect(() => {
        if (identity !== previousUser.current && (!identity || inlineLogin.current !== identity)) {
            generation.current++;
            setAccepted(false);
            setBusy(false);
        }
        previousUser.current = identity;
        inlineLogin.current = undefined;
    }, [identity]);
    useLayoutEffect(() => {
        if (entry) {
            setToken(new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "");
            window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
        } else setToken("");
        setNewAccount(false);
        setAccepted(false);
        setBusy(false);
        return () => {
            generation.current++;
            inlineLogin.current = undefined;
        };
    }, [entry]);
    if (!entry) return render();
    return render(
        <Panel title={tx("Accept Workspace invitation")}>
            {!token ? (
                <Notice error="Invitation link is missing its token. Ask for a new link." />
            ) : accepted ? (
                <InvitationStatus>
                    {tx("Invitation accepted.")}{" "}
                    {user ? (
                        <Link to="/workspaces?tab=members">
                            {tx("Open workspace settings to view your membership.")}
                        </Link>
                    ) : (
                        tx("Sign in with your account to open the Workspace.")
                    )}
                </InvitationStatus>
            ) : (
                <>
                    <p>
                        {tx(
                            "Existing accounts must sign in as the invited identity. Invitations never change an exi" +
                                "sting account password.",
                        )}
                    </p>
                    <label className="check">
                        <input type="checkbox" checked={newAccount} onChange={(e) => setNewAccount(e.target.checked)} />
                        {tx("Create a new account")}
                    </label>
                    <form
                        onSubmit={(e) => {
                            const v = values(e);
                            const current = ++generation.current;
                            setBusy(true);
                            void (async () => {
                                if (!newAccount && !user) {
                                    const session = await accountApi.login({ email: v.email, password: v.password });
                                    if (generation.current !== current) return;
                                    inlineLogin.current = session.user.id;
                                    await refresh();
                                    if (generation.current !== current) return;
                                }
                                await workspaceApi.acceptInvitation(
                                    newAccount
                                        ? {
                                              token,
                                              displayName: v.displayName,
                                              password: v.password,
                                          }
                                        : { token },
                                );
                                if (generation.current === current) {
                                    setAccepted(true);
                                    feedback.showSuccess("Invitation accepted.");
                                }
                            })()
                                .catch((cause) => {
                                    if (generation.current === current)
                                        feedback.showFailure(
                                            cause instanceof ApiError
                                                ? cause.message
                                                : "Unable to reach VeriQ. Please try again.",
                                        );
                                })
                                .finally(() => {
                                    if (generation.current === current) setBusy(false);
                                });
                        }}
                    >
                        {newAccount ? (
                            <>
                                <Field
                                    name="displayName"
                                    label={tx("Display name")}
                                    hint={tx("Name shown to other members")}
                                />
                                <Field
                                    name="password"
                                    label={tx("New password (at least 12 characters)")}
                                    type="password"
                                    minLength={12}
                                    hint={tx("至少 12 个字符，建议混用字母、数字与符号。")}
                                />
                            </>
                        ) : user ? (
                            <p>
                                {tx("Accept as ")}
                                {user.email}
                                {tx(". Sign out first to use another account.")}
                            </p>
                        ) : (
                            <>
                                <Field
                                    name="email"
                                    label={tx("Invited account email")}
                                    type="email"
                                    hint={tx("Invited email guidance")}
                                />
                                <Field
                                    name="password"
                                    label={tx("Current account password")}
                                    type="password"
                                    hint={tx("Current password guidance")}
                                />
                            </>
                        )}
                        <Button type="submit" size="regular" disabled={busy}>
                            {tx("Accept invitation")}
                        </Button>
                    </form>
                </>
            )}
        </Panel>,
    );
}

/**
 * After accepting an invitation, refresh the current identity's directory; the identity switch caused by inline
 * sign-in has already completed before submission, and the token is held continuously by the outer layer.
 */
function InvitationStatus({ children }: { children: React.ReactNode }) {
    const client = useQueryClient();
    const { user } = useContext(Auth);
    useEffect(() => {
        if (user) void client.invalidateQueries({ queryKey: ["workspaces", user.id] });
    }, [client, user]);
    return <p role="status">{children}</p>;
}
