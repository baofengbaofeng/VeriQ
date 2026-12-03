import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppLocaleProvider, setAppLanguage } from "@veriq/web/desktop";
import { RetentionPanel } from "../src/renderer/features/settings/RetentionPanel";
import "../../web/src/styles/style.css";
import "../../web/src/styles/admin.css";
import "../src/renderer/style.css";
const workspaceId = "11111111-1111-4111-8111-111111111111";
let resolveWork: (value?: unknown) => void, rejectWork: (error: Error) => void;
const control = {
    calls: 0,
    finish: () =>
        resolveWork({
            examinedRuns: 3,
            rawRetiredRuns: 1,
            metadataRetiredRuns: 0,
            bundlesRetired: 1,
            retained: 2,
            hasMore: true,
        }),
    finishDevice: () => resolveWork({ name: "Test device", status: "ONLINE", trustStatus: "MANAGED" }),
    fail: () => rejectWork(new Error("AGENT_BUSY")),
    unmount: () => {},
};
const deferred = () => {
    control.calls++;
    return new Promise((resolve, reject) => {
        resolveWork = resolve;
        rejectWork = reject;
    });
};
Object.assign(window, {
    rendererControl: control,
    veriq: {
        state: async () => ({ origin: "https://veriq.example", sourceWorkbench: false, version: "test" }),
        configure: deferred,
        local: deferred,
    },
});
const { App } = await import("../src/renderer/app/App");
await setAppLanguage(new URLSearchParams(location.search).get("lang") ?? "en");
function Fixture() {
    const [mounted, setMounted] = useState(true);
    const [client] = useState(() => new QueryClient());
    control.unmount = () => setMounted(false);
    return (
        <QueryClientProvider client={client}>
            <AppLocaleProvider>
                {mounted &&
                    (new URLSearchParams(location.search).has("retention") ? (
                        <RetentionPanel
                            workspaceId={workspaceId}
                            unavailable={false}
                            onCompleted={async () => {
                                if (new URLSearchParams(location.search).has("refresh-failure"))
                                    throw new Error("REFRESH_FAILED");
                            }}
                        />
                    ) : (
                        <App />
                    ))}
            </AppLocaleProvider>
        </QueryClientProvider>
    );
}
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
    <StrictMode>
        <Fixture />
    </StrictMode>,
);
