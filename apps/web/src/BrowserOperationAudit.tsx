import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import type { PlatformComponents } from "@veriq/contracts";
import { request } from "./api";
import { browserLog } from "./browser-logging";
import { useWorkspace } from "./features/workspaces/WorkspaceContext";
import { browserAuditAccount, browserAuditRoute, UiAuditQueue, type UiAction } from "./ui-audit";

type Outcome = PlatformComponents["schemas"]["UiAuditEvent"]["outcome"];
type Activity = (action: UiAction, outcome?: Outcome, workspaceId?: string) => void;
const BrowserAudit = createContext<Activity>(() => {});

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

export function BrowserOperationAudit({ accountId, children }: { accountId: string | undefined; children: ReactNode }) {
    const { pathname } = useLocation();
    const { selected } = useWorkspace();
    const initial = useRef({ path: "", workspace: "" });
    const flushNow = useRef<() => void>(() => {});
    const queue = useMemo(() => {
        if (!browserAuditAccount(accountId)) return;
        let storage: Storage | undefined;
        try {
            storage = window.localStorage;
        } catch {
            // 隐私模式仍可在当前窗口中发送。
        }
        return new UiAuditQueue(accountId, storage);
    }, [accountId]);

    useEffect(() => {
        if (!queue) return;
        const lifetime = new AbortController();
        let writing = false;
        let retryAt = 0;
        let scheduled: number | undefined;
        const flush = async () => {
            if (lifetime.signal.aborted || writing || Date.now() < retryAt || !navigator.onLine) return;
            const batch = queue.batch();
            const first = batch.events[0];
            if (!first) return;
            writing = true;
            try {
                const receipt = await request<{ accepted: string[] }>(
                    "/audit/ui-events",
                    "POST",
                    batch,
                    AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)]),
                    { "x-trace-id": first.id.replaceAll("-", "") },
                );
                if (!lifetime.signal.aborted && !queue.acknowledge(batch, receipt.accepted))
                    retryAt = Date.now() + 15_000;
            } catch {
                retryAt = Date.now() + 15_000;
            } finally {
                writing = false;
            }
        };
        const schedule = () => {
            if (scheduled !== undefined) return;
            scheduled = window.setTimeout(() => {
                scheduled = undefined;
                void flush();
            }, 200);
        };
        const online = () => {
            retryAt = 0;
            schedule();
        };
        flushNow.current = schedule;
        schedule();
        const timer = window.setInterval(schedule, 5_000);
        window.addEventListener("online", online);
        return () => {
            lifetime.abort();
            window.removeEventListener("online", online);
            window.clearInterval(timer);
            if (scheduled !== undefined) window.clearTimeout(scheduled);
            flushNow.current = () => {};
        };
    }, [queue]);

    const capture = useCallback<Activity>(
        (action, outcome = "success", workspaceId = browserAuditRoute(pathname)?.scoped ? selected : "") => {
            try {
                queue?.record(action, outcome, workspaceId);
            } catch {
                browserLog("ERROR", "_undef", { event: "audit.record_failed", operation: action });
            }
            flushNow.current();
        },
        [pathname, queue, selected],
    );

    useEffect(() => {
        if (!queue) {
            initial.current = { path: "", workspace: "" };
            return;
        }
        const route = browserAuditRoute(pathname);
        if (route && initial.current.path !== pathname) capture(route.action, "success", route.scoped ? selected : "");
        if (initial.current.workspace && selected && initial.current.workspace !== selected)
            capture("switchWorkspace", "success", selected);
        initial.current = { path: pathname, workspace: selected };
    }, [capture, pathname, queue, selected]);

    return <BrowserAudit.Provider value={capture}>{children}</BrowserAudit.Provider>;
}
