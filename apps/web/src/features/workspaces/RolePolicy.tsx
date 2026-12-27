import { Checkbox } from "@veriq/ui";
import { useId, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "../../transport/api";
import {
    getWorkspaceRolePolicy,
    putWorkspaceRolePolicy,
    type WorkspaceRolePolicy,
    type WorkspaceRoleGrants,
} from "../../generated/control-client";
import { Button } from "../../components";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { Spinner } from "../../components/Spinner";
import { tx } from "../../i18n/locale";
import { Notice, useAction } from "../../components/ui";
import "./role-policy.css";

const roles = ["OWNER", "ADMIN", "EDITOR", "EXECUTOR", "VIEWER"] as const;
type Role = (typeof roles)[number];

const permissionLabels: Record<string, string> = {
    view: "View Workspace resources",
    edit: "Edit Workspace resources",
    execute: "Execute Workspace runs",
    download: "Download Workspace resources",
    publish: "Publish Workspace resources",
    manage_environment: "Manage environments",
    manage_members: "Manage members",
    manage_workspace: "Manage Workspace settings",
    ownership: "Perform owner operations",
    manage_role_policy: "Manage role permissions",
    read_audit: "View operation audit",
    read_security_audit: "View security audit events",
    view_database_evidence: "View database evidence",
    query_database_evidence: "Query database evidence",
    auto_database_evidence: "Allow Agent database verification",
};

const permissionGroups = [
    {
        title: "Resources and execution",
        permissions: ["view", "edit", "download", "publish", "execute", "manage_environment"],
    },
    {
        title: "Workspace administration",
        permissions: ["manage_workspace", "manage_members", "manage_role_policy", "ownership"],
    },
    { title: "Audit access", permissions: ["read_audit", "read_security_audit"] },
    {
        title: "Database evidence permissions",
        permissions: ["view_database_evidence", "query_database_evidence", "auto_database_evidence"],
    },
];

const groupedPermissions = new Set(permissionGroups.flatMap((group) => group.permissions));

/**
 * The role policy query is isolated by identity and workspace; the configuration appears only after this mount
 * refetches it, and access errors provide a retry entry.
 */
export function RolePolicy({
    workspaceId,
    identity,
    signal,
    archived,
    onSaved,
}: {
    workspaceId: string;
    identity: string;
    signal?: AbortSignal;
    archived: boolean;
    onSaved: () => Promise<void>;
}) {
    const client = useQueryClient();
    const target = encodeURIComponent(workspaceId);
    const queryKey = ["workspace", identity, workspaceId, "role-policy"];
    const query = useQuery({
        queryKey,
        queryFn: ({ signal: reading }) =>
            getWorkspaceRolePolicy(target, { signal: signal ? AbortSignal.any([signal, reading]) : reading }),
        refetchOnWindowFocus: false,
    });
    if (query.error)
        return (
            <div>
                <Notice error={query.error.message} />
                <Button
                    tone="secondary"
                    onClick={(event) => {
                        event.currentTarget.closest<HTMLElement>('[role="tabpanel"]')?.focus({ preventScroll: true });
                        void query.refetch();
                    }}
                >
                    {tx("Retry")}
                </Button>
            </div>
        );
    if (!query.data || !query.isFetchedAfterMount) return <Spinner label={tx("Loading VeriQ…")} />;
    return (
        <RoleEditor
            saved={query.data}
            archived={archived}
            signal={signal}
            reload={() => void query.refetch()}
            save={async (roles, version) => {
                const next = await putWorkspaceRolePolicy(target, { version, roles }, { signal });
                client.setQueryData(queryKey, next);
                await onSaved();
            }}
        />
    );
}

function RoleEditor({
    saved,
    archived,
    signal,
    reload,
    save,
}: {
    saved: WorkspaceRolePolicy;
    archived: boolean;
    signal?: AbortSignal;
    reload: () => void;
    save: (roles: WorkspaceRoleGrants, version: number) => Promise<void>;
}) {
    const tabPrefix = useId();
    const [role, setRole] = useState<Role>("OWNER");
    const [localDraft, setDraft] = useState({ version: saved.version, roles: saved.roles });
    const draft = localDraft.version === saved.version ? localDraft.roles : saved.roles;
    const [conflictVersion, setConflictVersion] = useState<number>();
    const conflict = conflictVersion === saved.version;
    const feedback = useAction();
    const sameGrants = (left: string[], right: string[]) =>
        left.length === right.length && left.every((permission) => right.includes(permission));
    const changed = roles.some((role) => !sameGrants(draft[role], saved.roles[role]));
    const locked = archived || feedback.busy || conflict;
    const label = (permission: string) => tx(permissionLabels[permission] ?? permission);
    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (locked || !changed || signal?.aborted) return;
        void feedback.submit(
            async (complete) => {
                try {
                    await save(draft, saved.version);
                    complete(tx("Role permissions saved."));
                } catch (error) {
                    if (error instanceof ApiError && error.code === "POLICY_VERSION_CONFLICT") {
                        setConflictVersion(saved.version);
                    }
                    throw error;
                }
            },
            {
                waitingFrom: document.activeElement instanceof HTMLElement ? document.activeElement : null,
                signal,
            },
        );
    }
    const groups = [
        ...permissionGroups.map((group) => ({
            ...group,
            permissions: group.permissions.filter((permission) => saved.permissions.includes(permission)),
        })),
        {
            title: "Other permissions",
            permissions: saved.permissions.filter((permission) => !groupedPermissions.has(permission)),
        },
    ];
    function permissionRow(permission: string) {
        const inputId = `${tabPrefix}-${permission}`;
        const fixed =
            (role === "OWNER" && saved.ownerFixed.includes(permission)) ||
            (role !== "OWNER" && (permission === "ownership" || permission === "manage_role_policy"));
        return (
            <li key={permission}>
                <label htmlFor={inputId}>
                    <Checkbox
                        id={inputId}
                        checked={draft[role].includes(permission)}
                        disabled={fixed}
                        onChange={(event) => {
                            const grants = event.currentTarget.checked
                                ? [...draft[role], permission]
                                : draft[role].filter((item) => item !== permission);
                            setDraft({ version: saved.version, roles: { ...draft, [role]: grants } });
                        }}
                    />
                    {label(permission)}
                </label>
            </li>
        );
    }
    const permissionForm = (
        <form onSubmit={submit}>
            <fieldset
                className="vq-role-policy-permissions"
                aria-labelledby={`${tabPrefix}-${role}-tab`}
                disabled={locked}
            >
                {groups
                    .filter((group) => group.permissions.length > 0)
                    .map(({ title, permissions }) => (
                        <section className="vq-role-policy-group" key={title}>
                            <h2>{tx(title)}</h2>
                            <ul aria-label={tx(title)}>{permissions.map(permissionRow)}</ul>
                        </section>
                    ))}
            </fieldset>
            {conflict && (
                <div>
                    <Notice error={tx("Role permissions changed. Reload the current policy before editing again.")} />
                    <Button
                        tone="secondary"
                        onClick={() => {
                            document.getElementById(`${tabPrefix}-${role}-tab`)?.focus({ preventScroll: true });
                            reload();
                        }}
                    >
                        {tx("Reload current policy")}
                    </Button>
                </div>
            )}
            <div className="vq-role-policy-actions">
                <Button
                    tone="secondary"
                    disabled={locked || sameGrants(draft[role], saved.defaults[role])}
                    onClick={() =>
                        setDraft({ version: saved.version, roles: { ...draft, [role]: saved.defaults[role] } })
                    }
                >
                    {tx("Use role defaults")}
                </Button>
                <Button type="submit" disabled={locked || !changed}>
                    {tx("Save permissions")}
                </Button>
            </div>
        </form>
    );
    return (
        <div className="vq-role-policy">
            <div className="vq-role-policy-layout">
                <SettingsTabList
                    tabs={roles.map((id) => ({ id, label: tx(id), icon: "shield-check" }))}
                    selected={role}
                    prefix={tabPrefix}
                    activate={setRole}
                    label={tx("Role")}
                    variant="default"
                />
                {roles.map((id) => (
                    <SettingsPanel key={id} tab={id} prefix={tabPrefix} selected={role}>
                        {id === role && permissionForm}
                    </SettingsPanel>
                ))}
            </div>
        </div>
    );
}
