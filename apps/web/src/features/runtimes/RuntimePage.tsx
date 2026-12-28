import { usesHostTransport } from "../../transport/api";
import { RuntimeRadioField } from "./RuntimeRadioField";
import { BrowserMode } from "./BrowserMode";
import { DeviceQuota } from "./DeviceQuota";
import { OneTimeTokenField } from "../../components/OneTimeTokenField";
import { Checkbox, Radio, DialogActions } from "@veriq/ui";
import { PageLoading } from "../../components/PageLoading";
import { ErrorState, requestErrorMessage } from "../../components/ErrorState";
import { Spinner } from "../../components/Spinner";
import { StatusTag } from "../../components/StatusTag";
import { RowActions, RowActionSlot, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { IconButton } from "../../components/Button";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspaces/workspace-access";
import { useCollectionPage, CollectionControls } from "../../components/collection-page";
/**
 * Runtime management page: under the selected Workspace it lists devices, approves enrollment, configures
 * authorization/trust, and manages service account tokens. Offline Agent heartbeat status is display-only.
 * Data flows through runtimeApi and workspaceApi.workspaces; switching spaces clears local form state.
 */

import { tx, useAppLocale } from "../../i18n/locale";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { FormDialog } from "../../components/FormDialog";
import { Sheet } from "../../components/Sheet";
import { TableFilters } from "../../components/TableFilters";
import { Tooltip } from "../../components/Tooltip";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { DetailTable } from "../../components/DetailTable";
import { nonBlankTextPattern } from "../../components/inline-form-validation";
import { Navigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { workspaceApi, type Workspace } from "../workspaces/adapters";
import { runtimeApi, serviceMetadataExport, type Runtime } from "./adapters";
import { MemberShares } from "./MemberShares";
import { Auth } from "../accounts/auth-context";
import { Button, Field, Input, Select, SelectItem, type ButtonProps } from "../../components";
import { Notice, Panel, useAction } from "../../components/ui";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import icons from "../../styles/admin-icons.svg?no-inline";
import "./runtimes.css";

type DeviceForm = "access" | "credential-delivery";
type DeviceSetting = "sharing" | "trust" | "delivery";
// Derive the filter choices from the complete status map. Pending registrations
// exist between approval and redemption, before a device can report connectivity.
const runtimeStatusTones = {
    PENDING: "warning",
    ONLINE: "success",
    OFFLINE: "neutral",
    REVOKED: "danger",
} as const satisfies Record<Runtime["status"], string>;
const deviceStatuses = Object.keys(runtimeStatusTones) as Runtime["status"][];
const addIcon = (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
        <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
);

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
        <Panel title={tx("Runtimes")} hideTitle={!form}>
            <WorkspaceStatus inline={!!form} />
            {workspace && <RuntimeWorkspace key={user.id + workspace.id} workspace={workspace} form={form} />}
        </Panel>
    );
}

