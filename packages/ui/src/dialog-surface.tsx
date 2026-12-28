import {
    forwardRef,
    useLayoutEffect,
    useRef,
    type ComponentProps,
    type ElementRef,
    type ReactNode,
    type RefObject,
} from "react";
import * as Dialog from "@radix-ui/react-dialog";

const surfaces = {
    center: { overlay: "vq-overlay vq-workspace-overlay", content: "vq-dialog vq-workspace-dialog" },
    sheet: { overlay: "vq-sheet-overlay", content: "vq-sheet" },
    feedback: { overlay: "vq-operation-overlay", content: "vq-operation-result" },
};

export type DialogSize = "medium" | "large" | "wide" | "extra-wide";

/**
 * Anchor keyboard navigation on the surface without selecting a control on open.
 */
export function focusDialogOnOpen(event: Event) {
    event.preventDefault();
    if (event.target instanceof HTMLElement) event.target.focus({ preventScroll: true });
}

// The window listener and Radix can both see Escape before the focused layer dismisses itself.
function hasInnerLayer(target: EventTarget | null) {
    if (!(target instanceof Element)) return false;
    if (target.hasAttribute("data-vq-local-escape")) return true;
    if (target.hasAttribute("data-vq-focusable-hint")) {
        const ids = target.getAttribute("aria-describedby")?.split(/\s+/);
        if (ids?.some((id) => target.ownerDocument.getElementById(id)?.getAttribute("role") === "tooltip")) return true;
    }
    const inner = target.closest('[role="dialog"], [role="alertdialog"]');
    return !!inner && !inner.hasAttribute("data-vq-dialog") && !!inner.closest("[data-vq-dialog]");
}

/**
 * All modal layers share the same portal, accessibility primitive and stacking variants.
 * Callers retain ownership of dismissal, focus handoff and form state.
 */
export const DialogSurface = forwardRef<
    ElementRef<typeof Dialog.Content>,
    ComponentProps<typeof Dialog.Content> & {
        layout?: keyof typeof surfaces;
        size?: DialogSize;
        confirmation?: boolean;
        overlayClassName?: string;
        /**
         * Keep a non-cancellable submission visible until it settles.
         */
        dismissOnOutsidePress?: boolean;
    }
>(
    (
        {
            layout = "center",
            size,
            confirmation,
            className,
            overlayClassName,
            dismissOnOutsidePress = true,
            onPointerDownOutside,
            onOpenAutoFocus,
            onEscapeKeyDown,
            ...props
        },
        ref,
    ) => {
        const { overlay, content } = surfaces[layout];
        return (
            <Dialog.Portal>
                <Dialog.Overlay className={overlayClassName ? `${overlay} ${overlayClassName}` : overlay} />
                <Dialog.Content
                    {...props}
                    ref={ref}
                    className={className ? `${content} ${className}` : content}
                    data-vq-dialog={layout}
                    data-vq-confirmation={layout === "center" && confirmation ? "" : undefined}
                    data-vq-dialog-size={layout === "center" ? size : undefined}
                    onEscapeKeyDown={(event) => {
                        if (hasInnerLayer(event.target)) event.preventDefault();
                        else onEscapeKeyDown?.(event);
                    }}
                    onPointerDownOutside={(event) => {
                        if (!dismissOnOutsidePress) event.preventDefault();
                        else onPointerDownOutside?.(event);
                    }}
                    onOpenAutoFocus={(event) => {
                        onOpenAutoFocus?.(event);
                        if (!event.defaultPrevented) focusDialogOnOpen(event);
                    }}
                />
            </Dialog.Portal>
        );
    },
);
DialogSurface.displayName = "DialogSurface";

export function DialogHeading({
    title,
    description,
    confirmation = false,
    children,
}: {
    title: ReactNode;
    description: ReactNode;
    confirmation?: boolean;
    children?: ReactNode;
}) {
    return (
        <>
            <div className="vq-card-heading">
                <Dialog.Title>{title}</Dialog.Title>
                {children}
            </div>
            <DialogDescription className={confirmation ? "vq-workspace-key-hint" : "vq-dialog-intro"}>
                {description}
            </DialogDescription>
        </>
    );
}

/**
 * Match the alignment to the rendered lines, including wrapping after a resize or locale change.
 */
export function DialogDescription({ className, ...props }: ComponentProps<"div">) {
    const description = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const element = description.current;
        if (!element) return;
        const update = () => {
            const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
            element.toggleAttribute("data-multiline", element.scrollHeight > lineHeight + 0.5);
        };
        update();
        const observer = new ResizeObserver(update);
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    return (
        <Dialog.Description asChild>
            <div
                {...props}
                ref={description}
                className={className ? `vq-dialog-description ${className}` : "vq-dialog-description"}
            />
        </Dialog.Description>
    );
}

export function DialogActions({ children }: { children: ReactNode }) {
    return <div className="vq-workspace-form-actions">{children}</div>;
}

export function DialogCloseButton({
    label,
    className = "vq-sheet-close",
    ...props
}: Omit<ComponentProps<typeof Dialog.Close>, "asChild" | "aria-label" | "children"> & { label: string }) {
    return (
        <Dialog.Close {...props} type="button" className={className} aria-label={label}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
                <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.5" />
            </svg>
        </Dialog.Close>
    );
}

/**
 * Still handle the exit key during modal layer handoffs. When the browser temporarily returns focus to the page body,
 * dispatch according to the actually accessible topmost dialog.
 */
export function useModalEscape(content: RefObject<HTMLElement>, dismiss: (() => void) | undefined) {
    useLayoutEffect(() => {
        if (!dismiss) return;

        function handleEscape(event: KeyboardEvent) {
            const dialog = content.current;
            const target = event.target;
            if (event.key !== "Escape" || event.defaultPrevented || !dialog?.isConnected || !(target instanceof Node))
                return;

            const document = dialog.ownerDocument;
            if (target !== document.body && !dialog.contains(target)) return;
            if (hasInnerLayer(target)) return;
            if (
                target instanceof Element &&
                target.closest('[aria-haspopup][aria-expanded="true"], [data-vq-combobox-open]')
            )
                return;
            const dialogs = document.querySelectorAll(':is([role="dialog"], [role="alertdialog"])[data-state="open"]');
            const top = Array.from(dialogs)
                .reverse()
                .find((layer) => !layer.closest('[aria-hidden="true"]'));
            if (top !== dialog) return;

            event.preventDefault();
            event.stopPropagation();
            dismiss?.();
        }

        window.addEventListener("keydown", handleEscape, true);
        return () => window.removeEventListener("keydown", handleEscape, true);
    }, [content, dismiss]);
}
