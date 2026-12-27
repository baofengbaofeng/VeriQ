import { DesktopHost } from "../desktop-host";
import { useContext, useEffect, useRef, useState } from "react";
import { HelpIcon, Tooltip } from "@veriq/ui";
import { matchPath, useLocation } from "react-router-dom";
import catalog from "../../../../../guides/browser/catalog.json";
import { Button } from "../../components/Button";
import { Sheet } from "../../components/Sheet";
import { tx, useAppLocale } from "../../i18n/locale";
import "./page-guide.css";

const pages = catalog.flatMap((group) => group.pages);

function currentTheme() {
    return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

/**
 * Show the current route's static article without including business route parameters in the iframe URL.
 */
export function PageGuide({ route, iconOnly = false }: { route?: string; iconOnly?: boolean }) {
    const { pathname } = useLocation();
    const { language } = useAppLocale();
    const page = pages.find((item) => matchPath(item.route, route ?? pathname)) ?? pages[0];
    const title = page.title[language];
    const trigger = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    const [theme, setTheme] = useState(currentTheme);

    useEffect(() => {
        if (!open) return;
        const observer = new MutationObserver(() => setTheme(currentTheme()));
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
        return () => observer.disconnect();
    }, [open]);

    const desktop = useContext(DesktopHost);
    if (desktop) return <desktop.guide article={"web-" + page.id} iconOnly={iconOnly} />;
    const preferences = new URLSearchParams({ lang: language, theme });
    const allGuides = new URLSearchParams({ page: page.id, lang: language, theme });
    return (
        <>
            <Tooltip content={iconOnly ? tx("Help") : null} side="right">
                <Button
                    ref={trigger}
                    tone="ghost"
                    className="vq-page-guide-trigger"
                    data-vq-icon-only={iconOnly || undefined}
                    aria-label={tx("Help")}
                    aria-haspopup="dialog"
                    aria-expanded={open}
                    onClick={() => {
                        setTheme(currentTheme());
                        setOpen(true);
                    }}
                >
                    <HelpIcon />
                    {!iconOnly && tx("Help")}
                </Button>
            </Tooltip>
            <Sheet
                open={open}
                onOpenChange={setOpen}
                title={title}
                fallbackFocus={trigger}
                resizable
                headerAction={
                    <a href={`/guides/index.html?${allGuides}`} target="_blank" rel="noreferrer">
                        {tx("View all guides")}
                    </a>
                }
            >
                <iframe
                    className="vq-page-guide-frame"
                    src={`/guides/browser/${page.id}.html?${preferences}`}
                    title={title}
                    sandbox="allow-scripts"
                    referrerPolicy="no-referrer"
                />
            </Sheet>
        </>
    );
}
