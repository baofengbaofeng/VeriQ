import { lazy, Suspense, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "../../transport/api";
import {
    getWorkspaceRolePolicy,
    putWorkspaceRolePolicy,
    type WorkspaceRolePolicy,
    type WorkspaceRoleGrants,
} from "../../generated/control-client";
import { Button, Select, SelectItem } from "../../components";
import { tx } from "../../i18n/locale";
import { Notice, useAction } from "../../components/ui";
import "./role-policy.css";

const RoleGrantGraph = lazy(() => import("./RoleGrantGraph"));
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
};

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
                <Button size="compact" tone="secondary" onClick={() => void query.refetch()}>
                    {tx("Retry")}
                </Button>
            </div>
        );
    if (!query.data || !query.isFetchedAfterMount) return <p role="status">{tx("Loading VeriQ…")}</p>;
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
    const [role, setRole] = useState<Role>("OWNER");
    const [localDraft, setDraft] = useState({ version: saved.version, roles: saved.roles });
    const draft = localDraft.version === saved.version ? localDraft.roles : saved.roles;
    const [graphOpen, setGraphOpen] = useState(false);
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
    return (
        <section className="vq-section vq-role-policy">
            <h2>{tx("Role permissions")}</h2>
            <form onSubmit={submit}>
                <Select aria-label={tx("Role")} value={role} onValueChange={(value) => setRole(value as Role)}>
                    {roles.map((role) => (
                        <SelectItem key={role} value={role}>
                            {tx(role)}
                        </SelectItem>
                    ))}
                </Select>
                <fieldset className="vq-role-policy-permissions" disabled={locked}>
                    <legend>{tx("Permissions for the selected role")}</legend>
                    {saved.permissions.map((permission) => {
                        const fixed =
                            (role === "OWNER" && saved.ownerFixed.includes(permission)) ||
                            (role !== "OWNER" && (permission === "ownership" || permission === "manage_role_policy"));
                        return (
                            <label key={permission}>
                                <input
                                    type="checkbox"
                                    checked={draft[role].includes(permission)}
                                    disabled={fixed}
                                    onChange={(event) => {
                                        const checked = event.currentTarget.checked;
                                        setDraft({
                                            version: saved.version,
                                            roles: {
                                                ...draft,
                                                [role]: checked
                                                    ? [...draft[role], permission]
                                                    : draft[role].filter((item) => item !== permission),
                                            },
                                        });
                                    }}
                                />
                                {label(permission)}
                            </label>
                        );
                    })}
                </fieldset>
                {conflict && (
                    <div>
                        <Notice
                            error={tx("Role permissions changed. Reload the current policy before editing again.")}
                        />
                        <Button tone="secondary" size="compact" onClick={reload}>
                            {tx("Reload current policy")}
                        </Button>
                    </div>
                )}
                <div className="vq-role-policy-actions">
                    <Button
                        tone="secondary"
                        size="compact"
                        disabled={locked || sameGrants(draft[role], saved.defaults[role])}
                        onClick={() =>
                            setDraft({ version: saved.version, roles: { ...draft, [role]: saved.defaults[role] } })
                        }
                    >
                        {tx("Use role defaults")}
                    </Button>
                    <Button type="submit" size="compact" disabled={locked || !changed}>
                        {tx("Save permissions")}
                    </Button>
                </div>
            </form>
            <details open={graphOpen} onToggle={(event) => setGraphOpen(event.currentTarget.open)}>
                <summary>{tx("Permission relationships")}</summary>
                {graphOpen && (
                    <Suspense fallback={<p role="status">{tx("Loading VeriQ…")}</p>}>
                        <RoleGrantGraph role={tx(role)} grants={draft[role].map(label)} />
                    </Suspense>
                )}
            </details>
        </section>
    );
}
