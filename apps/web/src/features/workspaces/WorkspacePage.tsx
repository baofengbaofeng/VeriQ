import { workspaceRequest } from "../../lib/request-intent";
import { retryTable } from "../../components/ErrorState";
import { AttachmentLibrary } from "./attachments/AttachmentLibrary";
import { AgentPreferences } from "../agent/AgentPreferences";
import { useTableSort } from "../../components/table-sort";
import { PageLoading } from "../../components/PageLoading";
import { Tooltip } from "../../components/Tooltip";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { TableActionCell, TableActionHeader } from "../../components/TableActions";
import { StatusTag } from "../../components/StatusTag";
import { IconButton } from "../../components/Button";
import { OneTimeTokenField } from "../../components/OneTimeTokenField";
import { Checkbox, DialogHeading, DialogCloseButton, DialogActions, DialogSurface } from "@veriq/ui";
import { useCollectionPage } from "../../components/collection-page";
/**
 * Workspace management page: create/rename/archive spaces, and manage member roles, invitations, and invitation
 * acceptance. After archiving, the member and invitation lists remain readable in read-only mode.
 * The list goes through workspaceApi.workspaces; members and invitations are nested under the selected workspaceId.
 */

import { tx, useAppLocale } from "../../i18n/locale";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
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
import { retryWorkspace, useWorkspaceDirectory, WorkspaceStatus } from "./WorkspaceDirectory";
import { useWorkspace } from "./WorkspaceContext";
import { SettingsPanel, SettingsTabHeader, SettingsTabList } from "../../components/SettingsTabs";
import { WorkspaceIdentityManager } from "./identities/IdentityManager";
import { SettingsTabs, visibleSettingsTabs, type SettingsTab } from "./SettingsTabs";
import { EvidenceConnections } from "../quality/evidence/EvidenceConnections";
import { RolePolicy } from "./RolePolicy";
import { canExportWorkspaceTable, hasWorkspacePermission } from "./workspace-access";
import { MemberActions, MemberRoster, MemberTextCell } from "./MemberActions";
import { TableFilters } from "../../components/TableFilters";
import "./workspace-management.css";
const invitationRevokeClass = "vq-icon-button vq-workspace-revoke-trigger";

