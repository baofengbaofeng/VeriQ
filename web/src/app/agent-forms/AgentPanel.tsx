/**
 * The top bar anchors a floating conversation panel. Only an explicit draft shortcut creates a draft session.
 */
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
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
import { WebAgentFormHost } from "./WebAgentFormHost";
import { WebAgentWorkspaceView } from "../../features/agent/WebAgentWorkspaceView";
import { AgentModelControls } from "../../features/agent/ModelSettings";
import { acknowledgeAgentReply } from "../../features/notifications/transport";
import { AgentPanelResizeHandle } from "./AgentPanelResizeHandle";
import "./agent-panel.css";

const dockedAgent = "(min-width: 1920px)";

export function AgentPanel() {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { selected, signal } = useWorkspace();
    const agentWindow = useAgentWindow();
    const request = agentWindow?.request;
    const target = request?.target;
    const notification = target?.kind === "notification" ? target : undefined;
    const shortcut = target && !notification && target.workspaceId === selected ? request?.sequence : undefined;
    const recordAudit = useUiAudit();
    const onDismiss = useSheetDismissal();
    const [open, setOpen] = useState(false);
    const [panel, setPanel] = useState<HTMLDivElement | null>(null);
    const [height, setHeight] = useState<number>();
    const trigger = useRef<HTMLButtonElement>(null);
    const keepOutsideFocus = useRef(false);
    const owner = user?.id;
    // Each explicit shortcut starts with its own draft while automatic dismissal retains it.
    const conversationScope = owner && selected ? `${owner}/${selected}/${shortcut ?? "default"}` : undefined;
    const resume = useMemo<{ current: AgentPanelResume | undefined } | undefined>(
        () => (conversationScope && !signal?.aborted ? { current: undefined } : undefined),
        [conversationScope, signal],
    );
    const activeWorkspace = !notification || workspace?.id === notification.workspaceId ? workspace : undefined;
    const activeWorkspaceId = activeWorkspace?.id;
    useEffect(() => {
        if (request && (notification || shortcut !== undefined)) setOpen(true);
    }, [notification, request, shortcut]);
    useEffect(() => {
        if (target && target.kind !== "notification" && target.workspaceId !== selected) agentWindow?.clear();
    }, [agentWindow, selected, target]);
    useEffect(() => {
        if (open && activeWorkspaceId) recordAudit("viewAgent", "success", activeWorkspaceId);
    }, [activeWorkspaceId, open, recordAudit]);
    const adapters = useMemo(
        () => ({
            agent: new CloudAgentAdapter(selected),
            providers: new CloudAiAdapter(selected),
            reports: new CloudReportAdapter(selected),
        }),
        [selected],
    );
    if (!user) return null;
    const title = tx("Agent");
    const toggleLabel = tx(open ? "Close Agent window" : "Open Agent window");
    const close = tx("Close");
    function changeOpen(value: boolean) {
        setOpen(value);
        if (!value) {
            if (resume) resume.current = undefined;
            agentWindow?.clear();
        }
    }
    function dismissOutside() {
        keepOutsideFocus.current = true;
        setOpen(false);
        if (notification) agentWindow?.clear();
    }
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
                aria-describedby={undefined}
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
                        if (!(target instanceof Node && trigger.current?.contains(target))) dismissOutside();
                        return;
                    }
                    if (!panel) return;
                    // Closing a nested dialog can focus the page while Radix returns focus to its Agent trigger.
                    requestAnimationFrame(() => {
                        if (!panel.isConnected || window.matchMedia(dockedAgent).matches) return;
                        const active = panel.ownerDocument.activeElement;
                        if (
                            !(active instanceof HTMLElement) ||
                            panel.contains(active) ||
                            active.closest("[data-vq-dialog]")
                        ) {
                            return;
                        }
                        dismissOutside();
                    });
                }}
                onCloseAutoFocus={(event) => {
                    if (keepOutsideFocus.current) {
                        keepOutsideFocus.current = false;
                        event.preventDefault();
                    }
                }}
                onEscapeKeyDown={(event) => {
                    if (event.target instanceof Element && event.target.closest(".vq-agent-session-history")) {
                        event.preventDefault();
                        return;
                    }
                    if (event.isTrusted) onDismiss();
                }}
            >
                <div className="vq-agent-panel-header">
                    <Dialog.Title>
                        <span className="vq-agent-panel-emblem">
                            <svg aria-hidden="true" width="16" height="16"><use href={`${icons}#agent-assistant`} /></svg>
                        </span>
                        {title}
                    </Dialog.Title>
                    {activeWorkspace && (
                        <AgentModelControls
                            workspace={activeWorkspace}
                            owner={user.id}
                            adapter={adapters.agent}
                            providers={adapters.providers}
                            signal={signal}
                        />
                    )}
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
                <div className="vq-agent-panel-body">
                    <WorkspaceStatus inline />
                    {activeWorkspace && (
                        <WebAgentFormHost key={conversationScope} workspaceId={activeWorkspace.id} signal={signal}>
                            {(launcher) => (
                                <WebAgentWorkspaceView
                                    workspace={activeWorkspace}
                                    owner={user.id}
                                    ownerName={user.displayName}
                                    adapter={adapters.agent}
                                    providers={adapters.providers}
                                    reports={adapters.reports}
                                    parentSignal={signal}
                                    target={notification}
                                    initialPlanId={
                                        shortcut !== undefined && target?.kind === "plan" ? target.planId : undefined
                                    }
                                    context={
                                        shortcut !== undefined &&
                                        (target?.kind === "context" || target?.kind === "draft")
                                            ? target.context
                                            : undefined
                                    }
                                    contextMessage={
                                        shortcut !== undefined &&
                                        (target?.kind === "context" || target?.kind === "draft")
                                            ? target.prompt
                                            : undefined
                                    }
                                    contextSummary={shortcut !== undefined && target?.kind === "draft" ? target.summary : undefined}
                                    shortcutAttachments={
                                        shortcut !== undefined && target?.kind === "draft"
                                            ? target.attachments
                                            : undefined
                                    }
                                    resume={resume}
                                    onReplyVisible={acknowledgeAgentReply}
                                    formLauncher={launcher}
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
                        </WebAgentFormHost>
                    )}
                </div>
                {panel && <AgentPanelResizeHandle panel={panel} onResize={setHeight} />}
            </Dialog.Content>
        </Dialog.Root>
    );
}
