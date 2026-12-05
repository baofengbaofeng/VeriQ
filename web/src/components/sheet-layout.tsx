import { createContext, useCallback, useContext, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";

type RegisterSheet = (sheet: HTMLElement) => () => void;
const SheetLayout = createContext<RegisterSheet | null>(null);

/** Reserve space in the owning Web page for the foremost drawer. Nested drawers restore the preceding width on close. */
export function SheetLayoutProvider({ body, children }: { body: RefObject<HTMLElement>; children: ReactNode }) {
    const sheets = useRef(new Set<HTMLElement>());
    const register = useCallback<RegisterSheet>(
        (sheet) => {
            const update = () => {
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
            update();
            return () => {
                observer.disconnect();
                sheets.current.delete(sheet);
                update();
            };
        },
        [body],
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
