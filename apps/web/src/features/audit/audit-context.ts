import { createContext, useContext } from "react";
import type { PlatformComponents } from "@veriq/contracts";
import type { UiAction } from "./ui-audit";

type Outcome = PlatformComponents["schemas"]["UiAuditEvent"]["outcome"];
export type Activity = (action: UiAction, outcome?: Outcome, workspaceId?: string) => void;
export const BrowserAudit = createContext<Activity>(() => {});

/**
 * Observation for Web pages outside the local host; shared native components perform no network operations when
 * this Provider is absent.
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
