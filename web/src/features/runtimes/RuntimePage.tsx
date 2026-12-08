import { PageLoading } from "../../components/PageLoading";
import { Spinner } from "../../components/Spinner";
import { StatusTag } from "../../components/StatusTag";
import { RowActions, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { IconButton } from "../../components/Button";
import { hasWorkspacePermission } from "../workspaces/workspace-access";
import { useCollectionPage, CollectionControls } from "../../components/collection-page";
/**
 * Runtime management page: under the selected Workspace it lists devices, approves enrollment, configures
 * authorization/trust, and manages service account tokens. Offline Agent heartbeat status is display-only.
 * Data flows through runtimeApi and workspaceApi.workspaces; switching spaces clears local form state.
 */

import { tx, useAppLocale } from "../../i18n/locale";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { FormDialog } from "../../components/FormDialog";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { DetailTable } from "../../components/DetailTable";
import { nonBlankTextPattern } from "../../components/inline-form-validation";
import { Navigate } from "react-router-dom";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { workspaceApi, type Workspace } from "../workspaces/adapters";
import { runtimeApi, type Runtime } from "./adapters";
import { Auth } from "../accounts/auth-context";
import { Button, Field, Select, SelectItem, type ButtonProps } from "../../components";
import { Notice, Panel, useAction } from "../../components/ui";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import icons from "../../styles/admin-icons.svg?no-inline";
import "./runtimes.css";

type DeviceForm = "access" | "credential-delivery";

/**
 * Hands the space confirmed by the top-bar directory to the device and service-account panels; permission checks
 * and device trust operations continue to use the current workspace identity.
 */
export function RuntimePage({ form }: { form?: DeviceForm } = {}) {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    if (!user) return <Navigate to="/login" />;
    return (
        <Panel title={tx("Runtimes")}>
            <WorkspaceStatus />
            {form !== "credential-delivery" && (
                <p>{tx("Register a device and choose who may use it. Registration alone does not start a worker.")}</p>
            )}
            {workspace && <RuntimeWorkspace key={user.id + workspace.id} workspace={workspace} form={form} />}
        </Panel>
    );
}

function RuntimeWorkspace({ workspace, form }: { workspace: Workspace; form?: DeviceForm }) {
    useAppLocale();
    const { signal } = useWorkspace(),
        client = useQueryClient(),
        a = useAction();
    const [tab, setTab] = useState<"devices" | "approval" | "accounts">("devices");
    const [approvalOpen, setApprovalOpen] = useState(false);
    const [code, setCode] = useState(""),
        [preview, setPreview] = useState<Awaited<ReturnType<typeof runtimeApi.inspect>> | null>(null),
        [sharing, setSharing] = useState("private"),
        [users, setUsers] = useState<string[]>([]),
        [membersRequired, setMembersRequired] = useState(false);
    const inspectGeneration = useRef(0);
    const sharingId = useId();
    const runtimes = useCollectionPage({
        queryKey: ["workspace", workspace.id, "runtimes"],
        queryFn: ({ pageParam, signal }) => runtimeApi.list(workspace.id, pageParam, signal),
    });
    const refresh = () => client.invalidateQueries({ queryKey: ["workspace", workspace.id] });
    const writable = !workspace.archived && hasWorkspacePermission(workspace, "execute");
    const approval = (
        <section aria-label={tx("Approve device")}>
            {form && <h2>{tx("Approve a device")}</h2>}
            <p>
                {tx(
                    "Run VeriQ login on your device, then enter its approval code. Confirm that you recogniz" +
                        "e the device before approving.",
                )}
            </p>
            <form
                onSubmit={(e) => {
                    e.preventDefault();
                    setPreview(null);
                    const generation = ++inspectGeneration.current;
                    void a.submit(
                        async () => {
                            // The user may keep editing the enrollment code during inspection, so even a
                            // successful stale request must not restore an already-cleared preview or approval entry;
                            // space switching is still cancelled by the existing signal and does not change the
                            // platform approval and permission protocol.
                            try {
                                const candidate = await runtimeApi.inspect(code, signal);
                                if (!signal?.aborted && generation === inspectGeneration.current) setPreview(candidate);
                            } catch (error) {
                                if (!signal?.aborted && generation === inspectGeneration.current) throw error;
                            }
                        },
                        { waitingFrom: (e.nativeEvent as SubmitEvent).submitter, signal, dismissible: false },
                    );
                }}
            >
                <Field label={tx("Approval code")} hint={tx("Enter the twelve characters from the device.")} required>
                    <input
                        value={code}
                        pattern="[A-Z2-7]{12}"
                        required
                        maxLength={12}
                        onChange={(e) => {
                            inspectGeneration.current += 1;
                            setCode(e.target.value.toUpperCase());
                            setPreview(null);
                            setMembersRequired(false);
                        }}
                        autoComplete="off"
                    />
                </Field>
                <Button type="submit" tone="primary" size="regular" disabled={a.busy}>
                    {tx("Inspect device")}
                </Button>
            </form>
            {preview && (
                <form
                    onSubmit={(e) => {
                        e.preventDefault();
                        if (sharing === "members" && !users.length) {
                            setMembersRequired(true);
                            return;
                        }
                        void a.submit(
                            async (complete) => {
                                await runtimeApi.approve(
                                    preview.id,
                                    {
                                        userCode: code,
                                        workspaceId: workspace.id,
                                        private: sharing === "private",
                                        sharedWithUserIds: sharing === "members" ? users : [],
                                    },
                                    signal,
                                );
                                setPreview(null);
                                setCode("");
                                complete("Device approved. Return to the device to finish registration.", () => {
                                    if (!signal?.aborted) setApprovalOpen(false);
                                });
                                await refresh();
                            },
                            { waitingFrom: (e.nativeEvent as SubmitEvent).submitter, signal, dismissible: false },
                        );
                    }}
                >
                    <h3>{preview.name}</h3>
                    <p>
                        {tx("Reported: ")}
                        {preview.capabilities.os} / {preview.capabilities.arch}
                        {tx("; engine ")}
                        {preview.capabilities.engineVersion}
                        {tx("; browsers")} {preview.capabilities.browsers.join(", ") || tx("none")}
                    </p>
                    <Field
                        label={tx("Sharing")}
                        htmlFor={sharingId}
                        hint={tx("Choose who may run tests on this device.")}
                        required
                    >
                        <Select
                            id={sharingId}
                            appearance="default-dropdown"
                            value={sharing}
                            onValueChange={(value) => {
                                setSharing(value);
                                setMembersRequired(false);
                            }}
                            required
                        >
                            <SelectItem value="private">{tx("Private — only me")}</SelectItem>
                            <SelectItem value="workspace">{tx("Share with this Workspace")}</SelectItem>
                            <SelectItem value="members">{tx("Share with selected members")}</SelectItem>
                        </Select>
                    </Field>
                    {sharing === "members" && (
                        <MemberShares
                            ws={workspace.id}
                            selected={users}
                            onChange={setUsers}
                            required
                            invalid={membersRequired}
                            onFocus={() => setMembersRequired(false)}
                        />
                    )}
                    <Button type="submit" tone="primary" size="regular" disabled={a.busy}>
                        {tx("Approve device")}
                    </Button>
                </form>
            )}
            <Notice error={a.error} />
        </section>
    );
    const runtimeRows = (runtimes.data?.items ?? []).map((runtime) => (
        <RuntimeEntry
            key={runtime.id}
            runtime={runtime}
            refresh={refresh}
            accessControls={form !== "credential-delivery"}
            direct={!!form}
            writable={writable}
            archived={workspace.archived}
            canDeliver={
                form !== "access" && !workspace.archived && hasWorkspacePermission(workspace, "manage_environment")
            }
        />
    ));
    const empty = tx(
        runtimes.view.search.trim() ? "No matching devices." : "No registered Runtimes in this Workspace.",
    );
    return (
        <div className="vq-runtime-workspace">
            {!form && <PageLoading pending={runtimes.isPending} initialOnly />}
            {!form && (
                <SettingsTabList
                    tabs={[
                        { id: "devices" as const, label: tx("Registered devices") },
                        ...(writable ? [{ id: "approval" as const, label: tx("Approve device") }] : []),
                        ...(hasWorkspacePermission(workspace, "manage_workspace")
                            ? [{ id: "accounts" as const, label: tx("Deployment service accounts") }]
                            : []),
                    ]}
                    selected={tab}
                    prefix="device-management"
                    activate={setTab}
                    label={tx("Runtimes")}
                    className="vq-settings-tabs"
                />
            )}
            {form !== "credential-delivery" &&
                writable &&
                (form ? (
                    approval
                ) : (
                    <>
                        <SettingsPanel tab="approval" selected={tab} prefix="device-management">
                            <section className="vq-runtime-section">
                                <h2>{tx("Approve a device")}</h2>
                                <p>
                                    {tx(
                                        "Run VeriQ login on your device, then enter its approval code. " +
                                            "Confirm that you recognize the device before approving.",
                                    )}
                                </p>
                                <Button size="regular" onClick={() => setApprovalOpen(true)}>
                                    {tx("Approve device")}
                                </Button>
                            </section>
                        </SettingsPanel>
                        <FormDialog
                            open={approvalOpen}
                            onOpenChange={setApprovalOpen}
                            title={tx("Approve a device")}
                            busy={a.busy}
                        >
                            <div className="vq-runtime-workspace">{approval}</div>
                        </FormDialog>
                    </>
                ))}
            <DeviceListPanel direct={!!form} selected={tab}>
                <header className="vq-runtime-toolbar">
                    <h2>{tx("Registered devices")}</h2>
                    <Button tone="secondary" onClick={() => void runtimes.refetch()}>
                        {tx("Refresh devices")}
                    </Button>
                </header>
                {runtimes.error && <Notice error={runtimes.error.message} />}
                {form ? (
                    <>
                        {runtimes.isPending && <Spinner label={tx("Loading devices…")} size="compact" />}
                        {runtimes.isSuccess && !runtimeRows.length && <p>{empty}</p>}
                        {runtimeRows}
                        <CollectionControls
                            label={tx("Load more devices")}
                            view={runtimes.view}
                            busy={runtimes.isFetching}
                        />
                    </>
                ) : (
                    <DataTable
                        label={tx("Registered devices")}
                        view={{ ...runtimes.view, rows: runtimes.data?.items ?? [] }}
                        searchLabel={tx("Search devices")}
                        busy={runtimes.isFetching}
                        beforeDownload={
                            <Button size="regular" tone="secondary" onClick={() => runtimes.view.setSearch("")}>
                                {tx("Table show all")}
                            </Button>
                        }
                    >
                        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keep independent horizontal scroll. */}
                        <TableViewport as="section" tabIndex={0} aria-label={tx("Registered devices")}>
                            <Table className="vq-runtime-devices-table" aria-label={tx("Registered devices")}>
                                <thead>
                                    <tr>
                                        <th scope="col">{tx("Name")}</th>
                                        <th scope="col">{tx("Device location")}</th>
                                        <th scope="col">{tx("Device owner type")}</th>
                                        <th scope="col">{tx("Status")}</th>
                                        <th scope="col">{tx("Current trust")}</th>
                                        <TableActionHeader scope="col" className="vq-runtime-row-actions" />
                                    </tr>
                                </thead>
                                <TableBody
                                    columns={6}
                                    loading={runtimes.isFetching && !runtimeRows.length}
                                    loadingLabel={tx("Loading devices…")}
                                >
                                    {runtimes.isSuccess && !runtimeRows.length && (
                                        <tr>
                                            <TableStateCell colSpan={6}>{empty}</TableStateCell>
                                        </tr>
                                    )}
                                    {runtimeRows}
                                </TableBody>
                            </Table>
                        </TableViewport>
                    </DataTable>
                )}
            </DeviceListPanel>
            {!form && hasWorkspacePermission(workspace, "manage_workspace") && (
                <SettingsPanel tab="accounts" selected={tab} prefix="device-management">
                    <ServiceAccounts workspace={workspace} />
                </SettingsPanel>
            )}
        </div>
    );
}

