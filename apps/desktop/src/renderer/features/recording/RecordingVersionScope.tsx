import { useEffect, useState, type ReactNode } from "react";
import { VersionSelectionScope, type ResourceAdapter } from "@veriq/web/desktop";

/**
 * Each real mount or development-mode replay recreates the version query's cancellation signal, and after the
 * controller ends child selectors may not continue using the old authorization scope.
 */
export function RecordingVersionScope({
    workspaceId,
    owner,
    canPreviewFiles = false,
    adapter,
    children,
}: {
    workspaceId: string;
    owner: string;
    canPreviewFiles?: boolean;
    adapter: Pick<ResourceAdapter, "versionOptions" | "versionOption" | "httpConnections">;
    children: ReactNode;
}) {
    const [active, setActive] = useState<{ workspaceId: string; owner: string; signal: AbortSignal }>();
    useEffect(() => {
        const controller = new AbortController();
        setActive({ workspaceId, owner, signal: controller.signal });
        return () => controller.abort();
    }, [workspaceId, owner]);
    if (active?.workspaceId !== workspaceId || active.owner !== owner || active.signal.aborted) return null;
    return (
        <VersionSelectionScope
            canPreviewFiles={canPreviewFiles}
            workspaceId={workspaceId}
            adapter={adapter}
            signal={active.signal}
            filters={{ excludeArchived: true }}
        >
            {children}
        </VersionSelectionScope>
    );
}
