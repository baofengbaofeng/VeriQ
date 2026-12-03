import { Outlet } from "react-router-dom";
import { PageBreadcrumb } from "./layout";
import { tx, useAppLocale } from "../i18n/locale";
import { LanguageDropdown } from "../i18n/locale-ui";
import { ThemeToggle } from "./theme-toggle";
import logoDark from "../../../assets/branding/verifyquality-logo-dark.svg";

/**
 * Authentication layout: the left dark brand panel (white logo + tagline, decoration in pure CSS) is hidden on narrow
 * screens; the right column puts theme and language controls at the top and centers the content that bears the
 * authentication routes.
 */
export function AuthLayout() {
    useAppLocale();
    return (
        <div className="vq-auth">
            <aside className="vq-auth-panel">
                <img className="vq-auth-logo" src={logoDark} alt="VeriQ" />
                <p className="vq-auth-tagline">{tx("Reproducible verification, reliable software quality.")}</p>
            </aside>
            <main id="main-content" className="vq-auth-main" tabIndex={-1}>
                <div className="vq-auth-tools">
                    <ThemeToggle />
                    <LanguageDropdown />
                </div>
                <PageBreadcrumb />
                <div className="vq-auth-content">
                    <Outlet />
                </div>
            </main>
        </div>
    );
}