function MemberShares({
    ws,
    selected,
    onChange,
    required = false,
    invalid,
    onFocus,
}: {
    ws: string;
    selected: string[];
    onChange: (users: string[]) => void;
    required?: boolean;
    invalid?: boolean;
    onFocus?: () => void;
}) {
    useAppLocale();
    const hintId = useId();
    const members = useCollectionPage({
        queryKey: ["workspace", ws, "runtime-share-members"],
        queryFn: ({ pageParam, signal }) =>
            workspaceApi.members(ws, { ...pageParam, active: true, userDisabled: false }, signal),
    });
    const rows = members.data?.items ?? [];
    const shown = new Set(rows.map(({ userId }) => userId));
    const missing = [...new Set(selected)].filter((id) => !shown.has(id));
    // Out-of-page authorizations are back-read precisely by member ID; a successful empty page keeps the removable
    // entry, avoiding mistaking a failed request for a disabled member.
    const details = useQueries({
        queries: missing.map((userId) => ({
            queryKey: ["workspace", ws, "share-member", userId],
            queryFn: async ({ signal }: { signal: AbortSignal }) =>
                (await workspaceApi.members(ws, { userId, active: true, userDisabled: false, size: 1 }, signal))
                    .items[0] ?? null,
            retry: false,
        })),
    });
    const choices = [...rows, ...details.flatMap(({ isSuccess, data }) => (isSuccess && data ? [data] : []))];
    return (
        <fieldset
            aria-describedby={required ? hintId : undefined}
            aria-invalid={invalid || undefined}
            onFocus={onFocus}
            className="vq-runtime-members"
        >
            <legend>
                {required && (
                    <span className="vq-field-required" aria-hidden="true">
                        *{" "}
                    </span>
                )}
                {tx("Members allowed to use this device")}
            </legend>
            {members.isPending && <Spinner label={tx("Loading members…")} size="compact" />}
            {members.error && <Notice error={members.error.message} />}
            {choices.map((m) => (
                <label className="check" key={m.userId}>
                    <input
                        type="checkbox"
                        checked={selected.includes(m.userId)}
                        onChange={(e) =>
                            onChange(
                                e.target.checked ? [...selected, m.userId] : selected.filter((id) => id !== m.userId),
                            )
                        }
                    />
                    {m.displayName} ({m.email})
                </label>
            ))}
            {missing.map((id, index) =>
                details[index]?.isSuccess && details[index].data === null ? (
                    <label className="check" key={id}>
                        <input type="checkbox" checked onChange={() => onChange(selected.filter((v) => v !== id))} />
                        {tx("Unavailable member ({id})", { id })}
                    </label>
                ) : null,
            )}
            <CollectionControls label={tx("Load more members")} view={members.view} busy={members.isFetching} />
            {required && <small id={hintId}>{tx("Select at least one member.")}</small>}
        </fieldset>
    );
}

