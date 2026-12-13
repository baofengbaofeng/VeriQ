import { createContext, useContext, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { tx, useAppLocale } from "../i18n/locale";
import { Spinner } from "./Spinner";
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
 */
export function PageLoading({
    pending = true,
    initialOnly = false,
}: { pending?: boolean; initialOnly?: boolean } = {}) {
    useAppLocale();
    const area = useContext(LoadingArea);
    const [settled, setSettled] = useState(!pending);
    if (initialOnly && !pending && !settled) setSettled(true);
    if (!pending || (initialOnly && settled) || area === null) return null;
    const card = <Spinner className="vq-page-loading" label={tx("Loading page")} />;
    return area ? createPortal(card, area) : card;
}
