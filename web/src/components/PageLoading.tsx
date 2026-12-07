import { createContext, useContext, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { tx, useAppLocale } from "../i18n/locale";
import "./page-loading.css";

const LoadingArea = createContext<HTMLDivElement | null | undefined>(undefined);

/**
 * Give page-level reads one presentation area within the main pane, below the breadcrumb.
 */
export function PageLoadingArea({ children }: { children: ReactNode }) {
    const [area, setArea] = useState<HTMLDivElement | null>(null);
    return (
        <LoadingArea.Provider value={area}>
            {children}
            <div ref={setArea} className="vq-page-loading-host" />
        </LoadingArea.Provider>
    );
}

/**
 * First-load overlays must stay dismissed across later list searches, filters and page changes.
 * A quiet page still exposes its loading status to assistive technology.
 */
export function PageLoading({
    pending = true,
    initialOnly = false,
    quiet = false,
}: { pending?: boolean; initialOnly?: boolean; quiet?: boolean } = {}) {
    useAppLocale();
    const area = useContext(LoadingArea);
    const [settled, setSettled] = useState(!pending);
    if (initialOnly && !pending && !settled) setSettled(true);
    if (!pending || (initialOnly && settled) || area === null) return null;
    const card = (
        <div className="vq-page-loading" role="status">
            <span className="vq-page-loading-spinner" aria-hidden="true" />
            <span className={quiet ? "vq-visually-hidden" : undefined}>{tx("Loading page")}</span>
        </div>
    );
    return area ? createPortal(card, area) : card;
}