function RuntimeWorkspace({ workspace, form }: { workspace: Workspace; form?: DeviceForm }) {
    const timestamp = useTableTimestamp();
    const { signal } = useWorkspace(),
        client = useQueryClient(),
        a = useAction();
    const [tab, setTab] = useState<"devices" | "accounts">("devices");
    const [approvalOpen, setApprovalOpen] = useState(false);
    const [approvalReadError, setApprovalReadError] = useState<Error>();
    const [editingDevice, setEditingDevice] = useState<string>();
    const deviceList = useRef<HTMLDivElement>(null);
    const [excludeStatus, setExcludeStatus] = useState<(typeof deviceStatuses)[number]>();
    const [code, setCode] = useState(""),
        [preview, setPreview] = useState<Awaited<ReturnType<typeof runtimeApi.inspect>> | null>(null),
        [sharing, setSharing] = useState("private"),
        [users, setUsers] = useState<string[]>([]),
        [membersRequired, setMembersRequired] = useState(false);
    const inspectGeneration = useRef(0);
    const sharingId = useId();
    const includeRevoked = usesHostTransport() ? undefined : true;
    const runtimes = useCollectionPage({
        sorting: {
            table: "runtimes",
            fields: {
                trust: tx("Current trust"),
                sharing: tx("Sharing"),
                lastSeenAt: tx("Last seen"),
                createdAt: tx("Created"),
            },
        },
        queryKey: ["workspace", workspace.id, "runtimes", excludeStatus, includeRevoked],
        queryFn: ({ pageParam, signal: querySignal }) =>
            runtimeApi.list(
                workspace.id,
                { ...pageParam, excludeStatus, includeRevoked },
                signal ? AbortSignal.any([signal, querySignal]) : querySignal,
            ),
    });
    const refresh = () => client.invalidateQueries({ queryKey: ["workspace", workspace.id] }, { throwOnError: true });
    const { user } = useContext(Auth);
    const canManageEnvironment = !workspace.archived && hasWorkspacePermission(workspace, "manage_environment");
    const canEdit = !workspace.archived && hasWorkspacePermission(workspace, "edit");
    // An inspection code may stay on screen while another administrator retires the workspace
    // or changes the role policy. Recheck this exact scope for the lifetime of the preview.
    const approvalScope = useQuery({
        queryKey: ["workspace", workspace.id, "device-approval", user?.id, preview?.id],
        enabled: !!preview && canManageEnvironment,
        gcTime: 0,
        retry: false,
        refetchInterval: 5000,
        queryFn: ({ signal }) => workspaceApi.workspace(workspace.id, signal),
    });
    // A failed authority refresh leaves no reliable approval scope. Clearing the preview
    // also invalidates any inspection still awaiting a response for the old code.
    const lostScope =
        approvalScope.isError ||
        (approvalScope.data &&
            (approvalScope.data.id !== workspace.id ||
                approvalScope.data.archived ||
                !hasWorkspacePermission(approvalScope.data, "manage_environment")));
    const canApprove = canManageEnvironment && !lostScope && form !== "credential-delivery";
    // A sharing choice belongs only to the inspected code and the current approval session.
    const resetApproval = useCallback((nextCode = "") => {
        inspectGeneration.current += 1;
        setCode(nextCode);
        setPreview(null);
        setSharing("private");
        setUsers([]);
        setMembersRequired(false);
    }, []);
    useEffect(() => {
        if (!canApprove) {
            if (lostScope) {
                void client.invalidateQueries({ queryKey: ["workspaces", user?.id] });
                void client.invalidateQueries({ queryKey: ["directory-entry", user?.id, workspace.id] });
            }
            setApprovalOpen(false);
            resetApproval();
        } else if (!form && !approvalOpen) resetApproval();
    }, [canApprove, lostScope, form, approvalOpen, resetApproval, client, user?.id, workspace.id]);
    const approval = (
        <section className="vq-runtime-approval" aria-label={tx("Approve device")}>
            {form && <h2>{tx("Approve a device")}</h2>}
            <p>
                {tx(
                    "Run VeriQ login on your device, then enter its approval code. Confirm that you recogniz" +
                        "e the device before approving.",
                )}
            </p>
            <form
                className="vq-runtime-form"
                onSubmit={(e) => {
                    e.preventDefault();
                    if (!canApprove || a.busy) return;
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
                    <Input
                        value={code}
                        pattern="[A-Z2-7]{12}"
                        required
                        maxLength={12}
                        onChange={(e) => resetApproval(e.target.value.toUpperCase())}
                        autoComplete="off"
                    />
                </Field>
                <DialogActions>
                    {!form && !preview && (
                        <Button tone="secondary" onClick={() => setApprovalOpen(false)} disabled={a.busy}>
                            {tx("Cancel")}
                        </Button>
                    )}
                    <Button type="submit" tone="primary" size="regular" disabled={a.busy}>
                        {tx("Inspect device")}
                    </Button>
                </DialogActions>
            </form>
            {preview && (
                <form
                    className="vq-runtime-form vq-runtime-approval-preview"
                    onSubmit={(e) => {
                        e.preventDefault();
                        if (!canApprove || !approvalScope.isSuccess || a.busy || !user) return;
                        const recipients = sharing === "members" ? users.filter((id) => id !== user.id) : [];
                        if (sharing === "members" && !recipients.length) {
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
                                        sharedWithUserIds: recipients,
                                    },
                                    signal,
                                );
                                resetApproval();
                                complete("Device approved. Return to the device to finish registration.", () => {
                                    if (!signal?.aborted) setApprovalOpen(false);
                                });
                                // Only this failed read belongs to the approval receipt. A later read
                                // must not bring the stale warning back or resubmit the approval.
                                try {
                                    await refresh();
                                } catch (error) {
                                    if (!signal?.aborted && error instanceof Error) setApprovalReadError(error);
                                }
                            },
                            { waitingFrom: (e.nativeEvent as SubmitEvent).submitter, signal, dismissible: false },
                        );
                    }}
                >
                    <h3>{preview.name}</h3>
                    <DetailTable
                        label={tx("Device details")}
                        fields={[
                            {
                                label: tx("Operating system and architecture"),
                                value: `${preview.capabilities.os} / ${preview.capabilities.arch}`,
                            },
                            { label: tx("Reported engine version"), value: preview.capabilities.engineVersion },
                            {
                                label: tx("Reported browsers"),
                                value: preview.capabilities.browsers.join(", ") || tx("no browsers"),
                            },
                        ]}
                    />
                    <Field
                        label={tx("Sharing")}
                        htmlFor={sharingId}
                        hint={tx("Changing sharing clears trust and credential delivery approval.")}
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
                            protectedUserId={user?.id}
                            selected={users}
                            onChange={setUsers}
                            required
                            invalid={membersRequired}
                            onFocus={() => setMembersRequired(false)}
                        />
                    )}
                    <DialogActions>
                        {!form && (
                            <Button tone="secondary" onClick={() => setApprovalOpen(false)} disabled={a.busy}>
                                {tx("Cancel")}
                            </Button>
                        )}
                        <Button
                            type="submit"
                            tone="primary"
                            size="regular"
                            disabled={a.busy || !approvalScope.isSuccess}
                        >
                            {tx("Approve device")}
                        </Button>
                    </DialogActions>
                </form>
            )}
        </section>
    );
    const canDeliver = form !== "access" && canEdit && canManageEnvironment;
    const deviceColumns = 9;
    const devices = runtimes.isSuccess ? runtimes.data.items : [];
    const deviceView = runtimes.isError ? { ...runtimes.view, page: 1, pageCount: 1, filteredCount: 0 } : runtimes.view;
    const focusDeviceSearch = () =>
        deviceList.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
    const retryDevices = () => void runtimes.refetch();
    const failure = runtimes.error && (
        <ErrorState
            error={
                runtimes.error === approvalReadError
                    ? new Error(tx("Device approval refresh failed") + " " + requestErrorMessage(runtimes.error))
                    : runtimes.error
            }
            retry={() => {
                if (form) focusDeviceSearch();
                retryDevices();
            }}
        />
    );
    // The open settings dialog belongs to its row. Preserve only its recovery surface after a failed read.
    const recovering =
        runtimes.isError && editingDevice
            ? runtimes.data?.items.find((runtime) => runtime.id === editingDevice)
            : undefined;
    const runtimeRows = (recovering ? [recovering] : devices).map((runtime) => {
        const facts = deviceFacts(runtime, timestamp);
        const entry = (
            <RuntimeEntry
                runtime={runtime}
                details={facts.details}
                refresh={refresh}
                onEdit={setEditingDevice}
                recovery={runtimes.error && { error: runtimes.error, retry: retryDevices, close: focusDeviceSearch }}
                accessControls={form !== "credential-delivery"}
                direct={!!form}
                canEdit={canEdit}
                canDeliver={canDeliver}
                canManageEnvironment={canManageEnvironment}
            />
        );
        if (recovering)
            return (
                <tr key={runtime.id} hidden>
                    <TableActionCell key="actions">{entry}</TableActionCell>
                </tr>
            );
        if (form)
            return (
                <article key={runtime.id}>
                    <h3>{runtime.name}</h3>
                    {entry}
                </article>
            );
        return (
            <tr key={runtime.id}>
                <td>
                    <Tooltip focusable content={runtime.id} disableHoverableContent>
                        <span>{runtime.name}</span>
                    </Tooltip>
                </td>
                <td>{facts.location}</td>
                <td>{runtime.headless == null ? "" : runtime.headless ? tx("Headless") : tx("Windowed")}</td>
                <td>{facts.owner}</td>
                <td>{facts.statusTag}</td>
                <td>
                    <StatusTag tone={runtimeTrustTones[runtime.trustStatus]}>{facts.trust}</StatusTag>
                </td>
                <td>{facts.sharing}</td>
                <td>{facts.lastSeen}</td>
                <TableActionCell key="actions" className="vq-runtime-row-actions">
                    {entry}
                </TableActionCell>
            </tr>
        );
    });
    const empty = tx(
        runtimes.view.search.trim() || excludeStatus
            ? "No matching devices."
            : "No registered Runtimes in this Workspace.",
    );
    return (
        <div className="vq-runtime-workspace" ref={deviceList}>
            {!form && <PageLoading pending={runtimes.isPending} initialOnly />}
            {!form && (
                <SettingsTabList
                    tabs={[
                        { id: "devices" as const, label: tx("Registered devices"), icon: "nav-device" },
                        ...(hasWorkspacePermission(workspace, "manage_workspace")
                            ? [
                                  {
                                      id: "accounts" as const,
                                      label: tx("Deployment service accounts"),
                                      icon: "account",
                                  },
                              ]
                            : []),
                    ]}
                    selected={tab}
                    prefix="device-management"
                    activate={setTab}
                    label={tx("Runtimes")}
                    variant="icons"
                />
            )}
            {canApprove &&
                (form ? (
                    approval
                ) : (
                    <FormDialog
                        open={approvalOpen}
                        onOpenChange={setApprovalOpen}
                        title={tx("Approve a device")}
                        description={tx("Enter the device code and choose who may use the device.")}
                        busy={a.busy}
                    >
                        {approval}
                    </FormDialog>
                ))}
            <DeviceListPanel direct={!!form} selected={tab}>
                {form && (
                    <header className="vq-runtime-toolbar">
                        <h2>{tx("Registered devices")}</h2>
                    </header>
                )}
                {!includeRevoked && <p>{tx("Revoked devices are excluded in the desktop app.")}</p>}
                {form ? (
                    <>
                        {failure}
                        {runtimes.isPending && <Spinner label={tx("Loading devices…")} size="compact" />}
                        {runtimes.isSuccess && !runtimeRows.length && <p>{empty}</p>}
                        {runtimeRows}
                        <CollectionControls
                            label={tx("Load more devices")}
                            view={deviceView}
                            busy={runtimes.isFetching}
                        />
                    </>
                ) : (
                    <DataTable
                        actions={
                            canApprove && (
                                <Button tone="primary" onClick={() => setApprovalOpen(true)}>
                                    {addIcon}
                                    {tx("New device approval")}
                                </Button>
                            )
                        }
                        label={tx("Registered devices")}
                        view={{ ...runtimes.view, rows: devices }}
                        searchLabel={tx("Search devices")}
                        busy={runtimes.isFetching}
                        exportAllowed={runtimes.isSuccess && canExportWorkspaceTable(workspace)}
                        exportColumns={[
                            { label: tx("Name"), value: (row) => row.name },
                            { label: tx("Device location"), value: (row) => deviceLabels(row).location },
                            {
                                label: tx("Browser mode"),
                                value: (row) =>
                                    row.headless == null ? "" : row.headless ? tx("Headless") : tx("Windowed"),
                            },
                            { label: tx("Device owner type"), value: (row) => deviceLabels(row).owner },
                            { label: tx("Status"), value: (row) => deviceLabels(row).status },
                            { label: tx("Current trust"), value: (row) => deviceLabels(row).trust },
                            { label: tx("Sharing"), value: (row) => deviceLabels(row).sharing },
                            { label: tx("Last seen"), value: (row) => row.lastSeenAt && timestamp(row.lastSeenAt) },
                        ]}
                        beforeDownload={
                            <TableFilters
                                filters={[
                                    {
                                        label: tx("Exclude device status"),
                                        value: excludeStatus ?? "",
                                        choices: [
                                            ["", tx("All")],
                                            ...deviceStatuses.map(
                                                (status) => [status, tx(`Device status: ${status}`)] as const,
                                            ),
                                        ],
                                        onChange: (value) =>
                                            setExcludeStatus(deviceStatuses.find((status) => status === value)),
                                    },
                                ]}
                                onReset={() => {
                                    setExcludeStatus(undefined);
                                    runtimes.view.setSearch("");
                                }}
                            />
                        }
                    >
                        <TableViewport as="section" tabIndex={0} aria-label={tx("Registered devices")}>
                            <Table className="vq-runtime-devices-table" aria-label={tx("Registered devices")}>
                                <thead>
                                    <tr>
                                        <th scope="col">{tx("Name")}</th>
                                        <th scope="col" className="vq-table-compact">
                                            {tx("Device location")}
                                        </th>
                                        <th scope="col" className="vq-table-compact">
                                            {tx("Browser mode")}
                                        </th>
                                        <th scope="col" className="vq-table-compact">
                                            {tx("Device owner type")}
                                        </th>
                                        <th scope="col" className="vq-table-center vq-table-compact">
                                            {tx("Status")}
                                        </th>
                                        <th scope="col" className="vq-table-center vq-table-compact">
                                            {tx("Current trust")}
                                        </th>
                                        <th scope="col" className="vq-table-compact">
                                            {tx("Sharing")}
                                        </th>
                                        <th scope="col" className="vq-table-compact">
                                            {tx("Last seen")}
                                        </th>
                                        <TableActionHeader scope="col" className="vq-runtime-row-actions" />
                                    </tr>
                                </thead>
                                <TableBody
                                    columns={deviceColumns}
                                    loading={runtimes.isFetching && !runtimeRows.length}
                                    loadingLabel={tx("Loading devices…")}
                                >
                                    {!devices.length && (
                                        <tr>
                                            <TableStateCell colSpan={deviceColumns}>{failure || empty}</TableStateCell>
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

function RuntimeEntry({
    runtime,
    details,
    refresh,
    onEdit,
    recovery,
    canEdit,
    canDeliver,
    canManageEnvironment,
    accessControls,
    direct,
}: {
    runtime: Runtime;
    details: ReactNode;
    refresh: () => Promise<void>;
    onEdit: (id: string | undefined) => void;
    recovery: { error: Error; retry: () => void; close: () => void } | null;
    canEdit: boolean;
    canDeliver: boolean;
    canManageEnvironment: boolean;
    accessControls: boolean;
    direct: boolean;
}) {
    const { language } = useAppLocale();
    const { user } = useContext(Auth),
        { signal } = useWorkspace(),
        a = useAction();
    const trustId = useId();
    const shareScopeId = useId();
    const deliveryId = useId();
    const [setting, setSetting] = useState<DeviceSetting>();
    useEffect(() => {
        if (!setting) return;
        onEdit(runtime.id);
        return () => onEdit(undefined);
    }, [onEdit, runtime.id, setting]);
    const [detailsOpen, setDetailsOpen] = useState(false);
    const active = runtime.status !== "REVOKED";
    // Individual member IDs are hidden from non-owners without environment management.
    // Such a viewer can only see another employee's device through a current share.
    const sharedWithOthers =
        runtime.sharedWithWorkspace ||
        runtime.sharedWithUserIds.length > 0 ||
        (!canManageEnvironment && !!runtime.ownerId && runtime.ownerId !== user?.id);
    const sharingAvailable = accessControls && canEdit;
    const trustAvailable = accessControls && user?.systemAdmin && canEdit;
    const canRevoke = accessControls && canManageEnvironment && active;
    const canEditSharing = active && sharingAvailable && runtime.canManage;
    const canEditTrust = active && trustAvailable && sharedWithOthers;
    const canEditDelivery = active && canDeliver && sharedWithOthers;
    const [shared, setShared] = useState(runtime.sharedWithWorkspace),
        [users, setUsers] = useState(runtime.sharedWithUserIds),
        [trust, setTrust] = useState<"MANAGED" | "USER_REGISTERED">(
            runtime.trustStatus === "MANAGED" ? "MANAGED" : "USER_REGISTERED",
        ),
        [delivery, setDelivery] = useState(runtime.allowCredentialDelivery);
    useEffect(() => {
        setShared(runtime.sharedWithWorkspace);
        setUsers(runtime.sharedWithUserIds);
    }, [runtime.sharedWithWorkspace, runtime.sharedWithUserIds]);
    useEffect(() => {
        setTrust(runtime.trustStatus === "MANAGED" ? "MANAGED" : "USER_REGISTERED");
    }, [runtime.trustStatus]);
    useEffect(() => {
        setDelivery(runtime.allowCredentialDelivery);
    }, [runtime.allowCredentialDelivery]);
    // A change of order or a second submit after refresh must preserve existing approvals.
    const currentMembers = new Set(runtime.sharedWithUserIds);
    const sharingChanged =
        shared !== runtime.sharedWithWorkspace ||
        (!shared && (users.length !== currentMembers.size || users.some((id) => !currentMembers.has(id))));
    const trustChanged = trust !== runtime.trustStatus;
    const deliveryChanged = runtime.trustStatus === "MANAGED" && delivery !== runtime.allowCredentialDelivery;
    const settings = [
        {
            id: "sharing",
            description: tx("Choose the workspace or members who may use this device."),
            icon: "admin",
            label: tx("Device sharing"),
            available: sharingAvailable,
            allowed: canEditSharing,
            reset: () => {
                setShared(runtime.sharedWithWorkspace);
                setUsers(runtime.sharedWithUserIds);
            },
        },
        {
            id: "trust",
            description: tx("Set the trust status for this device."),
            icon: "shield-check",
            label: tx("Device trust"),
            available: trustAvailable,
            allowed: canEditTrust,
            reset: () => setTrust(runtime.trustStatus === "MANAGED" ? "MANAGED" : "USER_REGISTERED"),
        },
        {
            id: "delivery",
            description: tx("Choose whether this device may receive workspace credentials."),
            icon: "key",
            label: tx("Workspace credential delivery"),
            available: canDeliver,
            allowed: canEditDelivery,
            reset: () => setDelivery(runtime.allowCredentialDelivery),
        },
    ] as const;
    // List refreshes can retire a device or remove the grant that opened a dialog.
    // Resolve the active panel against current capabilities before rendering its form.
    const selectedSetting = settings.find(({ id, allowed }) => id === setting && allowed);
    useEffect(() => {
        if (setting && !selectedSetting) setSetting(undefined);
    }, [setting, selectedSetting]);
    // Environment managers can revoke another owner's device without permission to
    // change its sharing. Give that action its own confirmation outside the edit forms.
    const revoke = canRevoke && (
        <ConfirmDialog
            title="Revoke device"
            trigger="Revoke device"
            triggerClassName={direct ? "vq-btn-danger" : "vq-icon-button vq-btn-danger"}
            triggerIcon={
                direct ? undefined : (
                    <svg aria-hidden="true" width="16" height="16">
                        <use href={`${icons}#trash`} />
                    </svg>
                )
            }
            confirmLabel={tx("Revoke device")}
            confirmClassName="vq-btn-danger vq-runtime-confirm"
            disabled={a.busy}
            confirmAfterClose
            onConfirm={(trigger) => {
                if (!trigger || signal?.aborted || !canRevoke) return;
                void a.submit(
                    async (complete) => {
                        await runtimeApi.revoke(runtime.workspaceId, runtime.id, signal);
                        setSetting(undefined);
                        complete("Runtime revoked. New device operations are denied.");
                        await refresh();
                    },
                    { waitingFrom: trigger, signal },
                );
            }}
        >
            {tx("Revoked devices can no longer authenticate or run tests.")}
        </ConfirmDialog>
    );
    const controlsRef = useRef<HTMLDivElement>(null);
    const controls = (
        <div ref={controlsRef} className="vq-runtime-controls" tabIndex={-1}>
            {!recovery && canEditSharing && (direct || selectedSetting?.id === "sharing") && (
                <form
                    className="vq-runtime-form"
                    onSubmit={(e) => {
                        e.preventDefault();
                        if (!canEditSharing || !sharingChanged || a.busy) return;
                        const userIds = shared ? runtime.sharedWithUserIds.filter((id) => id === user?.id) : users;
                        void a.submit(
                            async (complete) => {
                                await runtimeApi.grants(
                                    runtime.workspaceId,
                                    runtime.id,
                                    {
                                        workspaceId: runtime.workspaceId,
                                        userIds,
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
                    <RuntimeRadioField
                        id={shareScopeId}
                        label={tx("Sharing")}
                        hint={tx("Changing sharing clears trust and credential delivery approval.")}
                    >
                        <label className="check" htmlFor={`${shareScopeId}-workspace`}>
                            <Radio
                                id={`${shareScopeId}-workspace`}
                                name={shareScopeId}
                                checked={shared}
                                required
                                onChange={() => setShared(true)}
                            />
                            {tx("Share with the Workspace")}
                        </label>
                        <label className="check" htmlFor={`${shareScopeId}-members`}>
                            <Radio
                                id={`${shareScopeId}-members`}
                                name={shareScopeId}
                                checked={!shared}
                                required
                                onChange={() => setShared(false)}
                            />
                            {tx("Share with members")}
                        </label>
                    </RuntimeRadioField>
                    {!shared && (
                        <>
                            <MemberShares
                                ws={runtime.workspaceId}
                                selected={users}
                                onChange={setUsers}
                                table
                                protectedUserId={user?.id}
                            />
                            {!users.length && (
                                <small>{tx("The device stays private when no members are selected.")}</small>
                            )}
                        </>
                    )}
                    <DialogActions>
                        <Button type="submit" tone="primary" disabled={a.busy || !sharingChanged}>
                            {tx("Save sharing")}
                        </Button>
                    </DialogActions>
                </form>
            )}
            {!recovery && canEditTrust && (direct || selectedSetting?.id === "trust") && (
                <form
                    className="vq-runtime-form"
                    onSubmit={(e) => {
                        e.preventDefault();
                        if (!canEditTrust || !trustChanged || a.busy) return;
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
                    {direct && <h3>{tx("Device trust")}</h3>}
                    <RuntimeRadioField
                        id={trustId}
                        label={tx("Current state")}
                        hint={tx("Select a device trust state. Changing it clears credential delivery approval.")}
                    >
                        {(["USER_REGISTERED", "MANAGED"] as const).map((status) => (
                            <label key={status} className="check" htmlFor={`${trustId}-${status}`}>
                                <Radio
                                    id={`${trustId}-${status}`}
                                    name={trustId}
                                    value={status}
                                    checked={trust === status}
                                    disabled={a.busy}
                                    required
                                    onChange={() => setTrust(status)}
                                />
                                {tx(status === "MANAGED" ? "Managed" : "User registered")}
                            </label>
                        ))}
                    </RuntimeRadioField>
                    <DialogActions>
                        <Button type="submit" tone="primary" disabled={a.busy || !trustChanged}>
                            {tx("Save trust")}
                        </Button>
                    </DialogActions>
                </form>
            )}
            {!recovery && canEditDelivery && (direct || selectedSetting?.id === "delivery") && (
                <form
                    className="vq-runtime-form"
                    onSubmit={(e) => {
                        e.preventDefault();
                        if (!canEditDelivery || !deliveryChanged || a.busy) return;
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
                    {direct && <h3>{tx("Workspace credential delivery")}</h3>}
                    <p>
                        {tx("Delivery requires a managed device, edit access and environment management permission.")}
                    </p>
                    <div className="vq-runtime-delivery-actions">
                        <label className="check" htmlFor={deliveryId}>
                            <Checkbox
                                id={deliveryId}
                                checked={delivery}
                                disabled={runtime.trustStatus !== "MANAGED"}
                                onChange={(e) => setDelivery(e.target.checked)}
                            />
                            {tx("Allow platform credential delivery")}
                        </label>
                        <Button type="submit" tone="primary" disabled={a.busy || !deliveryChanged}>
                            {tx("Save credential delivery")}
                        </Button>
                    </div>
                </form>
            )}
            {direct && revoke}
            {recovery && !a.error && !a.busy && (
                <ErrorState
                    error={recovery.error}
                    retry={() => {
                        controlsRef.current?.focus();
                        recovery.retry();
                    }}
                />
            )}
            {a.error && (
                <div className="vq-runtime-toolbar">
                    <Notice error="Device settings refresh failed" />
                    <Button
                        type="button"
                        tone="secondary"
                        onClick={() => {
                            controlsRef.current?.focus();
                            void a.run(refresh);
                        }}
                    >
                        {tx("Refresh")}
                    </Button>
                </div>
            )}
        </div>
    );
    if (direct) {
        return (
            <>
                {details}
                {controls}
            </>
        );
    }
    return (
        <RowActions>
            {settings
                .filter(({ available }) => available)
                .map(({ id, icon, label, allowed, reset }) => (
                    <RowActionSlot key={id}>
                        {allowed && (
                            <RuntimeRowButton
                                icon={icon}
                                label={label}
                                disabled={a.busy}
                                onClick={() => {
                                    reset();
                                    setSetting(id);
                                }}
                            />
                        )}
                    </RowActionSlot>
                ))}
            {accessControls && canManageEnvironment && <RowActionSlot>{revoke}</RowActionSlot>}
            <RuntimeRowButton icon="view" label={tx("View device details")} onClick={() => setDetailsOpen(true)} />
            <Sheet
                open={detailsOpen}
                onOpenChange={setDetailsOpen}
                title={runtime.name}
                description={tx("Review the registration, sharing and trust details for this device.")}
                resizable
            >
                <div className="vq-runtime-controls vq-runtime-details">
                    {details}
                    {active && (
                        <BrowserMode
                            workspace={runtime.workspaceId}
                            id={runtime.id}
                            allowed={canManageEnvironment || (canEdit && runtime.canManage === true)}
                        />
                    )}
                    {active && canManageEnvironment && (
                        <DeviceQuota
                            key={runtime.workspaceId + runtime.id}
                            workspace={runtime.workspaceId}
                            device={runtime.id}
                        />
                    )}
                </div>
            </Sheet>
            <FormDialog
                open={!!selectedSetting}
                onAfterClose={recovery?.close}
                onOpenChange={(open) => {
                    if (!open) setSetting(undefined);
                }}
                title={selectedSetting?.label ?? runtime.name}
                description={selectedSetting?.description}
                size={
                    selectedSetting?.id === "sharing"
                        ? "wide"
                        : selectedSetting?.id === "delivery" || language === "en"
                          ? "medium"
                          : undefined
                }
                busy={a.busy}
            >
                {controls}
            </FormDialog>
        </RowActions>
    );
}

const runtimeTrustTones = { MANAGED: "success", USER_REGISTERED: "neutral", REVOKED: "danger" } as const;

function deviceLabels(runtime: Runtime) {
    const location = tx(`Device location: ${runtime.location}`);
    const owner = !runtime.ownerType
        ? tx("Workspace device")
        : runtime.ownerType === "USER"
          ? tx("Personal device")
          : tx("Service account device");
    const status = tx(`Device status: ${runtime.status}`);
    const trust = tx(`Trust: ${runtime.trustStatus}`);

    const sharing = runtime.sharedWithWorkspace
        ? tx("Shared with Workspace")
        : runtime.sharedWithUserIds.length
          ? tx("Shared with selected members")
          : tx("Private");
    return { location, owner, status, trust, sharing };
}
function deviceFacts(runtime: Runtime, timestamp: (value: string) => string) {
    const { location, owner, status, trust, sharing } = deviceLabels(runtime);
    const statusTag = <StatusTag tone={runtimeStatusTones[runtime.status]}>{status}</StatusTag>;
    const lastSeen = runtime.lastSeenAt && <time dateTime={runtime.lastSeenAt}>{timestamp(runtime.lastSeenAt)}</time>;
    const details = (
        <DetailTable
            label={tx("Device details")}
            fields={[
                {
                    label: tx("Device ID"),
                    identifier: true,
                    value: <code>{runtime.id}</code>,
                },
                { label: tx("Device location"), value: location },
                { label: tx("Device owner type"), value: owner },
                { label: tx("Status"), value: statusTag },
                { label: tx("Current trust"), value: trust },
                { label: tx("Sharing"), value: sharing },
                { label: tx("Last seen"), value: lastSeen },
                {
                    label: tx("Workspace credential delivery"),
                    value: runtime.allowCredentialDelivery ? tx("Enabled") : tx("Disabled"),
                },
                {
                    label: tx("Operating system and architecture"),
                    value: runtime.capabilities.os
                        ? `${runtime.capabilities.os} / ${runtime.capabilities.arch}`
                        : tx("Not reported"),
                },
                { label: tx("Reported engine version"), value: runtime.capabilities.engineVersion },
                {
                    label: tx("Reported browsers"),
                    value: runtime.capabilities.browsers.join(", ") || tx("Not reported"),
                },
            ]}
        />
    );
    return { location, owner, statusTag, trust, sharing, lastSeen, details };
}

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
    const { language } = useAppLocale();
    const displayTimestamp = useTableTimestamp();
    const formatCount = new Intl.NumberFormat(language);
    const { signal } = useWorkspace(),
        a = useAction();
    const [token, setToken] = useState("");
    const [createOpen, setCreateOpen] = useState(false);
    const [name, setName] = useState("");
    const [disabled, setDisabled] = useState<boolean>();
    const metadata = serviceMetadataExport(workspace, "deployment", signal);
    const accounts = useCollectionPage({
        authorizeExport: metadata.authorizeExport,
        sorting: {
            table: "deploymentAccounts",
            fields: { disabled: tx("Status"), createdAt: tx("Service account created at") },
        },
        queryKey: ["workspace", workspace.id, "service-accounts", disabled],
        queryFn: ({ pageParam, signal: querySignal }) =>
            runtimeApi.accounts(
                workspace.id,
                { ...pageParam, disabled },
                signal ? AbortSignal.any([signal, querySignal]) : querySignal,
            ),
    });
    // Preserve the successful write receipt even if the follow-up list read fails.
    const refreshAccounts = async () => {
        await accounts.refetch({ throwOnError: true });
    };
    const cancelCreation = () => {
        setName("");
        setCreateOpen(false);
    };
    const columnCount = workspace.archived ? 7 : 8;
    const rows = accounts.isSuccess ? accounts.data.items : [];
    return (
        <section aria-label={tx("Deployment service accounts")} tabIndex={-1}>
            {!workspace.archived && (
                <>
                    <FormDialog
                        open={createOpen}
                        onOpenChange={setCreateOpen}
                        title={tx("Create service account")}
                        description={tx("Create a service account for enrolling execution devices.")}
                        busy={a.busy}
                    >
                        <form
                            className="vq-runtime-form"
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
                                        await refreshAccounts();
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
                                <Input
                                    name="name"
                                    required
                                    maxLength={160}
                                    pattern={nonBlankTextPattern(160)}
                                    value={name}
                                    onChange={(event) => setName(event.target.value)}
                                />
                            </Field>
                            <DialogActions>
                                <Button tone="secondary" disabled={a.busy} onClick={cancelCreation}>
                                    {tx("Cancel")}
                                </Button>
                                <Button type="submit" tone="primary" disabled={a.busy}>
                                    {tx("Create service account")}
                                </Button>
                            </DialogActions>
                        </form>
                    </FormDialog>
                </>
            )}
            {a.error && (
                <div className="vq-runtime-toolbar">
                    <Notice error="Service account refresh failed" />
                    <Button
                        type="button"
                        tone="secondary"
                        disabled={accounts.isFetching}
                        onClick={(event) => {
                            event.currentTarget.closest("section")?.focus();
                            void a.run(refreshAccounts);
                        }}
                    >
                        {tx("Refresh")}
                    </Button>
                </div>
            )}
            <DataTable
                actions={
                    !workspace.archived && (
                        <Button tone="primary" disabled={a.busy} onClick={() => setCreateOpen(true)}>
                            {addIcon}
                            {tx("Create service account")}
                        </Button>
                    )
                }
                label={tx("Deployment service accounts")}
                view={{ ...accounts.view, rows }}
                searchLabel={tx("Search deployment accounts")}
                busy={accounts.isFetching}
                exportAllowed={accounts.isSuccess && metadata.allowed}
                exportColumns={[
                    { label: tx("Name"), value: (row) => row.name },
                    {
                        label: tx("Service account created at"),
                        value: (row) => row.createdAt && displayTimestamp(row.createdAt),
                    },
                    {
                        label: tx("Service account creator"),
                        value: (row) =>
                            row.createdBy?.kind === "SYSTEM"
                                ? tx("Service account created by system")
                                : row.createdBy?.displayName,
                    },
                    {
                        label: tx("Last token issued at"),
                        value: (row) => row.lastIssuedAt && displayTimestamp(row.lastIssuedAt),
                    },
                    { label: tx("Status"), value: (row) => tx(row.disabled ? "Disabled" : "Enabled") },
                    { label: tx("Active token count"), value: (row) => row.activeTokenCount },
                    { label: tx("Owned registered device count"), value: (row) => row.registeredDeviceCount },
                ]}
                beforeDownload={
                    <TableFilters
                        filters={[
                            {
                                label: tx("Status"),
                                value: disabled === undefined ? "" : String(disabled),
                                choices: [
                                    ["", tx("All")],
                                    ["false", tx("Enabled")],
                                    ["true", tx("Disabled")],
                                ],
                                onChange: (value) => setDisabled(value ? value === "true" : undefined),
                            },
                        ]}
                        onReset={() => {
                            setDisabled(undefined);
                            accounts.view.setSearch("");
                        }}
                    />
                }
            >
                <TableViewport as="section" tabIndex={0} aria-label={tx("Deployment service accounts")}>
                    <Table className="vq-runtime-accounts-table" aria-label={tx("Deployment service accounts")}>
                        <thead>
                            <tr>
                                <th scope="col">{tx("Name")}</th>
                                <th scope="col" className="vq-table-compact">
                                    {tx("Service account created at")}
                                </th>
                                <th scope="col">{tx("Service account creator")}</th>
                                <th scope="col" className="vq-table-compact">
                                    {tx("Last token issued at")}
                                </th>
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {tx("Status")}
                                </th>
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {tx("Active token count")}
                                </th>
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {tx("Owned registered device count")}
                                </th>
                                {!workspace.archived && (
                                    <TableActionHeader scope="col" className="vq-runtime-row-actions" />
                                )}
                            </tr>
                        </thead>
                        <TableBody
                            columns={columnCount}
                            loading={accounts.isFetching && !rows.length}
                            loadingLabel={tx("Loading service accounts…")}
                        >
                            {!rows.length && (
                                <tr>
                                    <TableStateCell colSpan={columnCount}>
                                        {accounts.error ? (
                                            a.error ? (
                                                <span>{requestErrorMessage(accounts.error)}</span>
                                            ) : (
                                                <ErrorState
                                                    error={accounts.error}
                                                    retry={() => void accounts.refetch()}
                                                />
                                            )
                                        ) : (
                                            tx(
                                                accounts.view.search.trim() || disabled !== undefined
                                                    ? "No matching deployment accounts."
                                                    : "No deployment service accounts.",
                                            )
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                            {rows.map((account) => (
                                <tr key={account.id}>
                                    <td>{account.name}</td>
                                    <td>
                                        {account.createdAt && (
                                            <time dateTime={account.createdAt}>
                                                {displayTimestamp(account.createdAt)}
                                            </time>
                                        )}
                                    </td>
                                    <td>
                                        {account.createdBy?.kind === "SYSTEM"
                                            ? tx("Service account created by system")
                                            : account.createdBy?.displayName}
                                    </td>
                                    <td>
                                        {account.lastIssuedAt && (
                                            <time dateTime={account.lastIssuedAt}>
                                                {displayTimestamp(account.lastIssuedAt)}
                                            </time>
                                        )}
                                    </td>
                                    <td>
                                        <StatusTag tone={account.disabled ? "neutral" : "success"}>
                                            {tx(account.disabled ? "Disabled" : "Enabled")}
                                        </StatusTag>
                                    </td>
                                    <td className="vq-runtime-account-count">
                                        {account.activeTokenCount === undefined
                                            ? null
                                            : formatCount.format(account.activeTokenCount)}
                                    </td>
                                    <td className="vq-runtime-account-count">
                                        {account.registeredDeviceCount === undefined
                                            ? null
                                            : formatCount.format(account.registeredDeviceCount)}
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
                                                                        await refreshAccounts();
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
                                                                        await refreshAccounts();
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
                {token && (
                    <OneTimeTokenField
                        token={token}
                        label={tx("One-time enrollment token")}
                        copyLabel={tx("Copy enrollment token")}
                        copiedLabel={tx("Enrollment token copied")}
                        copyError={tx("Could not copy the enrollment token.")}
                    />
                )}
            </FormDialog>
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
