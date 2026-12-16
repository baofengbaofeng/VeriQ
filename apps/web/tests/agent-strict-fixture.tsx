import "../src/app/register-locales";
/**
 * The browser fixture mounts the shared conversation view through a real employee session and workspace
 * interfaces, reusing the React strict-mode effect replay enabled by the desktop.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { accountApi } from "../src/features/accounts/adapters";
import { workspaceApi } from "../src/features/workspaces/adapters";
import { AgentWorkspaceView } from "../src/features/agent/AgentWorkspaceView";
import { AgentModelControls } from "../src/features/agent/ModelSettings";
import { CloudAgentAdapter } from "../src/features/agent/adapters";
import { CloudAiAdapter } from "../src/features/ai/adapters";
import { CloudReportAdapter } from "../src/features/reports/adapters";
import { AppLocaleProvider } from "../src/i18n/locale-ui";

/**
 * Before mounting, the current real session refreshes the in-memory anti-forgery token; the fixture prepares
 * only the rendering environment, and business requests still enter the same Cookie transport.
 */
async function mount() {
    const workspaceId = new URLSearchParams(location.search).get("workspaceId");
    const root = document.getElementById("root");
    if (!workspaceId || !root) throw new Error("Missing Agent fixture context");
    const session = await accountApi.session();
    const workspace = await workspaceApi.workspace(workspaceId);
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    Object.assign(window, {
        refetchAgentSettings: () =>
            cache.refetchQueries({
                queryKey: ["workspace", workspaceId, "agent", session.user.id, "settings"],
                exact: true,
                type: "active",
            }),
    });
    createRoot(root).render(
        <StrictMode>
            <QueryClientProvider client={cache}>
                <AppLocaleProvider>
                    <AgentModelControls
                        workspace={workspace}
                        owner={session.user.id}
                        adapter={new CloudAgentAdapter(workspaceId)}
                        providers={new CloudAiAdapter(workspaceId)}
                    />
                    <AgentWorkspaceView
                        workspace={workspace}
                        owner={session.user.id}
                        archivedFilter
                        adapter={new CloudAgentAdapter(workspaceId)}
                        providers={new CloudAiAdapter(workspaceId)}
                        reports={new CloudReportAdapter(workspaceId)}
                        navigate={() => null}
                    />
                </AppLocaleProvider>
            </QueryClientProvider>
        </StrictMode>,
    );
}

void mount();
