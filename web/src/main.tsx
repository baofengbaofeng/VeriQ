import "./app/register-locales";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { ConsoleApp } from "./app/ConsoleApp";
import { installBrowserDiagnostics } from "./transport/browser-logging";
import { AccessibilityNavigation, AppLocaleProvider } from "./i18n/locale-ui";
import "./components/menu-focus";
import "./styles/style.css";
import "./styles/admin.css";
import "./styles/web-theme.css";
import "./features/accounts/auth.css";

installBrowserDiagnostics("web");
createRoot(document.getElementById("root")!).render(
    <AppLocaleProvider>
        <BrowserRouter>
            <AccessibilityNavigation />
            <ConsoleApp />
        </BrowserRouter>
    </AppLocaleProvider>,
);
