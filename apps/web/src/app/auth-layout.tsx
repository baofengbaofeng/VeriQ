import type { ReactNode } from "react";
import { Outlet } from "react-router-dom";
import { useTagline } from "./application-title";
import { LanguageDropdown } from "../i18n/locale-ui";
import { ThemeToggle } from "./theme-toggle";
import logoLight from "../../../../assets/branding/verifyquality-logo-light.svg";
import logoDark from "../../../../assets/branding/verifyquality-logo-dark.svg";

/**
 * Authentication routes have no console navigation, breadcrumb or contextual help; only the round theme and
 * language controls remain in the bottom-right corner.
 */
export function AuthLayout() {
    return (
        <AuthFrame tools={<LanguageDropdown iconOnly />}>
            <Outlet />
        </AuthFrame>
    );
}

/**
 * Shared branding and theme controls for the browser and the native OAuth entry.
 */
export function AuthFrame({ children, tools }: { children: ReactNode; tools: ReactNode }) {
    const tagline = useTagline();
    return (
        <div className="vq-auth">
            <aside className="vq-auth-panel">
                <img className="vq-auth-logo vq-auth-light" src={logoLight} alt="VeriQ" />
                <img className="vq-auth-logo vq-auth-dark" src={logoDark} alt="VeriQ" />
                <p className="vq-auth-tagline">{tagline}</p>
            </aside>
            <main id="main-content" className="vq-auth-main" tabIndex={-1}>
                <div className="vq-auth-tools">
                    <ThemeToggle />
                    {tools}
                </div>
                <div className="vq-auth-content">{children}</div>
            </main>
        </div>
    );
}
