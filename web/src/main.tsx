import { requirePresent } from "@veriq/contracts/required";
import "./app/register-locales";
import { createRoot } from "react-dom/client";
import { BrowserRouter, useMatch } from "react-router-dom";
import { ConsoleApp } from "./app/ConsoleApp";
import { installBrowserDiagnostics } from "./transport/browser-logging";
import { AccessibilityNavigation, AppLocaleProvider } from "./i18n/locale-ui";
import { ComponentPreviewPage, componentPreviewPath } from "./app/component-preview/ComponentPreviewPage";
import "./styles/style.css";
import "./styles/admin.css";
import "./styles/web-theme.css";
import "./features/accounts/auth.css";

function WebEntry() {
    const preview = useMatch(componentPreviewPath);
    return preview ? <ComponentPreviewPage /> : <ConsoleApp />;
}

installBrowserDiagnostics("web");
createRoot(requirePresent(document.getElementById("root"))).render(
    <AppLocaleProvider>
        <BrowserRouter>
            <AccessibilityNavigation />
            <WebEntry />
        </BrowserRouter>
    </AppLocaleProvider>,
);
