/**
 * Top bar Test Agent entry: a robot icon button triggers the right-side drawer, which carries the conversation view
 * shared with the desktop, replacing the previous sidebar menu entry.
 * Entering the drawer does not automatically create a session or request the model; when no workspace is currently
 * selected, only a directory status hint is shown.
 */
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Auth } from "../../features/accounts/auth-context";
import { tx, useAppLocale } from "../../i18n/locale";
import { Sheet } from "../../components";
import icons from "../../styles/admin-icons.svg?no-inline";
import { CloudAiAdapter } from "../../features/ai/adapters";
import { CloudReportAdapter } from "../../features/reports/adapters";
import { useWorkspaceDirectory, WorkspaceStatus } from "../../features/workspaces/WorkspaceDirectory";
import { useWorkspace } from "../../features/workspaces/WorkspaceContext";
import { CloudAgentAdapter } from "../../features/agent/adapters";
import { WebAgentFormHost } from "./WebAgentFormHost";
import { AgentWorkspaceView } from "../../features/agent/AgentWorkspaceView";
import { AgentModelControls } from "../../features/agent/ModelSettings";
import type { AgentNotificationTarget } from "../../features/notifications/model";
import { acknowledgeAgentReply } from "../../features/notifications/transport";

/**
 * The top bar only controls opening and closing of the conversation drawer; the drawer's current full-width state
 * directly determines whether the body uses the conversation sidebar or the compact selector, so two width states need
 * not be synchronized.
 */
export function AgentSheet({ target, clearTarget }: { target?: AgentNotificationTarget; clearTarget?: () => void }) {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { selected, signal } = useWorkspace();
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const activeWorkspace = !target || workspace?.id === target.workspaceId ? workspace : undefined;
    useEffect(() => {
        if (target) setOpen(true);
    }, [target]);
    const adapters = useMemo(
        () => ({
            agent: new CloudAgentAdapter(selected),
            providers: new CloudAiAdapter(selected),
            reports: new CloudReportAdapter(selected),
        }),
        [selected],
    );
    if (!user) return null;
    return (
        <>
            <button
                type="button"
                ref={trigger}
                className="vq-workspace-icon"
                aria-label={tx("Test Agent")}
                title={tx("Test Agent")}
                onClick={() => setOpen(true)}
            >
                <svg aria-hidden="true" width="20" height="20">
                    <use href={`${icons}#robot`} />
                </svg>
            </button>
            <Sheet
                open={open}
                onOpenChange={(value) => {
                    setOpen(value);
                    if (!value) clearTarget?.();
                }}
                title={tx("Test Agent")}
                size="third"
                resizable
                fallbackFocus={trigger}
                headerAction={
                    activeWorkspace && (
                        <AgentModelControls
                            workspace={activeWorkspace}
                            owner={user.id}
                            adapter={adapters.agent}
                            providers={adapters.providers}
                            signal={signal}
                        />
                    )
                }
            >
                {(wide) => (
                    <>
                        <WorkspaceStatus />
                        {activeWorkspace && (
                            <WebAgentFormHost
                                key={`${user.id}/${activeWorkspace.id}`}
                                workspaceId={activeWorkspace.id}
                                signal={signal}
                            >
                                {(launcher) => (
                                    <AgentWorkspaceView
                                        workspace={activeWorkspace}
                                        owner={user.id}
                                        ownerName={user.displayName}
                                        adapter={adapters.agent}
                                        providers={adapters.providers}
                                        reports={adapters.reports}
                                        parentSignal={signal}
                                        target={target}
                                        onReplyVisible={acknowledgeAgentReply}
                                        wide={wide}
                                        formLauncher={launcher}
                                        navigate={(runId) => (
                                            <Link to={`/reports?workspaceId=${activeWorkspace.id}&runId=${runId}`}>
                                                {tx("Open full report")}
                                            </Link>
                                        )}
                                    />
                                )}
                            </WebAgentFormHost>
                        )}
                    </>
                )}
            </Sheet>
        </>
    );
}
