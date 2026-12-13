import type { ReactNode } from "react";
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
export function AuthLayout({ signIn = false }: { signIn?: boolean }) {
    return (
        <AuthFrame
            tools={<LanguageDropdown />}
            breadcrumb={
                <PageBreadcrumb
                    currentLabel={signIn ? "Sign in to VeriQ" : undefined}
                    guideRoute={signIn ? "/login" : undefined}
                />
            }
        >
            <Outlet />
        </AuthFrame>
    );
}

/** Shared branding and theme controls for the browser and the native OAuth entry. */
export function AuthFrame({
    children,
    tools,
    breadcrumb,
}: {
    children: ReactNode;
    tools: ReactNode;
    breadcrumb?: ReactNode;
}) {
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
                    {tools}
                </div>
                {breadcrumb}
                <div className="vq-auth-content">{children}</div>
            </main>
        </div>
    );
}
