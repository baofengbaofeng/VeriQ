import { forwardRef, useLayoutEffect, useRef, type ComponentProps, type ElementRef, type ReactNode } from "react";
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
            {confirmation ? (
                <DialogDescription className="vq-workspace-key-hint">{description}</DialogDescription>
            ) : (
                <Dialog.Description asChild>
                    <div className="vq-dialog-intro">{description}</div>
                </Dialog.Description>
            )}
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
        const update = (height: number) => {
            const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
            element.toggleAttribute("data-multiline", height > lineHeight + 0.5);
        };
        update(element.clientHeight);
        const observer = new ResizeObserver(([entry]) => {
            if (entry) update(entry.contentRect.height);
        });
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
