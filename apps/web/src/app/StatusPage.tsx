import { Component, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Button } from "../components/Button";
import { tx, useAppLocale } from "../i18n/locale";
import icons from "../styles/admin-icons.svg?no-inline";
import artwork404 from "./status-assets/404.svg?no-inline";
import artwork404Dark from "./status-assets/404-dark.svg?no-inline";
import artwork500 from "./status-assets/500.svg?no-inline";
import artwork500Dark from "./status-assets/500-dark.svg?no-inline";
import artwork503 from "./status-assets/503.svg?no-inline";
import artwork503Dark from "./status-assets/503-dark.svg?no-inline";
import grid from "./status-assets/grid-01.svg?no-inline";
import maintenance from "./status-assets/maintenance.svg?no-inline";
import maintenanceDark from "./status-assets/maintenance-dark.svg?no-inline";
import "./status-page.css";

const messages = {
    "404": ["Page not found", "The page may have moved or the address may be incorrect."],
    "500": ["Something went wrong", "VeriQ could not load this page. Try again."],
    "503": ["VeriQ unavailable", "Unable to connect to VeriQ."],
    coming: ["Coming soon", "This feature is being prepared and is not available yet."],
    maintenance: ["Scheduled maintenance", "VeriQ is undergoing maintenance. Please check back later."],
} as const;

export type StatusPageKind = keyof typeof messages;

export const statusPageRoutes: Readonly<Partial<Record<string, StatusPageKind>>> = {
    "/errors/404": "404",
    "/errors/500": "500",
    "/errors/503": "503",
    "/errors/coming-soon": "coming",
    "/errors/maintenance": "maintenance",
};

export const legacyStatusPageRoutes: Readonly<Partial<Record<string, string>>> = {
    "/error-404": "/errors/404",
    "/error-500": "/errors/500",
    "/error-503": "/errors/503",
    "/coming-soon": "/errors/coming-soon",
    "/maintenance": "/errors/maintenance",
};

const illustrations = {
    "404": [artwork404, artwork404Dark, 472, 158],
    "500": [artwork500, artwork500Dark, 562, 156],
    "503": [artwork503, artwork503Dark, 494, 156],
    maintenance: [maintenance, maintenanceDark, 204, 212],
} as const;

export function StatusPage({ kind, onRetry }: { kind: StatusPageKind; onRetry?: () => void }) {
    useAppLocale();
    const [title, detail] = messages[kind];
    const numbered = kind !== "coming" && kind !== "maintenance";
    const art = kind === "coming" ? undefined : illustrations[kind];
    return (
        <main id="main-content" className="vq-status-page" tabIndex={-1}>
            <img className="vq-status-page-grid vq-status-page-grid-end" src={grid} alt="" />
            <img className="vq-status-page-grid vq-status-page-grid-start" src={grid} alt="" />
            <section className="vq-status-page-content" data-kind={kind} aria-labelledby="vq-status-page-title">
                <h1 id="vq-status-page-title" aria-label={numbered ? tx(title) : undefined}>
                    {tx(numbered ? "Status page error heading" : title)}
                </h1>
                {art ? (
                    <div className="vq-status-page-illustration">
                        <img src={art[0]} width={art[2]} height={art[3]} alt={numbered ? kind : ""} />
                        <img src={art[1]} width={art[2]} height={art[3]} alt={numbered ? kind : ""} />
                    </div>
                ) : (
                    <div className="vq-status-page-coming-icon">
                        <svg aria-hidden="true" width="56" height="56">
                            <use href={`${icons}#time-zone`} />
                        </svg>
                    </div>
                )}
                <p>{tx(detail)}</p>
                {onRetry ? (
                    <Button tone="secondary" className="vq-status-page-action" onClick={onRetry}>
                        {tx("Retry")}
                    </Button>
                ) : (
                    <Link className="vq-btn vq-btn-secondary vq-status-page-action" to="/">
                        {tx("Return to VeriQ")}
                    </Link>
                )}
            </section>
            <footer className="vq-status-page-footer">© {new Date().getFullYear()} - VeriQ</footer>
        </main>
    );
}

/**
 * A rendering error exits the broken console subtree. Reload starts a fresh application for the same URL.
 */
export class ConsoleRenderBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
    state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    render() {
        return this.state.failed ? (
            <StatusPage kind="500" onRetry={() => window.location.reload()} />
        ) : (
            this.props.children
        );
    }
}
