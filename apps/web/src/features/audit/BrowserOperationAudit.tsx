import { useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { BrowserAudit, type Activity } from "./audit-context";
import { request } from "../../transport/api";
import { browserLog } from "../../transport/browser-logging";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { browserAuditAccount, browserAuditRoute, UiAuditQueue } from "./ui-audit";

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
            // When the browser forbids reading local storage, use the current account's in-memory queue; audit
            // events can keep being submitted as long as the window remains open.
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
