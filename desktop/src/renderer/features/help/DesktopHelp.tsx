import { HelpIcon } from "@veriq/ui";
import { Button, Sheet, tx, useAppLocale } from "@veriq/web/desktop";
import { useEffect, useRef, useState } from "react";
import { desktopGuideOrigin, desktopGuidePages } from "../../../shared/help-guides";

const darkAppearance = window.matchMedia("(prefers-color-scheme: dark)");

function selectedTheme() {
    const theme = document.documentElement.dataset.theme;
    return theme === "light" || theme === "dark" ? theme : darkAppearance.matches ? "dark" : "light";
}

/**
 * Read a bundled article or its directory without crossing the desktop host's bridge.
 */
export function DesktopHelp({ article, iconOnly = false }: { article: string; iconOnly?: boolean }) {
    const { language } = useAppLocale();
    const page = desktopGuidePages.find((item) => item.id === article);
    const trigger = useRef<HTMLButtonElement>(null);
    const [view, setView] = useState<"article" | "index" | null>(null);
    const [theme, setTheme] = useState(selectedTheme);
    const open = view !== null;

    useEffect(() => {
        if (!open) return;
        const update = () => setTheme(selectedTheme());
        const observer = new MutationObserver(update);
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
        darkAppearance.addEventListener("change", update);
        return () => {
            observer.disconnect();
            darkAppearance.removeEventListener("change", update);
        };
    }, [open]);

    if (!page) return null;
    const preferences = new URLSearchParams({ lang: language, theme });
    const allGuides = new URLSearchParams({ page: page.id, lang: language, theme });
    const title = view === "index" ? tx("View all guides") : page.title[language];
    const localIndex = `${desktopGuideOrigin}/desktop/index.html?${allGuides}`;
    return (
        <>
            <Button
                ref={trigger}
                className="vq-page-guide-trigger"
                data-vq-icon-only={iconOnly || undefined}
                aria-label={tx("Help")}
                {...(iconOnly ? { tooltip: tx("Help") } : {})}
                tone="ghost"
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={() => {
                    setTheme(selectedTheme());
                    setView("article");
                }}
            >
                <HelpIcon />
                {!iconOnly && tx("Help")}
            </Button>
            <Sheet
                open={open}
                onOpenChange={(next) => {
                    if (!next) setView(null);
                }}
                title={title}
                size={view === "index" ? "wide" : "default"}
                fallbackFocus={trigger}
                resizable
                headerAction={
                    view === "article" ? (
                        <a
                            href={localIndex}
                            onClick={(event) => {
                                event.preventDefault();
                                setView("index");
                            }}
                        >
                            {tx("View all guides")}
                        </a>
                    ) : (
                        <Button tone="ghost" onClick={() => setView("article")}>
                            {page.title[language]}
                        </Button>
                    )
                }
            >
                <iframe
                    className="desktop-guide-frame"
                    src={view === "index" ? localIndex : `${desktopGuideOrigin}/desktop/${page.id}.html?${preferences}`}
                    title={title}
                    sandbox="allow-scripts allow-same-origin"
                    referrerPolicy="no-referrer"
                />
            </Sheet>
        </>
    );
}
