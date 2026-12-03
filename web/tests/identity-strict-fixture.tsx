import "../src/app/register-locales";
/**
 * Replay React request effects with real session and workspace network adapters, keeping authorization
 * boundaries for authentication configuration editing and credential metadata consistent with the admin console.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { accountApi } from "../src/features/accounts/adapters";
import { workspaceApi } from "../src/features/workspaces/adapters";
import { IdentityManager } from "../src/features/workspaces/identities/IdentityManager";
import { CloudIdentityAdapter } from "../src/features/workspaces/identities/identity-adapter";
import { AppLocaleProvider } from "../src/i18n/locale-ui";
import "../src/styles/style.css";
import "../src/styles/admin.css";
import "../src/styles/web-theme.css";

/**
 * Mount only after reading the real employee session and target space membership; network requests continue
 * through existing adapters, injecting no simulated list as success evidence.
 */
async function mount() {
    const workspaceId = new URLSearchParams(location.search).get("workspaceId");
    const root = document.getElementById("root");
    if (!workspaceId || !root) throw new Error("Missing credential fixture context");
    await accountApi.session();
    const workspace = await workspaceApi.workspace(workspaceId);
    if (workspace.archived || !["OWNER", "ADMIN"].includes(workspace.role))
        throw new Error("Missing fixture authority");
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    createRoot(root).render(
        <StrictMode>
            <QueryClientProvider client={cache}>
                <AppLocaleProvider>
                    <IdentityManager adapter={new CloudIdentityAdapter(workspaceId)} workspaceId={workspaceId} />
                </AppLocaleProvider>
            </QueryClientProvider>
        </StrictMode>,
    );
}

void mount();