function RuntimeEntry({
    runtime,
    refresh,
    writable,
    archived,
    canDeliver,
    accessControls,
    direct,
}: {
    runtime: Runtime;
    refresh: () => Promise<unknown>;
    writable: boolean;
    archived: boolean;
    canDeliver: boolean;
    accessControls: boolean;
    direct: boolean;
}) {
    useAppLocale();
    const { user } = useContext(Auth),
        { signal } = useWorkspace(),
        a = useAction();
    const trustId = useId();
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [detailsOpen, setDetailsOpen] = useState(false);
    const controlsAvailable =
        (accessControls && runtime.canManage && writable) ||
        (accessControls &&
            user?.systemAdmin &&
            !archived &&
            (runtime.sharedWithWorkspace || runtime.sharedWithUserIds.length > 0)) ||
        (canDeliver && (runtime.sharedWithWorkspace || runtime.sharedWithUserIds.length > 0));
    const [shared, setShared] = useState(runtime.sharedWithWorkspace),
        [users, setUsers] = useState(runtime.sharedWithUserIds),
        [trust, setTrust] = useState<"MANAGED" | "USER_REGISTERED">(
            runtime.trustStatus === "MANAGED" ? "MANAGED" : "USER_REGISTERED",
        ),
        [delivery, setDelivery] = useState(runtime.allowCredentialDelivery);
    useEffect(() => {
        setShared(runtime.sharedWithWorkspace);
        setUsers(runtime.sharedWithUserIds);
        setTrust(runtime.trustStatus === "MANAGED" ? "MANAGED" : "USER_REGISTERED");
        setDelivery(runtime.allowCredentialDelivery);
    }, [runtime]);
    const controls = (
        <div className="vq-runtime-controls">
            {accessControls && runtime.canManage && writable && runtime.status !== "REVOKED" && (
                <>
                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            void a.submit(
                                async (complete) => {
                                    await runtimeApi.grants(
                                        runtime.workspaceId,
                                        runtime.id,
                                        {
                                            workspaceId: runtime.workspaceId,
                                            userIds: users,
                                            sharedWithWorkspace: shared,
                                        },
                                        signal,
                                    );
                                    complete("Sharing updated. Trust approval has been reset.");
                                    await refresh();
                                },
                                { waitingFrom: (e.nativeEvent as SubmitEvent).submitter, signal, dismissible: false },
                            );
                        }}
                    >
                        <label className="check">
                            <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
                            {tx("Share with the Workspace")}
                        </label>
                        <MemberShares ws={runtime.workspaceId} selected={users} onChange={setUsers} />
                        <Button type="submit" size="regular" tone="primary" disabled={a.busy}>
                            {tx("Save sharing")}
                        </Button>
                    </form>
                    <ConfirmDialog
                        title="Revoke device"
                        trigger="Revoke device"
                        confirmLabel={tx("Revoke device")}
                        confirmClassName="vq-btn-danger vq-runtime-confirm"
                        disabled={a.busy}
                        confirmAfterClose
                        onConfirm={(trigger) => {
                            if (!trigger || signal?.aborted) return;
                            void a.submit(
                                async (complete) => {
                                    await runtimeApi.revoke(runtime.workspaceId, runtime.id, signal);
                                    complete("Runtime revoked. New device operations are denied.");
                                    await refresh();
                                },
                                { waitingFrom: trigger, signal },
                            );
                        }}
                    >
                        {tx("Revoked devices can no longer authenticate or run tests.")}
                    </ConfirmDialog>
                </>
            )}
            {accessControls &&
                user?.systemAdmin &&
                !archived &&
                runtime.status !== "REVOKED" &&
                (runtime.sharedWithWorkspace || runtime.sharedWithUserIds.length > 0) && (
                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            void a.submit(
                                async (complete) => {
                                    await runtimeApi.trust(
                                        runtime.workspaceId,
                                        runtime.id,
                                        { trustStatus: trust, allowCredentialDelivery: false },
                                        signal,
                                    );
                                    complete("Current trust updated.");
                                    await refresh();
                                },
                                { waitingFrom: (e.nativeEvent as SubmitEvent).submitter, signal, dismissible: false },
                            );
                        }}
                    >
                        <Field
                            label={tx("Current trust")}
                            htmlFor={trustId}
                            hint={tx("Changing hardware trust clears approval for credential delivery.")}
                            required
                        >
                            <Select
                                id={trustId}
                                appearance="default-dropdown"
                                value={trust}
                                onValueChange={(next) => {
                                    if (next !== "MANAGED" && next !== "USER_REGISTERED") return;
                                    setTrust(next);
                                    if (next !== "MANAGED") setDelivery(false);
                                }}
                                required
                            >
                                <SelectItem value="USER_REGISTERED">{tx("User registered")}</SelectItem>
                                <SelectItem value="MANAGED">{tx("Managed")}</SelectItem>
                            </Select>
                        </Field>
                        <Button type="submit" size="regular" tone="primary" disabled={a.busy}>
                            {tx("Save trust")}
                        </Button>
                    </form>
                )}
            {canDeliver &&
                runtime.status !== "REVOKED" &&
                (runtime.sharedWithWorkspace || runtime.sharedWithUserIds.length > 0) && (
                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            void a.submit(
                                async (complete) => {
                                    await runtimeApi.delivery(runtime.workspaceId, runtime.id, delivery, signal);
                                    complete("Workspace credential delivery updated.");
                                    await refresh();
                                },
                                { waitingFrom: (e.nativeEvent as SubmitEvent).submitter, signal, dismissible: false },
                            );
                        }}
                    >
                        <h4>{tx("Workspace credential delivery")}</h4>
                        <p>
                            {tx(
                                "Workspace owners and administrators may approve delivery after hardware trust is ma" +
                                    "naged. Updating hardware trust clears this approval.",
                            )}
                        </p>
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={delivery}
                                disabled={runtime.trustStatus !== "MANAGED"}
                                onChange={(e) => setDelivery(e.target.checked)}
                            />
                            {tx("Allow platform credential delivery")}
                        </label>
                        <Button
                            type="submit"
                            size="regular"
                            tone="primary"
                            disabled={a.busy || runtime.trustStatus !== "MANAGED"}
                        >
                            {tx("Save credential delivery")}
                        </Button>
                    </form>
                )}
            <Notice error={a.error} />
        </div>
    );
    const location = tx(`Device location: ${runtime.location}`);
    const owner = runtime.ownerType === "USER" ? tx("Personal device") : tx("Service account device");
    const status = tx(`Device status: ${runtime.status}`);
    const currentTrust = tx(`Trust: ${runtime.trustStatus}`);
    const sharing = runtime.sharedWithWorkspace
        ? tx("Shared with Workspace")
        : runtime.sharedWithUserIds.length
          ? tx("Shared with selected members")
          : tx("Private");
    const details = (
        <DetailTable
            label={tx("Device details")}
            fields={[
                { label: tx("Device location"), value: location },
                { label: tx("Device owner type"), value: owner },
                { label: tx("Status"), value: status },
                { label: tx("Current trust"), value: currentTrust },
                { label: tx("Sharing"), value: sharing },
                {
                    label: tx("Workspace credential delivery"),
                    value: runtime.allowCredentialDelivery ? tx("Enabled") : tx("Disabled"),
                },
                {
                    label: tx("Operating system and architecture"),
                    value: `${runtime.capabilities.os} / ${runtime.capabilities.arch}`,
                },
                { label: tx("Reported engine version"), value: runtime.capabilities.engineVersion },
                {
                    label: tx("Reported browsers"),
                    value: runtime.capabilities.browsers.join(", ") || tx("no browsers"),
                },
            ]}
        />
    );
    if (direct) {
        return (
            <article>
                <h3>{runtime.name}</h3>
                {details}
                {controls}
            </article>
        );
    }
    return (
        <tr>
            <td className="vq-runtime-name">{runtime.name}</td>
            <td>{location}</td>
            <td>{owner}</td>
            <td>
                <StatusTag tone={runtimeStatusTones[runtime.status]}>{status}</StatusTag>
            </td>
            <td>{currentTrust}</td>
            <TableActionCell className="vq-runtime-row-actions">
                <RowActions>
                    <RuntimeRowButton
                        icon="view"
                        label={tx("View device details")}
                        onClick={() => setDetailsOpen(true)}
                    />
                    <FormDialog open={detailsOpen} onOpenChange={setDetailsOpen} title={runtime.name}>
                        {details}
                    </FormDialog>
                    {controlsAvailable && runtime.status !== "REVOKED" && (
                        <>
                            <RuntimeRowButton
                                icon="settings"
                                label={tx("Manage device")}
                                onClick={() => setSettingsOpen(true)}
                            />
                            <FormDialog
                                open={settingsOpen}
                                onOpenChange={setSettingsOpen}
                                title={runtime.name}
                                description={tx("Manage device")}
                                busy={a.busy}
                            >
                                <div className="vq-runtime-workspace">{controls}</div>
                            </FormDialog>
                        </>
                    )}
                </RowActions>
            </TableActionCell>
        </tr>
    );
}

