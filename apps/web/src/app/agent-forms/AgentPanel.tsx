/**
 * The top bar anchors a floating conversation panel. Only an explicit draft shortcut creates a draft session.
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { DesktopHost } from "../desktop-host";
import { PreferenceNotice } from "../AccountPreferences";
import { Link, useLocation, useNavigate } from "react-router-dom";
import * as Dialog from "@radix-ui/react-dialog";
import { focusDialogOnOpen } from "@veriq/ui";
import { Auth } from "../../features/accounts/auth-context";
import { tx, useAppLocale } from "../../i18n/locale";
import { Button, IconButton } from "../../components/Button";
import { useSheetDismissal } from "../../components/sheet-interaction";
import icons from "../../styles/admin-icons.svg?no-inline";
import { CloudAiAdapter } from "../../features/ai/adapters";
import { CloudReportAdapter } from "../../features/reports/adapters";
import { useWorkspaceDirectory, WorkspaceStatus } from "../../features/workspaces/WorkspaceDirectory";
import { useWorkspace } from "../../features/workspaces/WorkspaceContext";
import { CloudAgentAdapter } from "../../features/agent/adapters";
import { useAgentWindow } from "../../features/agent/agent-window";
import { useUiAudit } from "../../features/audit/audit-context";
import type { AgentPanelResume } from "../../features/agent/AgentWorkspaceView";
import { useWebFormLauncher, webFormHref } from "./WebAgentFormHost";
import { WebAgentWorkspaceView } from "../../features/agent/WebAgentWorkspaceView";
import { acknowledgeAgentReply } from "../../features/notifications/transport";
import { AgentPanelResizeHandle } from "./AgentPanelResizeHandle";
import "./agent-panel.css";

const dockedAgent = "(min-width: 1920px)";

export function AgentPanel() {
    useAppLocale();
    const { user } = useContext(Auth);
    const desktop = useContext(DesktopHost);
    const docked = desktop?.docked;
    const navigate = useNavigate();
    const { workspace, loading, requested } = useWorkspaceDirectory();
    const { selected, signal } = useWorkspace();
    const agentWindow = useAgentWindow();
    const request = agentWindow?.request;
    const target = request?.target;
    const notification = target?.kind === "notification" ? target : undefined;
    const draft = target?.kind === "draft" && target.workspaceId === selected ? target : undefined;
    const shortcut = draft ? request?.sequence : undefined;
    const recordAudit = useUiAudit();
    const onDismiss = useSheetDismissal();
    const owner = user?.id;
    const preferenceKey = owner ? `veriq.agent-panel.open.${owner}` : undefined;
    const [floating, setOpen] = useState(() => {
        try {
            return !!preferenceKey && sessionStorage.getItem(preferenceKey) === "1";
        } catch {
            return false;
        }
    });
    const open = !!docked || floating;
    const setPanelOpen = useCallback(
        (value: boolean) => {
            setOpen(value);
            if (!preferenceKey) return;
            try {
                sessionStorage.setItem(preferenceKey, value ? "1" : "0");
            } catch {
                // The current window still works when browser storage is unavailable.
            }
        },
        [preferenceKey],
    );
    const [panel, setPanel] = useState<HTMLDivElement | null>(null);
    const [height, setHeight] = useState<number>();
    const trigger = useRef<HTMLButtonElement>(null);
    const keepOutsideFocus = useRef(false);
    // Each explicit shortcut starts with its own draft while automatic dismissal retains it.
    const conversationScope = owner && selected ? `${owner}/${selected}/${shortcut ?? "default"}` : undefined;
    const panelResume = useMemo<{ current: AgentPanelResume | undefined } | undefined>(
        () => (conversationScope && !signal?.aborted ? { current: undefined } : undefined),
        [conversationScope, signal],
    );
    const resume = desktop?.resume ?? panelResume;
    // Same-space links revalidate the page. Keep the conversation mounted until that read settles.
    const previous = useRef(workspace);
    useEffect(() => {
        if (workspace || !loading) previous.current = workspace;
    }, [workspace, loading]);
    const current =
        docked && loading && requested === selected && previous.current?.id === selected ? previous.current : workspace;
    const activeWorkspace = !notification || current?.id === notification.workspaceId ? current : undefined;
    const activeWorkspaceId = activeWorkspace?.id;
    useEffect(() => {
        if (request && (notification || shortcut !== undefined)) setPanelOpen(true);
    }, [notification, request, setPanelOpen, shortcut]);
    useEffect(() => {
        if (target && target.kind !== "notification" && target.workspaceId !== selected) agentWindow?.clear();
    }, [agentWindow, selected, target]);
    useEffect(() => {
        if (open && activeWorkspaceId) recordAudit("viewAgent", "success", activeWorkspaceId);
    }, [activeWorkspaceId, open, recordAudit]);
    const adapters = useMemo(
        () => ({
            agent: desktop?.conversation ?? new CloudAgentAdapter(selected),
            providers: new CloudAiAdapter(selected),
            reports: desktop?.reports ?? new CloudReportAdapter(selected),
        }),
        [selected, desktop?.conversation, desktop?.reports],
    );
    const web = useWebFormLauncher(selected);
    const location = useLocation();
    const pendingForm = useRef<{ source: AbortSignal; close: () => void; trigger?: HTMLElement }>();
    useEffect(() => {
        const pending = pendingForm.current;
        if (!docked || !pending) return;
        if (location.pathname === "/agent") {
            pendingForm.current = undefined;
            if (!pending.source.aborted) {
                pending.close();
                pending.trigger?.focus();
            }
            return;
        }
        if (!location.state?.agentForm && location.pathname !== "/local-retention") return;
        const dismiss = () => void navigate("/agent", { replace: true });
        if (pending.source.aborted) dismiss();
        pending.source.addEventListener("abort", dismiss);
        return () => pending.source.removeEventListener("abort", dismiss);
    }, [docked, location, navigate]);
    const formLauncher: typeof web = desktop
        ? {
              href: (reference) =>
                  reference.capability === "LOCAL_RETENTION" ? "/local-retention" : webFormHref(reference),
              supports: (card) => card.capability === "LOCAL_RETENTION" || web.supports(card),
              open(reference, source, close, trigger) {
                  if (source.aborted || reference.workspaceId !== selected) return;
                  if (docked) pendingForm.current = { source, close, trigger };
                  if (reference.capability === "LOCAL_RETENTION") void navigate("/local-retention");
                  else web.open(reference, source, close, trigger);
              },
          }
        : web;
    if (!user) return null;
    const title = tx("Agent");
    const toggleLabel = tx(open ? "Close Agent window" : "Open Agent window");
    const close = tx("Close");
    function changeOpen(value: boolean) {
        setPanelOpen(value);
        if (!value) {
            if (resume) resume.current = undefined;
            agentWindow?.clear();
        }
    }
    function suspendPanel(keepFocus: boolean) {
        keepOutsideFocus.current = keepFocus;
        setPanelOpen(false);
        if (notification) agentWindow?.clear();
    }
    const body = (
        <div className="vq-agent-panel-body">
            {!activeWorkspace && <WorkspaceStatus inline />}
            {activeWorkspace && (
                <WebAgentWorkspaceView
                    key={conversationScope}
                    workspace={activeWorkspace}
                    owner={user.id}
                    ownerName={user.displayName}
                    onConfigure={() => {
                        if (!docked) changeOpen(false);
                        void navigate("/workspaces?tab=agent-settings");
                    }}
                    adapter={adapters.agent}
                    providers={adapters.providers}
                    reports={adapters.reports}
                    parentSignal={signal}
                    target={notification}
                    context={draft?.context}
                    contextMessage={draft?.prompt}
                    contextSummary={draft?.summary}
                    shortcut={draft}
                    resume={resume}
                    onReplyVisible={acknowledgeAgentReply}
                    formLauncher={formLauncher}
                    navigate={(runId) => (
                        <Link
                            className="vq-btn vq-btn-ghost"
                            to={`/reports?workspaceId=${activeWorkspace.id}&runId=${runId}`}
                        >
                            {tx("Open full report")}
                        </Link>
                    )}
                />
            )}
        </div>
    );
    if (docked)
        return (
            <section className="vq-desktop-chat" aria-label={title} tabIndex={-1}>
                <PreferenceNotice />
                {body}
            </section>
        );
    return (
        <Dialog.Root open={open} modal={false} onOpenChange={changeOpen}>
            <Dialog.Trigger asChild>
                <Button
                    ref={trigger}
                    tone="ghost"
                    size="regular"
                    className="vq-agent-toggle"
                    onClick={(event) => {
                        if (open && event.isTrusted) onDismiss();
                    }}
                >
                    <svg aria-hidden="true" width="16" height="16">
                        <use href={`${icons}#agent-assistant`} />
                    </svg>
                    {toggleLabel}
                </Button>
            </Dialog.Trigger>
            <Dialog.Content
                ref={setPanel}
                onOpenAutoFocus={focusDialogOnOpen}
                className="vq-agent-panel"
                style={{ blockSize: height }}
                onInteractOutside={(event) => {
                    const target = event.target;
                    // Shared feedback opens in its own portal while an Agent action is still running.
                    if (
                        window.matchMedia(dockedAgent).matches ||
                        (target instanceof Element && target.closest('[data-vq-dialog="feedback"]'))
                    ) {
                        event.preventDefault();
                        return;
                    }
                    event.preventDefault();
                    if (event.detail.originalEvent.type !== "focusin") {
                        if (!(target instanceof Node && trigger.current?.contains(target))) suspendPanel(true);
                        return;
                    }
                    if (!panel) return;
                    // Closing a nested dialog can focus the page while Radix returns focus to its Agent trigger.
                    requestAnimationFrame(() => {
                        if (!panel.isConnected || window.matchMedia(dockedAgent).matches) return;
                        const active = panel.ownerDocument.activeElement;
                        if (
                            !(active instanceof HTMLElement) ||
                            // The toggle owns explicit close, including discarding the retained draft.
                            trigger.current?.contains(active) ||
                            panel.contains(active) ||
                            active.closest("[data-vq-dialog]")
                        ) {
                            return;
                        }
                        suspendPanel(true);
                    });
                }}
                onCloseAutoFocus={(event) => {
                    if (keepOutsideFocus.current) {
                        keepOutsideFocus.current = false;
                        event.preventDefault();
                    }
                }}
                onEscapeKeyDown={(event) => {
                    event.preventDefault();
                    if (event.target instanceof Element && event.target.closest(".vq-agent-session-history")) {
                        return;
                    }
                    if (event.isTrusted) onDismiss();
                    // Escape keeps the draft like outside dismissal but returns focus to the window trigger.
                    suspendPanel(false);
                }}
            >
                <div className="vq-agent-panel-header">
                    <div className="vq-agent-panel-identity">
                        <span className="vq-agent-panel-emblem">
                            <svg aria-hidden="true" width="16" height="16">
                                <use href={`${icons}#agent-assistant`} />
                            </svg>
                        </span>
                        <div className="vq-agent-panel-heading">
                            <Dialog.Title>{title}</Dialog.Title>
                            <Dialog.Description className="vq-dialog-intro vq-agent-intro">
                                {tx("Discuss tests and analyze workspace results with the Agent.")}
                            </Dialog.Description>
                        </div>
                    </div>
                    <div className="vq-agent-panel-actions">
                        <Dialog.Close asChild>
                            <IconButton
                                tone="ghost"
                                aria-label={close}
                                tooltip={close}
                                onClick={(event) => {
                                    if (event.isTrusted) onDismiss();
                                }}
                            >
                                <svg aria-hidden="true" width="16" height="16">
                                    <use href={`${icons}#close`} />
                                </svg>
                            </IconButton>
                        </Dialog.Close>
                    </div>
                </div>
                {body}
                {panel && <AgentPanelResizeHandle panel={panel} onResize={setHeight} />}
            </Dialog.Content>
        </Dialog.Root>
    );
}
