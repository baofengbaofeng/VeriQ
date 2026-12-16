import { RolePolicy, tx, useAppLocale, type Workspace } from "@veriq/web/desktop";
import { useState } from "react";

export function DesktopRolePolicy({
    workspace,
    identity,
    signal,
    refresh,
}: {
    workspace: Workspace;
    identity: string;
    signal: AbortSignal;
    refresh: () => Promise<void>;
}) {
    useAppLocale();
    const [open, setOpen] = useState(false);
    return (
        <section className="panel desktop-task-panel">
            <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
                <summary>{tx("Role permissions")}</summary>
                {open && (
                    <RolePolicy
                        workspaceId={workspace.id}
                        identity={identity}
                        signal={signal}
                        archived={workspace.archived}
                        onSaved={refresh}
                    />
                )}
            </details>
        </section>
    );
}
