/**
 * Short forms share a controlled dialog, and business writes are still managed by the caller; closing is forbidden
 * while waiting, and on failure the original input and trigger position are preserved.
 */
import { DialogHeading, DialogCloseButton, DialogSurface, type DialogSize } from "@veriq/ui";
import { useId, useRef, type ReactNode, type RefObject } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { tx } from "../i18n/locale";
import { modalPageFocusFallback, useModalEscape } from "./modal-escape";

export function FormDialog({
    open,
    onOpenChange,
    title,
    description,
    size,
    busy = false,
    initialFocus,
    onAfterClose,
    children,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    description?: string;
    size?: DialogSize;
    busy?: boolean;
    initialFocus?: RefObject<HTMLElement>;
    onAfterClose?: () => void;
    children: ReactNode;
}) {
    const trigger = useRef<HTMLElement | null>(null);
    const descriptionId = useId();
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
                ref={content}
                aria-describedby={description ? descriptionId : undefined}
                onOpenAutoFocus={(event) => {
                    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                    const first =
                        initialFocus?.current ??
                        content.current?.querySelector<HTMLElement>(
                            'input:not([type="hidden"]):not(:disabled), ' +
                                'textarea:not(:disabled), [role="combobox"]:not([disabled])',
                        );
                    if (first) {
                        event.preventDefault();
                        first.focus();
                    }
                }}
                onEscapeKeyDown={(event) => {
                    if (busy) event.preventDefault();
                }}
                onPointerDownOutside={(event) => event.preventDefault()}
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
                <DialogHeading title={title}>
                    <DialogCloseButton label={tx("Close")} disabled={busy} />
                </DialogHeading>
                {description && <Dialog.Description id={descriptionId}>{description}</Dialog.Description>}
                {children}
            </DialogSurface>
        </Dialog.Root>
    );
}