const message = (error: Error | null) =>
    error instanceof ApiError ? error.message : error ? "Unable to load Workspace data. Please retry." : "";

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
function WorkspaceQueryError({
    error,
    retryLabel,
    retry,
    inTable = false,
}: {
    inTable?: boolean;
    error: Error | null;
    retryLabel: string;
    retry: () => void;
}) {
    if (error)
        return (
            <div
                className={inTable ? "vq-query-error" : "vq-workspace-query-error"}
                role={inTable ? "alert" : undefined}
            >
                {inTable ? <span>{tx(message(error))}</span> : <Notice error={message(error)} />}
                <Button
                    tone="secondary"
                    onClick={(event) => {
                        const trigger = event.currentTarget;
                        if (inTable) retryTable(trigger, retry);
                        else retryWorkspace(trigger, retry);
                    }}
                >
                    {tx(retryLabel)}
                </Button>
            </div>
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
        <Panel title={tx("Workspaces")} hideTitle>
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
    const canManageEvidence = detail.isSuccess && hasWorkspacePermission(detail.data, "manage_workspace");
    const tabs = visibleSettingsTabs(canConfigurePermissions, canManageEvidence);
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
    const status = detail.isPending ? (
        <PageLoading />
    ) : (
        <WorkspaceQueryError error={detail.error} retryLabel="Retry Workspace" retry={() => void detail.refetch()} />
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
        attachments: tab === "attachments" && (
            <AttachmentLibrary key={JSON.stringify(ws.permissions)} workspace={ws} signal={signal} />
        ),
        "auth-credentials": tab === "auth-credentials" && <WorkspaceAuthentication workspace={ws} />,
        "ai-providers": tab === "ai-providers" && renderAiProviders(ws),
        "agent-settings": tab === "agent-settings" && (
            <AgentPreferences key={id} workspace={ws} owner={identity} signal={signal} />
        ),
        "role-policy": tab === "role-policy" && canConfigurePermissions && (
            <RolePolicy workspaceId={id} identity={identity} signal={signal} archived={ws.archived} onSaved={refresh} />
        ),
        "evidence-sources": tab === "evidence-sources" && canManageEvidence && (
            <EvidenceConnections
                exportAllowed={canExportWorkspaceTable(ws)}
                workspaceId={id}
                archived={ws.archived}
                signal={signal}
            />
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
                        canManageEvidence={canManageEvidence}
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
 * Environment managers can read version summaries. Removing edit access or archiving
 * releases old forms and pending writes while preserving authorized version queries.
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
    const workspaceTimestamp = useTableTimestamp();
    const { user } = useContext(Auth);
    const { id } = ws;
    const canManage = hasWorkspacePermission(ws, "manage_workspace") && !ws.archived;
    const canArchive = hasWorkspacePermission(ws, "ownership") && !ws.archived;
    const titleId = useId();
    const copyTrigger = useRef<HTMLButtonElement>(null);
    const renameTrigger = useRef<HTMLButtonElement>(null);
    // Keep the displayed name and revision together across background directory refetches.
    const [renameBase, setRenameBase] = useState<Workspace>();
    const setRenameOpen = (open: boolean) => setRenameBase(open ? ws : undefined);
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
                open={!!renameBase}
                onOpenChange={(open) => {
                    if (!a.busy) setRenameOpen(open);
                }}
            >
                <section className="vq-workspace-overview" aria-labelledby={titleId}>
                    <header className="vq-workspace-overview-head">
                        <div className="vq-workspace-overview-title">
                            <h2 id={titleId}>{ws.name}</h2>
                            <StatusTag tone={ws.archived ? "neutral" : "success"}>
                                {tx(ws.archived ? "Workspace state: archived" : "Workspace state: active")}
                            </StatusTag>
                        </div>
                    </header>
                    <dl className="vq-workspace-overview-details">
                        <div className="vq-workspace-overview-identity">
                            <dt>{tx("Workspace ID")}</dt>
                            <dd>
                                <Tooltip focusable content={id} disableHoverableContent>
                                    <span className="vq-workspace-overview-id" data-vq-identifier>
                                        {id}
                                    </span>
                                </Tooltip>
                                <IconButton
                                    ref={copyTrigger}
                                    type="button"
                                    tooltip={tx("Copy Workspace ID")}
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
                                </IconButton>
                                <span className="vq-visually-hidden" role="status">
                                    {copyState === "done" && tx("Workspace ID copied.")}
                                    {copyState === "failed" && tx("Workspace ID could not be copied.")}
                                </span>
                            </dd>
                        </div>
                        <div>
                            <dt>{tx("Key")}</dt>
                            <Tooltip focusable content={ws.key} disableHoverableContent>
                                <dd>{ws.key}</dd>
                            </Tooltip>
                        </div>
                        <div>
                            <dt>{tx("My role")}</dt>
                            <dd>{tx(ws.role)}</dd>
                        </div>
                        <div>
                            <dt>{tx("Created")}</dt>
                            <dd>
                                <time dateTime={ws.createdAt}>{workspaceTimestamp(ws.createdAt)}</time>
                            </dd>
                        </div>
                    </dl>
                </section>
                <DialogSurface
                    onCloseAutoFocus={(event) => {
                        if (renameTrigger.current) {
                            event.preventDefault();
                            renameTrigger.current.focus({ preventScroll: true });
                        }
                    }}
                >
                    <DialogHeading title={tx("Rename Workspace")} description={tx("Rename Workspace hint")}>
                        <DialogCloseButton label={tx("Close")} />
                    </DialogHeading>
                    <form
                        className="vq-workspace-form vq-workspace-compact-form"
                        onSubmit={(event) => {
                            const v = values(event);
                            const submitter = (event.nativeEvent as SubmitEvent).submitter;
                            void a.submit(
                                async (complete) => {
                                    const expectedRevision = renameBase?.revision;
                                    if (!user || !expectedRevision) return;
                                    const intent = await workspaceRequest(user.id, [
                                        "rename",
                                        id,
                                        expectedRevision,
                                        v.name,
                                    ]);
                                    if (signal?.aborted) return;
                                    await workspaceApi.renameWorkspace(
                                        id,
                                        { name: v.name, expectedRevision, requestId: intent.key },
                                        signal,
                                    );
                                    intent.finish();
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
                                defaultValue={renameBase?.name ?? ws.name}
                                required
                                pattern={String.raw`.*\S.*`}
                                maxLength={160}
                            />
                        </FormField>
                        <DialogActions>
                            <Dialog.Close asChild>
                                <Button size="regular" tone="secondary">
                                    {tx("Cancel")}
                                </Button>
                            </Dialog.Close>
                            <Button type="submit" size="regular" disabled={a.busy || !renameBase?.revision}>
                                {tx("Rename Workspace")}
                            </Button>
                        </DialogActions>
                    </form>
                </DialogSurface>
            </Dialog.Root>
            {!canManage && (
                <p className="vq-workspace-overview-readonly">
                    {ws.archived
                        ? tx("Archived Workspaces are read-only.")
                        : tx("Your role cannot manage this Workspace or its members.")}
                </p>
            )}
            {a.error && (
                <div className="vq-workspace-query-error">
                    <Notice error="Workspace changes saved. Some details could not be refreshed." />
                    <Button
                        tone="secondary"
                        disabled={a.busy}
                        onClick={() => {
                            copyTrigger.current?.focus({ preventScroll: true });
                            void a.run(refresh);
                        }}
                    >
                        {tx("Refresh workspace details")}
                    </Button>
                </div>
            )}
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
                <DialogSurface
                    confirmation
                    onCloseAutoFocus={(event) => {
                        // The archive trigger disappears when the workspace becomes read-only.
                        if (canArchive && !a.busy) return;
                        event.preventDefault();
                        copyTrigger.current?.focus({ preventScroll: true });
                    }}
                >
                    <DialogHeading
                        title={tx("Archive Workspace")}
                        description={tx("Archive Workspace hint")}
                        confirmation
                    >
                        <DialogCloseButton label={tx("Close")} />
                    </DialogHeading>
                    <DialogActions>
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
                                        await workspaceApi.archiveWorkspace(id, ws.revision, signal);
                                        complete("Workspace archived", () => setArchiveOpen(false));
                                        await refresh();
                                    },
                                    { waitingFrom: event.currentTarget, signal, dismissible: false },
                                )
                            }
                        >
                            {tx("Archive Workspace")}
                        </Button>
                    </DialogActions>
                </DialogSurface>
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
    const prefix = useId();
    const [section, setSection] = useState<"members" | "invitations">("members");
    const selected = canManage ? section : "members";
    const [q, setQ] = useState("");
    const [roleFilter, setRoleFilter] = useState<string[]>([]);
    const [membership, setMembership] = useState("");
    const [disabled, setDisabled] = useState("");
    const [systemAdmin, setSystemAdmin] = useState("");
    const workspaceTimestamp = useTableTimestamp();
    const [memberPageSize, setMemberPageSize] = useState(10);
    const [page, setPage] = useState(1);
    const userSort = useTableSort({
        table: "workspaceUsers",
        fields: {
            disabled: tx("Account status"),
            systemAdmin: tx("System administrator"),
            createdAt: tx("Created"),
            role: tx("Role"),
            membership: tx("Membership status"),
        },
    });
    const readMembers = (page: number, size: number, querySignal: AbortSignal, exporting = false) =>
        accountApi.users(
            {
                workspaceId: ws.id,
                ...(exporting && { export: true }),
                q: q || undefined,
                role: roleFilter.join(",") || undefined,
                membership: (membership || undefined) as "member" | "non-member" | undefined,
                disabled: disabled === "" ? undefined : disabled === "true",
                systemAdmin: systemAdmin === "" ? undefined : systemAdmin === "true",
                size,
                sort: userSort.value,
                page,
            },
            signal ? AbortSignal.any([signal, querySignal]) : querySignal,
        );
    const memberKey = [ws.id, q, roleFilter, membership, disabled, systemAdmin, userSort.value];
    const users = useQuery({
        queryKey: ["workspace-users", ...memberKey, memberPageSize, page],
        queryFn: ({ signal }) => readMembers(page, memberPageSize, signal),
        enabled: active && selected === "members" && globalDirectory,
    });
    const [inviteRoles, setInviteRoles] = useState<string[]>([]);
    const [inviteStatus, setInviteStatus] = useState("");
    const invites = useCollectionPage({
        sorting: {
            table: "invitations",
            fields: { role: tx("Role"), createdAt: tx("Created"), expiresAt: tx("Expires") },
        },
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
    const inviteView = {
        ...invites.view,
        rows: invitationAccessDenied || invites.isError ? [] : (invites.data?.items ?? []),
    };
    // A temporary error after a denied retry must not restore the old member snapshot.
    const memberAccess = useRef(false);
    const memberAccessDenied = deniesWorkspaceAccess(users.error) || (!users.isSuccess && memberAccess.current);
    useLayoutEffect(() => {
        memberAccess.current = memberAccessDenied;
    }, [memberAccessDenied]);
    const memberRows = memberAccessDenied ? undefined : users.data?.items;
    const hasMemberFilters = !!(q.trim() || roleFilter.length || membership || disabled || systemAdmin);
    return (
        <div className={canManage ? "vq-workspace-secondary-layout" : undefined}>
            {canManage && (
                <SettingsTabHeader
                    actions={
                        selected === "invitations" && (
                            <Button
                                ref={inviteTrigger}
                                type="button"
                                size="regular"
                                aria-label={tx("Invite a member")}
                                tooltip={tx("Invite a member")}
                                aria-haspopup="dialog"
                                disabled={invitationAccessDenied}
                                onClick={() => {
                                    setInviteRole("VIEWER");
                                    setInviteOpen(true);
                                }}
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
                        )
                    }
                >
                    <SettingsTabList
                        tabs={[
                            { id: "members", label: tx("Members"), icon: "account" },
                            { id: "invitations", label: tx("Invitations"), icon: "log-in" },
                        ]}
                        selected={selected}
                        activate={setSection}
                        prefix={prefix}
                        label={tx("Members")}
                        variant="default"
                    />
                </SettingsTabHeader>
            )}
            <div
                hidden={selected !== "members"}
                id={prefix + "-members-panel"}
                {...(canManage ? { role: "tabpanel", "aria-labelledby": prefix + "-members-tab" } : {})}
            >
                {!globalDirectory && active && <MemberRoster ws={ws} refresh={refresh} />}
                {globalDirectory && (
                    <DataTable
                        label={tx("Members")}
                        searchLabel={tx("Search users")}
                        searchMaxLength={254}
                        exportAllowed={canExportWorkspaceTable(ws)}
                        busy={users.isFetching || users.isError || !memberRows}
                        view={{
                            exportSource: {
                                key: JSON.stringify(memberKey),
                                requireManifest: true,
                                read: (number, size, signal) => readMembers(number, size, signal, true),
                            },
                            rows: memberRows ?? [],
                            readFailed: users.isError,
                            sort: {
                                ...userSort,
                                update: (...args) => {
                                    setPage(1);
                                    userSort.update(...args);
                                },
                            },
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
                            <TableFilters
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
                        <TableViewport>
                            <Table
                                appearance="standard"
                                className="vq-workspace-table vq-directory-table vq-directory-accounts"
                            >
                                <caption className="vq-visually-hidden">{tx("Members")}</caption>
                                <thead>
                                    <tr>
                                        <th>{tx("ID")}</th>
                                        <th className="vq-directory-email">{tx("Email")}</th>
                                        <th className="vq-directory-name">{tx("Display name")}</th>
                                        <th className="vq-table-center vq-table-compact">{tx("Account status")}</th>
                                        <th className="vq-table-center vq-table-compact">
                                            {tx("System administrator")}
                                        </th>
                                        <th className="vq-table-compact">{tx("Created")}</th>
                                        <th className="vq-table-center vq-table-compact">{tx("Membership")}</th>
                                        {canManage && <TableActionHeader className="vq-workspace-actions-column" />}
                                    </tr>
                                </thead>
                                <TableBody
                                    columns={canManage ? 8 : 7}
                                    loading={users.isFetching && !memberRows?.length}
                                    loadingLabel={tx("Loading users…")}
                                >
                                    {users.error ? (
                                        <tr>
                                            <TableStateCell colSpan={canManage ? 8 : 7}>
                                                <WorkspaceQueryError
                                                    inTable
                                                    error={users.error}
                                                    retryLabel="Retry members"
                                                    retry={() => void users.refetch()}
                                                />
                                            </TableStateCell>
                                        </tr>
                                    ) : (
                                        memberRows?.length === 0 && (
                                            <tr>
                                                <TableStateCell colSpan={canManage ? 8 : 7}>
                                                    {tx(hasMemberFilters ? "No matching users." : "No users found.")}
                                                </TableStateCell>
                                            </tr>
                                        )
                                    )}
                                    {memberRows?.map((user) => (
                                        <tr key={user.id}>
                                            <MemberTextCell kind="id" value={user.id} />
                                            <MemberTextCell kind="email" value={user.email} />
                                            <MemberTextCell kind="name" value={user.displayName} />
                                            <td>
                                                <StatusTag tone={user.disabled ? "neutral" : "success"}>
                                                    {user.disabled ? tx("Disabled") : tx("Active")}
                                                </StatusTag>
                                            </td>
                                            <td>
                                                <StatusTag tone={user.systemAdmin ? "success" : "neutral"}>
                                                    {tx(user.systemAdmin ? "Yes" : "No")}
                                                </StatusTag>
                                            </td>
                                            <td>
                                                <time dateTime={user.createdAt}>
                                                    {workspaceTimestamp(user.createdAt)}
                                                </time>
                                            </td>
                                            <td className="vq-table-center">
                                                {user.role ? tx(user.role) : tx("Non-member")}
                                                {user.role && !user.isMember && <> · {tx("Disabled")}</>}
                                            </td>
                                            {canManage && (
                                                <TableActionCell className="vq-workspace-actions-column">
                                                    {!users.isError && user.role && user.membershipRevision != null && (
                                                        <MemberActions
                                                            ws={ws}
                                                            refresh={refresh}
                                                            member={{
                                                                userId: user.id,
                                                                revision: user.membershipRevision,
                                                                role: user.role,
                                                                email: user.email,
                                                                userDisabled: user.disabled,
                                                                status: user.isMember ? "ACTIVE" : "DISABLED",
                                                            }}
                                                        />
                                                    )}
                                                </TableActionCell>
                                            )}
                                        </tr>
                                    ))}
                                </TableBody>
                            </Table>
                        </TableViewport>
                    </DataTable>
                )}
            </div>
            {canManage && (
                <SettingsPanel tab="invitations" prefix={prefix} selected={selected}>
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
                                    <Checkbox name="sendEmail" aria-describedby="workspace-invite-delivery-help" />
                                    {tx("Send by configured SMTP")}
                                </label>
                                <p id="workspace-invite-delivery-help" className="vq-field-hint">
                                    {tx("Invite email delivery guidance")}
                                </p>
                            </div>
                            <DialogActions>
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
                            </DialogActions>
                        </form>
                    </FormDialog>
                    <Dialog.Root open={linkOpen && !!link && !invitationAccessDenied} onOpenChange={setLinkOpen}>
                        <DialogSurface
                            onCloseAutoFocus={(event) => {
                                event.preventDefault();
                                inviteTrigger.current?.focus();
                            }}
                        >
                            <DialogHeading
                                title={tx("Invitation link")}
                                description={[
                                    tx(deliveryMessage),
                                    tx("Share this link privately with the invited user."),
                                ].join(" ")}
                            >
                                <DialogCloseButton label={tx("Close")} />
                            </DialogHeading>
                            <OneTimeTokenField
                                token={link}
                                label={tx("Invitation link")}
                                hideLabel
                                selectOnFocus
                                copyLabel={tx("Copy invitation link")}
                                copiedLabel={tx("Invitation link copied")}
                                copyError={tx("Invitation link copy failed")}
                                copiedDurationMs={2000}
                                copyValue={(url) => copyForAudit(recordAudit, "copyInvitationLink", url, ws.id)}
                            />
                        </DialogSurface>
                    </Dialog.Root>
                    <DataTable
                        label={tx("Invitations")}
                        view={inviteView}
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
                            <TableFilters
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
                        <TableViewport>
                            <Table appearance="standard" className="vq-workspace-table">
                                <caption className="vq-visually-hidden">{tx("Invitations")}</caption>
                                <thead>
                                    <tr>
                                        <th>{tx("ID")}</th>
                                        <th>{tx("Email")}</th>
                                        <th className="vq-table-compact">{tx("Role")}</th>
                                        <th className="vq-table-center vq-table-compact">{tx("Status")}</th>
                                        <th className="vq-table-compact">{tx("Created")}</th>
                                        <th className="vq-table-compact">{tx("Expires")}</th>
                                        <TableActionHeader
                                            scope="col"
                                            className="vq-workspace-invitation-actions-column"
                                        />
                                    </tr>
                                </thead>
                                <TableBody
                                    columns={7}
                                    loading={invites.isFetching && !inviteView.rows.length}
                                    loadingLabel={tx("Loading invitations…")}
                                >
                                    {invites.error ? (
                                        <tr>
                                            <TableStateCell colSpan={7}>
                                                <WorkspaceQueryError
                                                    inTable
                                                    error={invites.error}
                                                    retryLabel="Retry invitations"
                                                    retry={() => void invites.refetch()}
                                                />
                                            </TableStateCell>
                                        </tr>
                                    ) : (
                                        inviteView.filteredCount === 0 && (
                                            <tr>
                                                <TableStateCell colSpan={7}>
                                                    {tx(
                                                        inviteView.search || inviteRoles.length || inviteStatus
                                                            ? "No matching invitations."
                                                            : "No invitations yet.",
                                                    )}
                                                </TableStateCell>
                                            </tr>
                                        )
                                    )}
                                    {inviteView.rows.map((invite) => (
                                        <tr key={invite.id}>
                                            <MemberTextCell kind="id" value={invite.id} />
                                            <MemberTextCell kind="email" value={invite.email} />
                                            <td>{tx(invite.role)}</td>
                                            <td>
                                                <StatusTag tone={invitationStatusTones[invite.status]}>
                                                    {tx(invite.status)}
                                                </StatusTag>
                                            </td>
                                            <td>
                                                <time dateTime={invite.createdAt}>
                                                    {workspaceTimestamp(invite.createdAt)}
                                                </time>
                                            </td>
                                            <td>
                                                <time dateTime={invite.expiresAt}>
                                                    {workspaceTimestamp(invite.expiresAt)}
                                                </time>
                                            </td>
                                            <TableActionCell className="vq-workspace-invitation-actions-column">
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
                                                            >
                                                                <use href={`${icons}#revoke`} />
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
                                                        {tx("Revoke invitation warning", { email: invite.email })}
                                                    </ConfirmDialog>
                                                )}
                                            </TableActionCell>
                                        </tr>
                                    ))}
                                </TableBody>
                            </Table>
                        </TableViewport>
                    </DataTable>
                </SettingsPanel>
            )}
        </div>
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
                        <Checkbox checked={newAccount} onChange={(e) => setNewAccount(e.target.checked)} />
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
                                    autoComplete="current-password"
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
