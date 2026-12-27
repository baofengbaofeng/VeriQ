/**
 * Short forms share a controlled dialog, and business writes are still managed by the caller; closing is forbidden
 * while waiting, and on failure the original input and trigger position are preserved.
 */
import { DialogHeading, DialogCloseButton, DialogSurface, type DialogSize } from "@veriq/ui";
import { useRef, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { tx } from "../i18n/locale";
import { modalPageFocusFallback, useModalEscape } from "./modal-escape";

export function FormDialog({
    open,
    onOpenChange,
    title,
    description,
    size,
    className,
    confirmation = false,
    busy = false,
    returnFocus,
    onAfterClose,
    children,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    description: ReactNode;
    size?: DialogSize;
    className?: string;
    confirmation?: boolean;
    busy?: boolean;
    /**
     * Preserve the original trigger when an intervening progress dialog has taken focus.
     */
    returnFocus?: HTMLElement;
    onAfterClose?: () => void;
    children: ReactNode;
}) {
    const trigger = useRef<HTMLElement | null>(null);
    const content = useRef<HTMLDivElement>(null);
    const dismiss = () => {
        if (!busy) onOpenChange(false);
    };
    useModalEscape(content, open ? dismiss : undefined);
    return (
        <Dialog.Root
            open={open}
            onOpenChange={(next) => {
                if (!busy) onOpenChange(next);
            }}
        >
            <DialogSurface
                size={size}
                className={className}
                confirmation={confirmation}
                ref={content}
                onOpenAutoFocus={() => {
                    trigger.current =
                        returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
                }}
                onEscapeKeyDown={(event) => {
                    if (busy) event.preventDefault();
                }}
                dismissOnOutsidePress={!busy}
                onCloseAutoFocus={(event) => {
                    event.preventDefault();
                    // A closed result dialog may focus the main area first. The form returns focus to the entry
                    // only when the document or the temporary fallback position still holds focus.
                    const active = document.activeElement;
                    if (
                        trigger.current?.isConnected &&
                        (active === document.body || active === modalPageFocusFallback())
                    ) {
                        trigger.current.focus({ preventScroll: true });
                    }
                    onAfterClose?.();
                }}
            >
                <DialogHeading title={title} description={description} confirmation={confirmation}>
                    <DialogCloseButton label={tx("Close")} disabled={busy} />
                </DialogHeading>
                {children}
            </DialogSurface>
        </Dialog.Root>
    );
}
