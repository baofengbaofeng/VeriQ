import { useLayoutEffect } from "react";
import { tx, useAppLocale } from "../i18n/locale";

export function useTagline() {
    useAppLocale();
    return tx("Reproducible verification, reliable software quality.");
}

/**
 * Only the browser console supplies a name from its authorized directory.
 */
export function useApplicationTitle(workspaceName?: string) {
    const tagline = useTagline();
    const title = workspaceName ? `VeriQ · ${workspaceName} · ${tagline}` : `VeriQ · ${tagline}`;
    useLayoutEffect(() => {
        document.title = title;
    }, [title]);
}
