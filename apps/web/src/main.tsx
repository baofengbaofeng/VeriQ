import { requirePresent } from "@veriq/contracts/required";
import "./app/register-locales";
import { createRoot } from "react-dom/client";
import { BrowserRouter, useMatch } from "react-router-dom";
import { ConsoleApp } from "./app/ConsoleApp";
import { installBrowserDiagnostics } from "./transport/browser-logging";
import { AccessibilityNavigation, AppLocaleProvider } from "./i18n/locale-ui";
import { lazy, Suspense } from "react";
import { Spinner } from "./components/Spinner";
import { tx } from "./i18n/locale";
import "./styles/style.css";
import "./styles/admin.css";
import "./styles/web-theme.css";
import "./features/accounts/auth.css";

const componentPreviewPath = "/component-preview";
const ComponentPreview = lazy(() => import("./app/component-preview/ComponentPreviewPage"));

function WebEntry() {
    const preview = useMatch(componentPreviewPath);
    return preview ? (
        <Suspense fallback={<Spinner label={tx("Loading page")} />}>
            <ComponentPreview />
        </Suspense>
    ) : (
        <ConsoleApp />
    );
}

const root = createRoot(requirePresent(document.getElementById("root")));
const frame = window.frameElement;
if (location.pathname === componentPreviewPath && frame?.hasAttribute("data-preview")) {
    document.documentElement.dataset.previewFrame = "";
    root.render(
        <Suspense fallback={null}>
            <ComponentPreview frame={frame} />
        </Suspense>,
    );
} else {
    installBrowserDiagnostics("web");
    root.render(
        <AppLocaleProvider>
            <BrowserRouter>
                <AccessibilityNavigation />
                <WebEntry />
            </BrowserRouter>
        </AppLocaleProvider>,
    );
}
