import { requirePresent } from "@veriq/contracts/required";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installDesktopTransport } from "./ipc/adapters";
import { AppLocaleProvider, installBrowserDiagnostics } from "@veriq/web/desktop";
import { App } from "./app/App";
import "@veriq/web/desktop.css";
import "./style.css";

/**
 * The desktop entry installs the restricted host transport before mounting the shared business view, and the query
 * cache belongs to this window and forbids implicit write retries; static CSS and workers are provided by the build
 * artifact, and page startup does not depend on the control platform being online.
 */
installBrowserDiagnostics("desktop.renderer");
installDesktopTransport();
const theme = localStorage.getItem("veriq.theme");
if (theme === "dark" || theme === "light") {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
}
const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 }, mutations: { retry: false } },
});
createRoot(requirePresent(document.getElementById("root"))).render(
    <QueryClientProvider client={client}>
        <AppLocaleProvider>
            <App />
        </AppLocaleProvider>
    </QueryClientProvider>,
);
