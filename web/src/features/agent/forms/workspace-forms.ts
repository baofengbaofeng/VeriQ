import type { PlatformComponents } from "@veriq/contracts";

export type WorkspaceFormCard = PlatformComponents["schemas"]["AgentWorkspaceForm"];
export type WorkspaceCapability = WorkspaceFormCard["capability"];

const labels = {
    ENVIRONMENT: ["配置执行环境", "Configure execution environments"],
    FIXTURE: ["编辑测试夹具", "Edit test fixtures"],
    HTTP_DATASET: ["配置 HTTP 数据集", "Configure HTTP datasets"],
    AUTH_CREDENTIALS: ["管理身份与固定凭证版本", "Manage identities and credential versions"],
    DEVICE_ACCESS: ["管理设备批准和共享", "Manage device approval and sharing"],
    DEVICE_CREDENTIAL_DELIVERY: ["查看设备凭证投递设置", "Review device credential delivery"],
    CI_PLAN_TOKENS: ["管理 CI 服务账号和计划令牌", "Manage CI service accounts and plan tokens"],
    WORKSPACE_MEMBERS: ["管理工作区成员和角色", "Manage workspace members and roles"],
    AI_PROVIDERS: ["管理模型供应商和预算", "Manage model providers and budgets"],
    NOTIFICATION_INBOX: ["查看我的通知", "View my notifications"],
    WORKSPACE_ARCHIVE: ["查看工作区归档设置", "Review workspace archive settings"],
    REPORT_EVIDENCE: ["查看报告证据下载", "Review report evidence downloads"],
    WORKSPACE_AUDIT: ["查看工作区审计记录", "View workspace audit records"],
    LOCAL_RETENTION: ["查看本机保留期清理设置", "Review this device’s retention settings"],
} as const satisfies Record<WorkspaceCapability, readonly [string, string]>;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export type WorkspaceFormReference = {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    capability: WorkspaceCapability;
};
export type FormLauncher = {
    href?: (reference: WorkspaceFormReference) => string | undefined;
    supports: (card: WorkspaceFormCard) => boolean;
    open: (reference: WorkspaceFormReference, signal: AbortSignal, onClose: () => void, trigger?: HTMLElement) => void;
};

/**
 * Validate shape even when reading historical turns, so old data or unapproved enums cannot produce a button; ignore
 * the prototype chain to avoid mistaking object methods for product capabilities.
 */
export function isWorkspaceFormCard(value: unknown): value is WorkspaceFormCard {
    if (!value || typeof value !== "object") return false;
    return (
        "type" in value &&
        value.type === "OPEN_WORKSPACE_FORM" &&
        "workspaceId" in value &&
        typeof value.workspaceId === "string" &&
        uuid.test(value.workspaceId) &&
        "capability" in value &&
        typeof value.capability === "string" &&
        Object.hasOwn(labels, value.capability)
    );
}

/**
 * The label corresponds to the specific recommended action and identifies only the business entry; final options,
 * available resources, and confirmation state are all shown by the signed-in domain form.
 */
export function formLabel(capability: WorkspaceCapability, language: "zh" | "en") {
    return labels[capability][language === "zh" ? 0 : 1];
}

/**
 * Re-read the current private turn before opening; discard this navigation if response ownership, card enum, or UI
 * lifetime changes, so a new workspace does not inherit an old intent.
 */
export async function authorizeWorkspaceForm(
    card: WorkspaceFormCard,
    workspaceId: string,
    signal: AbortSignal,
    authorize: () => Promise<WorkspaceFormCard>,
) {
    if (signal.aborted || !isWorkspaceFormCard(card) || card.workspaceId !== workspaceId) return;
    const current = await authorize();
    if (signal.aborted) return;
    if (
        !isWorkspaceFormCard(current) ||
        current.workspaceId !== workspaceId ||
        current.capability !== card.capability
    ) {
        throw new Error("AGENT_FORM_CHANGED");
    }
    return current;
}
