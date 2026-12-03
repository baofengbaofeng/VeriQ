import type { PlatformComponents } from "@veriq/contracts";
import { resourcePages } from "../resources/resource-routes";

type Schemas = PlatformComponents["schemas"];
type UiEvent = Schemas["UiAuditEvent"];
type Batch = Schemas["UiAuditBatch"];
export type UiAction = UiEvent["action"];
type Outcome = UiEvent["outcome"];
export const auditActions = [
    "viewAccount",
    "viewUserDirectory",
    "viewSystemAudit",
    "viewWorkspaces",
    "viewRuntimeDirectory",
    "viewResources",
    "viewResource",
    "viewAgent",
    "viewAiProviders",
    "viewReports",
    "viewRunReport",
    "viewWorkspaceAudit",
    "viewMcpReview",
    "viewNotifications",
    "viewExecutionPlans",
    "switchWorkspace",
    "dismissSheet",
    "copyWorkspaceId",
    "copyInvitationLink",
    "copyPasswordResetLink",
    "copyAgentReply",
] as const satisfies readonly UiAction[];

const actions = new Set<string>(auditActions);
const outcomes = new Set<string>(["success", "failure", "denied", "aborted"]);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const browserAuditAccount = (identity: string | undefined): identity is string =>
    identity !== undefined && uuid.test(identity);
const utcInstant = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
const MAX_BATCH = 50;
type StorageAccess = Pick<Storage, "getItem" | "setItem" | "removeItem" | "length" | "key">;

const publicRoutes = new Map<string, UiAction>([
    ["/account", "viewAccount"],
    ["/admin/users", "viewUserDirectory"],
    ["/admin/audit", "viewSystemAudit"],
    ["/workspaces", "viewWorkspaces"],
    ["/notifications", "viewNotifications"],
]);
const scopedRoutes = new Map<string, UiAction>([
    ["/runtimes", "viewRuntimeDirectory"],
    ["/agent", "viewAgent"],
    ["/ai", "viewAiProviders"],
    ["/reports", "viewReports"],
    ["/reports/audit", "viewWorkspaceAudit"],
    ["/execution-plans", "viewExecutionPlans"],
    ["/integrations/mcp/review", "viewMcpReview"],
]);

/**
 * 浏览器原始路径只在本地匹配固定页面类型，返回的动作及作用域不包含路径原文、参数或片段。
 */
export function browserAuditRoute(value: string): { action: UiAction; scoped: boolean } | undefined {
    const path = value.toLowerCase().replace(/\/$/, "");
    const global = publicRoutes.get(path);
    if (global) return { action: global, scoped: false };
    const scoped = scopedRoutes.get(path);
    if (scoped) return { action: scoped, scoped: true };
    for (const { path: base } of Object.values(resourcePages)) {
        if (path === base) return { action: "viewResources", scoped: true };
        if (path.startsWith(base + "/") && uuid.test(path.slice(base.length + 1)))
            return { action: "viewResource", scoped: true };
    }
}

function readEvent(value: string | null, id: string): UiEvent | undefined {
    if (!value || !uuid.test(id)) return;
    try {
        const event = JSON.parse(value) as Partial<UiEvent> | null;
        if (!event || event.id !== id || !actions.has(event.action ?? "") || !outcomes.has(event.outcome ?? "")) return;
        if (!event.occurredAt || !utcInstant.test(event.occurredAt) || !Number.isFinite(Date.parse(event.occurredAt)))
            return;
        return {
            id,
            action: event.action!,
            outcome: event.outcome!,
            occurredAt: event.occurredAt,
            ...(typeof event.workspaceId === "string" && uuid.test(event.workspaceId)
                ? { workspaceId: event.workspaceId }
                : {}),
        };
    } catch {
        // 本地记录解码失败时略过该事件，发送批次只接收通过固定动作、结果和时间检查的事件投影。
    }
}

/**
 * 事件按员工和编号分键保存，多窗口可以重新发送同一事件而不覆写同一员工的其他待送达记录。
 */
export class UiAuditQueue {
    private readonly prefix: string;
    private readonly volatile = new Map<string, UiEvent>();

    constructor(
        private readonly accountId: string,
        private readonly storage: StorageAccess | undefined,
    ) {
        this.prefix = `veriq.audit.ui.${accountId}.`;
    }

    record(action: UiAction, outcome: Outcome, workspaceId?: string): void {
        const event: UiEvent = {
            id: crypto.randomUUID(),
            occurredAt: new Date().toISOString(),
            action,
            outcome,
            ...(workspaceId && uuid.test(workspaceId) ? { workspaceId } : {}),
        };
        if (this.storage) {
            try {
                this.storage.setItem(this.prefix + event.id, JSON.stringify(event));
                return;
            } catch {
                // 浏览器存储写入被拒绝后，事件改存本窗口的有界内存队列，本次会话仍可继续向服务器补传。
            }
        }
        if (this.volatile.size < 1000) this.volatile.set(event.id, event);
    }

    batch(): Batch {
        const events = new Map(this.volatile);
        try {
            const storage = this.storage;
            if (storage) {
                for (let index = 0; index < storage.length; index += 1) {
                    const key = storage.key(index);
                    if (!key?.startsWith(this.prefix)) continue;
                    const id = key.slice(this.prefix.length);
                    const event = readEvent(storage.getItem(key), id);
                    if (event) events.set(id, event);
                }
            }
        } catch {
            // 读取浏览器存储出错时仍保留内存中的事件，将已收集记录按时间和事件编号排序后分批发送。
        }
        return {
            accountId: this.accountId,
            events: [...events.values()]
                .sort(
                    (left, right) => left.occurredAt.localeCompare(right.occurredAt) || left.id.localeCompare(right.id),
                )
                .slice(0, MAX_BATCH),
        };
    }

    acknowledge(batch: Batch, ids: readonly string[]): boolean {
        const accepted = new Set(ids);
        if (
            batch.accountId !== this.accountId ||
            ids.length !== batch.events.length ||
            accepted.size !== ids.length ||
            batch.events.some(({ id }) => !accepted.has(id))
        )
            return false;
        for (const id of accepted) {
            this.volatile.delete(id);
            try {
                this.storage?.removeItem(this.prefix + id);
            } catch {
                // 确认批次后即使本地删除失败，后续重放仍使用原事件编号，已经落账的记录由服务端按事件编号去重。
            }
        }
        return true;
    }
}
