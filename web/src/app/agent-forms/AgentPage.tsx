/**
 * The Web entry verifies the workspace specified by the link and provides an online conversation view shared with the
 * desktop. Loading the page link does not automatically create a session or request the model.
 */
import { useContext, useMemo } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { Auth } from "../../features/accounts/auth-context";
import { tx, useAppLocale } from "../../i18n/locale";
import { Panel } from "../../components/ui";
import { CloudAiAdapter } from "../../features/ai/adapters";
import { CloudReportAdapter } from "../../features/reports/adapters";
import { useWorkspaceDirectory, WorkspaceStatus } from "../../features/workspaces/WorkspaceDirectory";
import { useWorkspace } from "../../features/workspaces/WorkspaceContext";
import { CloudAgentAdapter } from "../../features/agent/adapters";
import { WebAgentFormHost } from "./WebAgentFormHost";
import { AgentWorkspaceView } from "../../features/agent/AgentWorkspaceView";
import { acknowledgeAgentReply } from "../../features/notifications/transport";

const isId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Open the conversation only after confirming the employee's membership in the target workspace. A manual switch
 * clears the plan identifier in the link and cancels all conversation requests of the previous workspace.
 */
export function AgentPage() {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace, requested } = useWorkspaceDirectory();
    const { selected, signal } = useWorkspace();
    const [params] = useSearchParams();
    const rawPlan = params.get("planId") ?? "";
    const initialPlan = requested && isId.test(rawPlan) ? rawPlan.toLowerCase() : undefined;
    const adapters = useMemo(
        () => ({
            agent: new CloudAgentAdapter(selected),
            providers: new CloudAiAdapter(selected),
            reports: new CloudReportAdapter(selected),
        }),
        [selected],
    );
    if (!user) return <Navigate to="/login" />;
    return (
        <Panel title={tx("Test Agent")}>
            <WorkspaceStatus />
            {workspace && (
                <WebAgentFormHost
                    key={`${user.id}/${workspace.id}/${initialPlan ?? ""}`}
                    workspaceId={workspace.id}
                    signal={signal}
                >
                    {(launcher) => (
                        <AgentWorkspaceView
                            workspace={workspace}
                            owner={user.id}
                            ownerName={user.displayName}
                            adapter={adapters.agent}
                            providers={adapters.providers}
                            reports={adapters.reports}
                            onReplyVisible={acknowledgeAgentReply}
                            parentSignal={signal}
                            initialPlanId={initialPlan}
                            formLauncher={launcher}
                            navigate={(runId) => (
                                <Link to={`/reports?workspaceId=${workspace.id}&runId=${runId}`}>
                                    {tx("Open full report")}
                                </Link>
                            )}
                        />
                    )}
                </WebAgentFormHost>
            )}
        </Panel>
    );
}
