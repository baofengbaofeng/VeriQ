import { createContext, useCallback, useContext, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";

type RegisterSheet = (sheet: HTMLElement) => () => void;
const SheetLayout = createContext<RegisterSheet | null>(null);

/**
 * Align portaled drawer headers to the Web banner and reserve space for the foremost drawer.
 */
export function SheetLayoutProvider({
    body,
    header,
    children,
}: {
    body: RefObject<HTMLElement>;
    header: RefObject<HTMLElement>;
    children: ReactNode;
}) {
    const sheets = useRef(new Set<HTMLElement>());
    const register = useCallback<RegisterSheet>(
        (sheet) => {
            const banner = header.current;
            const update = () => {
                if (banner) {
                    sheet.style.setProperty("--vq-sheet-header-height", `${banner.getBoundingClientRect().height}px`);
                }
                const target = body.current;
                if (!target) return;
                const openSheets = Array.from(sheets.current);
                const active = openSheets.at(-1);
                if (active?.classList.contains("vq-sheet-push")) {
                    const width = Math.max(
                        ...openSheets
                            .filter((item) => item.classList.contains("vq-sheet-push"))
                            .map((item) => item.getBoundingClientRect().width),
                    );
                    target.setAttribute("data-vq-sheet-reserved", "");
                    target.style.setProperty("--vq-sheet-reserved-width", `${width}px`);
                } else {
                    target.removeAttribute("data-vq-sheet-reserved");
                    target.style.removeProperty("--vq-sheet-reserved-width");
                }
            };
            sheets.current.add(sheet);
            const observer = new ResizeObserver(update);
            observer.observe(sheet, { box: "border-box" });
            if (banner) observer.observe(banner, { box: "border-box" });
            update();
            return () => {
                observer.disconnect();
                sheets.current.delete(sheet);
                update();
            };
        },
        [body, header],
    );
    return <SheetLayout.Provider value={register}>{children}</SheetLayout.Provider>;
}

export function useSheetLayout(open: boolean, content: HTMLElement | null) {
    const register = useContext(SheetLayout);
    useLayoutEffect(() => {
        if (open && content && register) return register(content);
    }, [open, content, register]);
    return register !== null;
}
