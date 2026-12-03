import { createContext, useContext } from "react";
import type { PlatformComponents } from "@veriq/contracts";
import type { UiAction } from "./ui-audit";

type Outcome = PlatformComponents["schemas"]["UiAuditEvent"]["outcome"];
export type Activity = (action: UiAction, outcome?: Outcome, workspaceId?: string) => void;
export const BrowserAudit = createContext<Activity>(() => {});

/**
 * 本机宿主之外的 Web 页面观察；共享原生组件没有此 Provider 时不执行网络操作。
 */
export const useUiAudit = () => useContext(BrowserAudit);

export async function copyForAudit(
    capture: Activity,
    action: "copyWorkspaceId" | "copyInvitationLink" | "copyPasswordResetLink" | "copyAgentReply",
    text: string,
    workspaceId?: string,
): Promise<void> {
    try {
        await navigator.clipboard.writeText(text);
    } catch (error) {
        capture(action, "failure", workspaceId);
        throw error;
    }
    capture(action, "success", workspaceId);
}
