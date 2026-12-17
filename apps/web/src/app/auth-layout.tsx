import type { ReactNode } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { PageBreadcrumb } from "./layout";
import { useTagline } from "./application-title";
import { LanguageDropdown } from "../i18n/locale-ui";
import { ThemeToggle } from "./theme-toggle";
import logoLight from "../../../../assets/branding/verifyquality-logo-light.svg";
import logoDark from "../../../../assets/branding/verifyquality-logo-dark.svg";

/**
 * Sign-in has no navigation. Keep contextual help on setup and password recovery routes.
 */
export function AuthLayout({ signIn = false }: { signIn?: boolean }) {
    const login = useLocation().pathname === "/login" || signIn;
    return (
        <AuthFrame tools={<LanguageDropdown />} breadcrumb={!login && <PageBreadcrumb />}>
            <Outlet />
        </AuthFrame>
    );
}

/**
 * Shared branding and theme controls for the browser and the native OAuth entry.
 */
export function AuthFrame({
    children,
    tools,
    breadcrumb,
}: {
    children: ReactNode;
    tools: ReactNode;
    breadcrumb?: ReactNode;
}) {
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
                {breadcrumb}
                <div className="vq-auth-content">{children}</div>
            </main>
        </div>
    );
}
