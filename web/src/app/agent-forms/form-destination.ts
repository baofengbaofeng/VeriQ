import { resourcePageAt } from "../../features/resources/resource-routes";
import {
    isWorkspaceFormCard,
    type FormLauncher,
    type WorkspaceCapability,
    type WorkspaceFormCard,
    type WorkspaceFormReference,
} from "../../features/agent/forms/workspace-forms";

const routes = {
    ENVIRONMENT: "/resources/environments",
    FIXTURE: "/resources/fixtures",
    HTTP_DATASET: "/resources/datasets",
    AUTH_CREDENTIALS: "/workspaces?tab=auth-credentials",
    DEVICE_ACCESS: "/runtimes",
    DEVICE_CREDENTIAL_DELIVERY: "/runtimes",
    CI_PLAN_TOKENS: "/execution-plans",
    WORKSPACE_MEMBERS: "/workspaces?tab=members",
    AI_PROVIDERS: "/workspaces?tab=ai-providers",
    NOTIFICATION_INBOX: "/notifications",
    WORKSPACE_ARCHIVE: "/workspaces",
    REPORT_EVIDENCE: "/reports",
    WORKSPACE_AUDIT: "/reports",
    LOCAL_RETENTION: null,
} as const satisfies Record<WorkspaceCapability, string | null>;

export type WorkspaceFormDestination =
    | { platform: "web"; workspaceId: string; href: string }
    | {
          platform: "desktop";
          workspaceId: string;
          tab: "resources";
          resourceKind: "ENVIRONMENT" | "FIXTURE" | "DATASET";
      }
    | { platform: "desktop"; workspaceId: string; tab: "management"; href: string }
    | { platform: "desktop"; workspaceId: string; tab: "reports" | "settings" };

export type WorkspaceFormPlatform = WorkspaceFormDestination["platform"];
const scopedPaths = new Set(
    Object.values(routes)
        .map((path) => path?.split("?")[0])
        .filter((path) => !!path && path !== "/notifications"),
);
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/**
 * 仅对域内已实现的工作区表单承认来源标记；个人收件箱遵循员工身份，本机缓存使用桌面资料而非工作区地址。
 */
export function isScopedFormPath(path: string) {
    const detail = resourcePageAt(path);
    return (
        scopedPaths.has(path) ||
        (!!detail &&
            ["/resources/fixtures", "/resources/environments"].includes(detail.path) &&
            uuid.test(path.slice(detail.path.length + 1)))
    );
}

/**
 * 根据已验证的卡片能力选择固定页面目的地，两个宿主共享网页映射，桌面资源、证据及保留设置使用原生视图。
 */
export function formDestination(
    card: WorkspaceFormCard,
    platform: WorkspaceFormPlatform,
): WorkspaceFormDestination | undefined {
    if (!isWorkspaceFormCard(card)) return;
    const { workspaceId, capability } = card;
    if (platform === "desktop") {
        switch (capability) {
            case "ENVIRONMENT":
            case "FIXTURE":
                return { platform, workspaceId, tab: "resources", resourceKind: capability };
            case "HTTP_DATASET":
                return { platform, workspaceId, tab: "resources", resourceKind: "DATASET" };
            case "REPORT_EVIDENCE":
            case "WORKSPACE_AUDIT":
                return { platform, workspaceId, tab: "reports" };
            case "LOCAL_RETENTION":
                return { platform, workspaceId, tab: "settings" };
        }
    }
    const path = routes[capability];
    if (!path) return;
    const query = new URLSearchParams({ workspaceId, fromAgentForm: "1" });
    const href = capability === "NOTIFICATION_INBOX" ? path : `${path}${path.includes("?") ? "&" : "?"}${query}`;
    return platform === "web" ? { platform, workspaceId, href } : { platform, workspaceId, tab: "management", href };
}

/**
 * 桌面保留既有导航回调，由适配器按宿主类型把 Agent 业务引用解析成目标，并传递取消和关闭回调。
 */
export type DesktopFormLauncher = {
    platform: WorkspaceFormPlatform;
    open: (
        destination: WorkspaceFormDestination,
        reference: WorkspaceFormReference,
        signal: AbortSignal,
        onClose: () => void,
    ) => void;
};

export function adaptFormLauncher(launcher: DesktopFormLauncher): FormLauncher {
    return {
        supports: (card) => !!formDestination(card, launcher.platform),
        open(reference, signal, onClose) {
            const destination = formDestination({ type: "OPEN_WORKSPACE_FORM", ...reference }, launcher.platform);
            if (destination && !signal.aborted) launcher.open(destination, reference, signal, onClose);
        },
    };
}
