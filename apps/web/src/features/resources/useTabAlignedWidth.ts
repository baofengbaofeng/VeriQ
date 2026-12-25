import { useLayoutEffect, useRef } from "react";

/** Keep a resource form row within its panel and align its end with the designated tab. */
export function useTabAlignedWidth(tabId: string | undefined, hasImportTab = false) {
    const rowRef = useRef<HTMLDivElement>(null);
    // biome-ignore lint/correctness/useExhaustiveDependencies: Reobserve the tab buttons when the import tab is added or removed.
    useLayoutEffect(() => {
        if (!tabId) return;
        const row = rowRef.current;
        const tab = document.getElementById(tabId);
        const list = tab?.parentElement;
        if (!row || !tab || !list) return;

        // Use the unscrolled tab edge. On small screens the row still fits inside its form.
        const align = () => {
            const width = tab.getBoundingClientRect().right + list.scrollLeft - row.getBoundingClientRect().left;
            row.style.maxInlineSize = `min(100%, ${Math.max(0, width)}px)`;
        };
        align();
        const observer = new ResizeObserver(align);
        observer.observe(list);
        if (row.parentElement) observer.observe(row.parentElement);
        for (const item of list.children) observer.observe(item);
        return () => {
            observer.disconnect();
            row.style.removeProperty("max-inline-size");
        };
    }, [tabId, hasImportTab]);
    return rowRef;
}
