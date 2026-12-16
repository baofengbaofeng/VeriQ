/**
 * The Agent's display acknowledgement is produced only from replies that are genuinely visible and completed in the
 * current browser; closing the drawer and switching context cancel unfinished receipts.
 */
import { useEffect, useRef, type RefObject } from "react";
import type { AgentNotificationTarget } from "../../notifications/model";

/**
 * Each thread tracks acknowledged turns independently. Re-paging and scrolling out of the visible area do not
 * re-acknowledge, and after a failure a retry can occur on the next actual visibility change.
 */
export function useAgentReplyVisibility({
    messages,
    workspaceId,
    sessionId,
    displayed,
    signal,
    acknowledge,
}: {
    messages: RefObject<HTMLDivElement>;
    workspaceId: string;
    sessionId: string;
    displayed: boolean;
    signal: AbortSignal;
    acknowledge?: (target: AgentNotificationTarget, signal: AbortSignal) => Promise<void>;
}) {
    const acknowledged = useRef(new Set<string>());
    useEffect(() => {
        const container = messages.current;
        if (!container || !displayed || !acknowledge || signal.aborted) return;
        const controller = new AbortController();
        const active = AbortSignal.any([signal, controller.signal]);
        const visible = new Set<HTMLElement>();
        const observed = new Set<HTMLElement>();

        // Confirm only after the page has focus and the body has been clipped by the browser viewport and each scroll
        // container; a reply obscured by a modal waits for focus to return to the conversation.
        function confirmVisible() {
            if (document.visibilityState !== "visible" || !document.hasFocus() || active.aborted || !acknowledge)
                return;
            for (const node of visible) {
                const turnId = node.dataset.agentReply;
                if (!turnId || acknowledged.current.has(turnId) || node.closest('[aria-hidden="true"], [inert]'))
                    continue;
                acknowledged.current.add(turnId);
                void acknowledge({ workspaceId, sessionId, turnId }, active).catch(() => {
                    acknowledged.current.delete(turnId);
                });
            }
        }
        const observer = new IntersectionObserver((entries) => {
            for (const entry of entries) {
                if (!(entry.target instanceof HTMLElement)) continue;
                if (entry.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0) {
                    visible.add(entry.target);
                } else visible.delete(entry.target);
            }
            confirmVisible();
        });
        // Update observation targets only when reply nodes are added/removed or a running reply becomes complete;
        // pagination and new replies do not cancel the previous submission's display receipt.
        function reconcile() {
            if (!container) return;
            const nodes = new Set(container.querySelectorAll<HTMLElement>("[data-agent-reply]"));
            for (const node of observed) {
                if (nodes.has(node)) continue;
                observer.unobserve(node);
                observed.delete(node);
                visible.delete(node);
            }
            for (const node of nodes) {
                if (observed.has(node)) continue;
                observed.add(node);
                observer.observe(node);
            }
        }
        reconcile();
        const changes = new MutationObserver(reconcile);
        changes.observe(container, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["data-agent-reply"],
        });
        document.addEventListener("visibilitychange", confirmVisible);
        document.addEventListener("focusin", confirmVisible);
        window.addEventListener("focus", confirmVisible);
        return () => {
            controller.abort();
            observer.disconnect();
            changes.disconnect();
            document.removeEventListener("visibilitychange", confirmVisible);
            document.removeEventListener("focusin", confirmVisible);
            window.removeEventListener("focus", confirmVisible);
        };
    }, [acknowledge, displayed, messages, sessionId, signal, workspaceId]);
}