const runtimeStatusTones = { PENDING: "warning", ONLINE: "success", OFFLINE: "neutral", REVOKED: "danger" } as const;

function RuntimeRowButton({ icon, label, ...button }: ButtonProps & { icon: string; label: string }) {
    return (
        <IconButton tone="secondary" {...button} aria-label={label} tooltip={label}>
            <svg aria-hidden="true" width="16" height="16">
                <use href={`${icons}#${icon}`} />
            </svg>
        </IconButton>
    );
}

function ServiceAccounts({ workspace }: { workspace: Workspace }) {
    useAppLocale();
    const { signal } = useWorkspace(),
        a = useAction();
    const [token, setToken] = useState("");
    const [createOpen, setCreateOpen] = useState(false);
    const [name, setName] = useState("");
    const accounts = useCollectionPage({
        queryKey: ["workspace", workspace.id, "service-accounts"],
        queryFn: ({ pageParam, signal }) => runtimeApi.accounts(workspace.id, pageParam, signal),
    });
    return (
        <section>
            <h2>{tx("Deployment service accounts")}</h2>
            <p>
                {tx(
                    "Use a one-time registration token with VeriQ enroll-service. Registration does not grant manage" +
                        "d trust.",
                )}
            </p>
            {!workspace.archived && (
                <>
                    <Button size="regular" disabled={a.busy} onClick={() => setCreateOpen(true)}>
                        {tx("Create service account")}
                    </Button>
                    <FormDialog
                        open={createOpen}
                        onOpenChange={setCreateOpen}
                        title={tx("Create service account")}
                        busy={a.busy}
                    >
                        <form
                            className="vq-runtime-create-form"
                            onSubmit={(e) => {
                                e.preventDefault();
                                void a.submit(
                                    async (complete) => {
                                        await runtimeApi.createAccount(workspace.id, name, signal);
                                        complete("Service account created.", () => {
                                            if (!signal?.aborted) {
                                                setCreateOpen(false);
                                                setName("");
                                            }
                                        });
                                        await accounts.refetch();
                                    },
                                    {
                                        waitingFrom: (e.nativeEvent as SubmitEvent).submitter,
                                        signal,
                                        dismissible: false,
                                    },
                                );
                            }}
                        >
                            <Field
                                label={tx("Name")}
                                hint={tx("Use a name that identifies the deployment account.")}
                                required
                            >
                                <input
                                    name="name"
                                    required
                                    maxLength={160}
                                    pattern={nonBlankTextPattern(160)}
                                    value={name}
                                    onChange={(event) => setName(event.target.value)}
                                />
                            </Field>
                            <Button type="submit" size="regular" tone="primary" disabled={a.busy}>
                                {tx("Create service account")}
                            </Button>
                        </form>
                    </FormDialog>
                </>
            )}
            {accounts.error && <Notice error={accounts.error.message} />}
            <DataTable
                label={tx("Deployment service accounts")}
                view={{ ...accounts.view, rows: accounts.data?.items ?? [] }}
                searchLabel={tx("Search deployment accounts")}
                busy={accounts.isFetching}
                beforeDownload={
                    <Button size="regular" tone="secondary" onClick={() => accounts.view.setSearch("")}>
                        {tx("Table show all")}
                    </Button>
                }
            >
                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keep independent horizontal scroll. */}
                <TableViewport as="section" tabIndex={0} aria-label={tx("Deployment service accounts")}>
                    <Table className="vq-runtime-accounts-table" aria-label={tx("Deployment service accounts")}>
                        <thead>
                            <tr>
                                <th scope="col">{tx("Name")}</th>
                                <th scope="col">{tx("Status")}</th>
                                {!workspace.archived && (
                                    <TableActionHeader scope="col" className="vq-runtime-row-actions" />
                                )}
                            </tr>
                        </thead>
                        <TableBody
                            columns={workspace.archived ? 2 : 3}
                            loading={accounts.isFetching && !accounts.data?.items.length}
                            loadingLabel={tx("Loading service accounts…")}
                        >
                            {accounts.isSuccess && !accounts.data.items.length && (
                                <tr>
                                    <TableStateCell colSpan={workspace.archived ? 2 : 3}>
                                        {tx(
                                            accounts.view.search.trim()
                                                ? "No matching deployment accounts."
                                                : "No deployment service accounts.",
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                            {accounts.data?.items.map((account) => (
                                <tr key={account.id}>
                                    <td className="vq-runtime-name">{account.name}</td>
                                    <td>
                                        <StatusTag tone={account.disabled ? "neutral" : "success"}>
                                            {tx(account.disabled ? "Disabled" : "Enabled")}
                                        </StatusTag>
                                    </td>
                                    {!workspace.archived && (
                                        <TableActionCell className="vq-runtime-row-actions">
                                            <RowActions>
                                                {!account.disabled && (
                                                    <>
                                                        <RuntimeRowButton
                                                            icon="log-in"
                                                            label={tx("Issue enrollment token")}
                                                            disabled={a.busy}
                                                            onClick={(event) =>
                                                                void a.submit(
                                                                    async (complete) => {
                                                                        const result = await runtimeApi.issueToken(
                                                                            workspace.id,
                                                                            account.id,
                                                                            signal,
                                                                        );
                                                                        if (!signal?.aborted)
                                                                            complete("Enrollment token issued", () => {
                                                                                if (!signal?.aborted)
                                                                                    setToken(result.token);
                                                                            });
                                                                    },
                                                                    {
                                                                        waitingFrom: event.currentTarget,
                                                                        signal,
                                                                        dismissible: false,
                                                                    },
                                                                )
                                                            }
                                                        />
                                                        <ConfirmDialog
                                                            title="Disable service account"
                                                            trigger="Disable service account"
                                                            confirmLabel={tx("Disable service account")}
                                                            triggerClassName="vq-icon-button"
                                                            triggerIcon={
                                                                <svg aria-hidden="true" width="16" height="16">
                                                                    <use href={`${icons}#revoke`} />
                                                                </svg>
                                                            }
                                                            confirmClassName="vq-btn-danger vq-runtime-confirm"
                                                            disabled={a.busy}
                                                            confirmAfterClose
                                                            onConfirm={(trigger) => {
                                                                if (!trigger || signal?.aborted) return;
                                                                void a.submit(
                                                                    async (complete) => {
                                                                        await runtimeApi.disableAccount(
                                                                            workspace.id,
                                                                            account.id,
                                                                            signal,
                                                                        );
                                                                        setToken("");
                                                                        complete(
                                                                            "Service account disabled; its devices " +
                                                                                "can no longer authenticate.",
                                                                        );
                                                                        await accounts.refetch();
                                                                    },
                                                                    { waitingFrom: trigger, signal },
                                                                );
                                                            }}
                                                        >
                                                            {tx(
                                                                "Devices registered to this account " +
                                                                    "can no longer authenticate after disabling it.",
                                                            )}
                                                        </ConfirmDialog>
                                                    </>
                                                )}
                                            </RowActions>
                                        </TableActionCell>
                                    )}
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            <FormDialog
                open={!!token}
                onOpenChange={(open) => {
                    if (!open) setToken("");
                }}
                title={tx("Enrollment token issued")}
                description={tx("Expires in ten minutes. Pass through standard input, never a command argument.")}
            >
                <Field label={tx("One-time enrollment token")}>
                    <input readOnly value={token} autoComplete="off" />
                </Field>
                <Button size="regular" tone="secondary" onClick={() => setToken("")}>
                    {tx("Dismiss token")}
                </Button>
            </FormDialog>
            <Notice error={a.error} />
        </section>
    );
}

function DeviceListPanel({ direct, selected, children }: { direct: boolean; selected: string; children: ReactNode }) {
    return direct ? (
        children
    ) : (
        <SettingsPanel tab="devices" selected={selected} prefix="device-management">
            {children}
        </SettingsPanel>
    );
}
