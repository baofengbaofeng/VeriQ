import { useEffect, useState, type ReactNode } from "react";
import { VersionSelectionScope, type ResourceAdapter } from "@veriq/web/desktop";

/**
 * 每次真实挂载或开发模式重放时重新创建版本查询的取消信号，控制器结束后禁止子选择器继续使用旧授权范围。
 */
export function RecordingVersionScope({
    workspaceId,
    owner,
    adapter,
    children,
}: {
    workspaceId: string;
    owner: string;
    adapter: Pick<ResourceAdapter, "versionOptions" | "versionOption">;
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
            workspaceId={workspaceId}
            adapter={adapter}
            signal={active.signal}
            filters={{ excludeArchived: true }}
        >
            {children}
        </VersionSelectionScope>
    );
}
