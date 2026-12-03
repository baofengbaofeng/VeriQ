import { hasWorkspacePermission } from "../workspaces/workspace-access";
import { useCollectionPage, CollectionControls } from "../../components/collection-page";
/**
 * Runtime management page: under the selected Workspace it lists devices, approves enrollment, configures
 * authorization/trust, and manages service account tokens. Offline Agent heartbeat status is display-only.
 * Data flows through runtimeApi and workspaceApi.workspaces; switching spaces clears local form state.
 */

import { tx, useAppLocale } from "../../i18n/locale";
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { FormDialog } from "../../components/FormDialog";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { Navigate } from "react-router-dom";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { workspaceApi, type Workspace } from "../workspaces/adapters";
import { runtimeApi, type Runtime } from "./adapters";
import { Auth } from "../accounts/auth-context";
import { Button, Field, Select, SelectItem } from "../../components";
import { Notice, Panel, useAction } from "../../components/ui";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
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
        [users, setUsers] = useState<string[]>([]);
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
                            onValueChange={setSharing}
                            required
                        >
                            <SelectItem value="private">{tx("Private — only me")}</SelectItem>
                            <SelectItem value="workspace">{tx("Share with this Workspace")}</SelectItem>
                            <SelectItem value="members">{tx("Share with selected members")}</SelectItem>
                        </Select>
                    </Field>
                    {sharing === "members" && <MemberShares ws={workspace.id} selected={users} onChange={setUsers} />}
                    <Button
                        type="submit"
                        tone="primary"
                        size="regular"
                        disabled={a.busy || (sharing === "members" && !users.length)}
                    >
                        {tx("Approve device")}
                    </Button>
                </form>
            )}
            <Notice error={a.error} />
        </section>
    );
    return (
        <div className="vq-runtime-workspace">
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
                    <Button size="compact" tone="secondary" onClick={() => void runtimes.refetch()}>
                        {tx("Refresh devices")}
                    </Button>
                </header>
                {runtimes.isPending && <p role="status">{tx("Loading Runtimes…")}</p>}
                {runtimes.error && <Notice error={runtimes.error.message} />}
                {runtimes.isSuccess && !runtimes.data.items.length && (
                    <p>{tx("No registered Runtimes in this Workspace.")}</p>
                )}
                {runtimes.data?.items.map((runtime) => (
                    <RuntimeCard
                        key={runtime.id}
                        runtime={runtime}
                        refresh={refresh}
                        accessControls={form !== "credential-delivery"}
                        direct={!!form}
                        writable={writable}
                        archived={workspace.archived}
                        canDeliver={
                            form !== "access" &&
                            !workspace.archived &&
                            hasWorkspacePermission(workspace, "manage_environment")
                        }
                    />
                ))}
                <CollectionControls label={tx("Load more devices")} view={runtimes.view} busy={runtimes.isFetching} />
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
}: {
    ws: string;
    selected: string[];
    onChange: (users: string[]) => void;
}) {
    useAppLocale();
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
        <fieldset>
            <legend>{tx("Members allowed to use this device")}</legend>
            {members.isPending && <p role="status">{tx("Loading members…")}</p>}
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
        </fieldset>
    );
}

function RuntimeCard({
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
            {" "}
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
                    <Button
                        size="compact"
                        tone="danger"
                        disabled={a.busy}
                        onClick={(event) =>
                            void a.submit(
                                async (complete) => {
                                    await runtimeApi.revoke(runtime.workspaceId, runtime.id, signal);
                                    complete("Runtime revoked. New device operations are denied.");
                                    await refresh();
                                },
                                { waitingFrom: event.currentTarget, signal },
                            )
                        }
                    >
                        {tx("Revoke device")}
                    </Button>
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
    return (
        <article>
            <h3>{runtime.name}</h3>
            <p>
                {runtime.location} ·{" "}
                {runtime.ownerType === "USER" ? tx("Personal device") : tx("Service account device")} · {runtime.status}
            </p>
            <p>
                {tx("Current trust: ")}
                {tx(`Trust: ${runtime.trustStatus}`)}
            </p>
            <p>
                {tx("Reported capabilities: ")}
                {runtime.capabilities.os} / {runtime.capabilities.arch}
                {tx("; engine ")}
                {runtime.capabilities.engineVersion}; {runtime.capabilities.browsers.join(", ") || tx("no browsers")}
                {tx(". These reports do not approve an engine release.")}
            </p>
            <p>
                {runtime.sharedWithWorkspace
                    ? tx("Shared with Workspace")
                    : runtime.sharedWithUserIds.length
                      ? tx("Shared with selected members")
                      : tx("Private")}
                {tx(". Platform credential delivery:")}{" "}
                {runtime.allowCredentialDelivery ? tx("allowed") : tx("disabled")}.
            </p>
            <p>
                {tx("Worker is ")}
                {runtime.status === "REVOKED" ? tx("revoked") : tx("offline")}
                {tx(
                    ". Execution history becomes available after runs exist; current trust does not rewrite past res" +
                        "ults.",
                )}
            </p>
            {direct
                ? controls
                : controlsAvailable &&
                  runtime.status !== "REVOKED" && (
                      <>
                          <Button size="compact" tone="secondary" onClick={() => setSettingsOpen(true)}>
                              {tx("Manage device")}
                          </Button>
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
            <Notice error={a.error} />
        </article>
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
            {accounts.isPending && <p role="status">{tx("Loading service accounts…")}</p>}
            {accounts.error && <Notice error={accounts.error.message} />}
            {accounts.isSuccess && !accounts.data.items.length && <p>{tx("No deployment service accounts.")}</p>}
            {accounts.data?.items.map((account) => (
                <article key={account.id}>
                    <h3>{account.name}</h3>
                    <p>{account.disabled ? tx("Disabled") : tx("Enabled")}</p>
                    {!account.disabled && !workspace.archived && (
                        <>
                            <Button
                                size="compact"
                                tone="primary"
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
                                                    if (!signal?.aborted) setToken(result.token);
                                                });
                                        },
                                        { waitingFrom: event.currentTarget, signal, dismissible: false },
                                    )
                                }
                            >
                                {tx("Issue enrollment token")}
                            </Button>
                            <Button
                                size="compact"
                                tone="danger"
                                disabled={a.busy}
                                onClick={(event) =>
                                    void a.submit(
                                        async (complete) => {
                                            await runtimeApi.disableAccount(workspace.id, account.id, signal);
                                            setToken("");
                                            complete(
                                                "Service account disabled; its devices can no longer authenticate.",
                                            );
                                            await accounts.refetch();
                                        },
                                        { waitingFrom: event.currentTarget, signal },
                                    )
                                }
                            >
                                {tx("Disable service account")}
                            </Button>
                        </>
                    )}
                </article>
            ))}
            <CollectionControls
                label={tx("Load more service accounts")}
                view={accounts.view}
                busy={accounts.isFetching}
            />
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
