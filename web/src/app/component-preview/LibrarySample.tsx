import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useAppLocale } from "../../i18n/locale";
import { PortalContainerContext } from "../../../vendor/catalog/assistant/utils/portal-container";
import css from "../../../vendor/catalog/catalog.css?inline";

// Only the sample document gets the vendor reset, utilities and theme variables.
export default function LibrarySample({ children }: { children: ReactNode }) {
    const host = useRef<HTMLDivElement>(null);
    const [container, setContainer] = useState<HTMLDivElement>();
    const { language } = useAppLocale();
    useLayoutEffect(() => {
        const el = host.current;
        if (!el) return;
        const root = el.shadowRoot ?? el.attachShadow({ mode: "open" });
        const style = document.createElement("style");
        style.textContent = css;
        const target = document.createElement("div");
        const theme = () =>
            (target.className = document.documentElement.dataset.theme === "dark" ? "library dark" : "library");
        theme();
        root.replaceChildren(style, target);
        const observer = new MutationObserver(theme);
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
        setContainer(target);
        return () => observer.disconnect();
    }, []);
    return (
        <div ref={host} lang={language} className="vq-library-sample">
            {container &&
                createPortal(
                    <PortalContainerContext.Provider key={language} value={container}>
                        {children}
                    </PortalContainerContext.Provider>,
                    container,
                )}
        </div>
    );
}
