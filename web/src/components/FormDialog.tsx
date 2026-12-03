/**
 * Short forms share a controlled dialog, and business writes are still managed by the caller; closing is forbidden
 * while waiting, and on failure the original input and trigger position are preserved.
 */
import { useId, useRef, type ReactNode, type RefObject } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { tx } from "../i18n/locale";
import { modalPageFocusFallback, useModalEscape } from "./modal-escape";

export function FormDialog({
    open,
    onOpenChange,
    title,
    description,
    busy = false,
    initialFocus,
    onAfterClose,
    children,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    description?: string;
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
            <Dialog.Portal>
                <Dialog.Overlay className="vq-overlay vq-workspace-overlay" />
                <Dialog.Content
                    className="vq-dialog vq-workspace-dialog"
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
                    <div className="vq-card-heading">
                        <Dialog.Title>{title}</Dialog.Title>
                        <Dialog.Close className="vq-sheet-close" aria-label={tx("Close")} disabled={busy}>
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
                                <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.5" />
                            </svg>
                        </Dialog.Close>
                    </div>
                    {description && <Dialog.Description id={descriptionId}>{description}</Dialog.Description>}
                    {children}
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    );
}
