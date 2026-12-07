import { Tooltip } from "./Tooltip";
/**
 * The right-side Sheet is a drawer panel that slides in from the right, built on Radix Dialog, to carry interactions
 * that need more editing space and avoid narrow dialogs squeezing content. The title and description participate in
 * accessible name computation, and the close button and overlay follow Radix's focus trapping and Escape semantics.
 * Non-full-width tiers can adjust width through a drag handle on the left edge.
 */

import { DialogCloseButton, DialogSurface } from "@veriq/ui";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Group, Panel, Separator, usePanelRef } from "react-resizable-panels";
import { tx, useAppLocale } from "../i18n/locale";
import { useSheetDismissal } from "./sheet-interaction";
import { useSheetLayout } from "./sheet-layout";
import icons from "../styles/admin-icons.svg?no-inline";

function SheetResizer({ content, onResize }: { content: HTMLDivElement; onResize: (width: number) => void }) {
    const panel = usePanelRef();
    const dragged = useRef(false);
    const [initialWidth, setInitialWidth] = useState<number>();
    const resizeHandle = useCallback((element: HTMLDivElement | null) => {
        if (element) element.tabIndex = -1;
    }, []);
    useLayoutEffect(() => {
        function alignTrack() {
            if (dragged.current) return;
            const width = content.getBoundingClientRect().width;
            setInitialWidth(width);
            panel.current?.resize(width);
        }
        alignTrack();
        const observer = new ResizeObserver(alignTrack);
        observer.observe(content);
        return () => observer.disconnect();
    }, [content, panel]);
    if (initialWidth === undefined) return null;
    return (
        <Group
            className="vq-sheet-resize-track"
            orientation="horizontal"
            resizeTargetMinimumSize={{ fine: 6, coarse: 6 }}
            disableCursor
            aria-hidden="true"
        >
            <Panel />
            <Separator
                className="vq-sheet-resizer"
                elementRef={resizeHandle}
                disableDoubleClick
                onPointerDown={(event) => {
                    if (event.isPrimary && event.button === 0) dragged.current = true;
                }}
            />
            <Panel
                panelRef={panel}
                defaultSize={initialWidth}
                groupResizeBehavior="preserve-pixel-size"
                minSize={375}
                onResize={({ inPixels }, _id, previous) => {
                    if (!previous || !dragged.current) return;
                    onResize(inPixels);
                }}
            />
        </Group>
    );
}

/**
 * The caller provides the initial width and accessible title; the right drawer switches between full width and
 * the narrow width and clears this session's width adjustment on close.
 * The body can use a render function to read the full-width state; when resizable is enabled, non-full-width tiers
 * provide a drag handle on the left edge.
 * The after-close callback is used to open subsequent result dialogs after focus is restored to the entry; a drawer
 * that has unmounted or reopened does not move focus.
 */
export function Sheet({
    open,
    onOpenChange,
    title,
    description,
    fallbackFocus,
    onAfterClose,
    headerAction,
    children,
    size = "default",
    resizable = false,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    description?: string;
    fallbackFocus?: RefObject<HTMLElement>;
    onAfterClose?: () => void;
    headerAction?: ReactNode;
    children: ReactNode | ((fullWidth: boolean) => ReactNode);
    size?: "default" | "wide" | "narrow" | "full";
    resizable?: boolean;
}) {
    useAppLocale();
    const wasOpen = useRef(false);
    const onDismiss = useSheetDismissal();
    const opener = useRef<HTMLElement | null>(null);
    const [content, setContent] = useState<HTMLDivElement | null>(null);
    const [sizeOverride, setSizeOverride] = useState<"narrow" | "full">();
    const [width, setWidth] = useState<number | null>(null);
    const currentSize = sizeOverride ?? size;
    const fullWidth = currentSize === "full";
    const push = useSheetLayout(open, content) && !fullWidth;
    const canResize = resizable && !fullWidth;
    const sizeLabel = tx(fullWidth ? "Minimum width" : "Full width");
    useLayoutEffect(() => {
        // Save the entry only when the controlled state truly opens, earlier than the auto-focus inside the Portal; a
        // StrictMode replay must not overwrite the original node with a drawer control.
        if (open && !wasOpen.current) {
            opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }
        // On close, clear only this session's width adjustment; when the caller reopens, show the width best suited to
        // that form or editor and return focus to the original entry.
        if (!open && wasOpen.current) {
            setWidth(null);
            setSizeOverride(undefined);
        }
        wasOpen.current = open;
    }, [open]);

    return (
        <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
            <DialogSurface
                layout="sheet"
                ref={setContent}
                onEscapeKeyDown={(event) => {
                    if (event.isTrusted) onDismiss();
                }}
                onPointerDownOutside={(event) => {
                    if (event.detail.originalEvent.isTrusted) onDismiss();
                }}
                className={[currentSize !== "default" && `vq-sheet-${currentSize}`, push && "vq-sheet-push"]
                    .filter(Boolean)
                    .join(" ")}
                overlayClassName={push ? "vq-sheet-push-overlay" : undefined}
                style={{ width: canResize ? (width ?? undefined) : undefined }}
                onCloseAutoFocus={(event) => {
                    // The focus scope also simulates unmount in StrictMode; while still open, focus must not be
                    // stolen, and an unmount across workspaces does not return to the old entry.
                    event.preventDefault();
                    if (wasOpen.current) return;
                    const target = opener.current;
                    opener.current = null;
                    // A new form leaves the main area after submission, and the browser may have already returned
                    // focus to the document when opening; in that case use the entry provided by the list.
                    const destination =
                        target?.isConnected && target !== document.body ? target : fallbackFocus?.current;
                    destination?.focus({ preventScroll: true });
                    onAfterClose?.();
                }}
            >
                {canResize && content && <SheetResizer key={currentSize} content={content} onResize={setWidth} />}
                <div className="vq-sheet-header">
                    <div className="vq-sheet-heading">
                        <Tooltip content={title}>
                            <DialogPrimitive.Title className="vq-sheet-title">{title}</DialogPrimitive.Title>
                        </Tooltip>
                        <Tooltip content={sizeLabel}>
                            <button
                                type="button"
                                className="vq-sheet-size-toggle"
                                aria-label={sizeLabel}
                                onClick={() => {
                                    setWidth(null);
                                    setSizeOverride(fullWidth ? "narrow" : "full");
                                }}
                            >
                                <svg aria-hidden="true" width="16" height="16">
                                    <use href={`${icons}#${fullWidth ? "minimize" : "maximize"}`} />
                                </svg>
                            </button>
                        </Tooltip>
                        {headerAction}
                    </div>
                    <DialogCloseButton
                        label={tx("Close")}
                        onClick={(event) => {
                            if (event.isTrusted) onDismiss();
                        }}
                    />
                </div>
                {description ? (
                    <DialogPrimitive.Description className="vq-sheet-desc">{description}</DialogPrimitive.Description>
                ) : null}
                <div className="vq-sheet-body">{typeof children === "function" ? children(fullWidth) : children}</div>
            </DialogSurface>
        </DialogPrimitive.Root>
    );
}
