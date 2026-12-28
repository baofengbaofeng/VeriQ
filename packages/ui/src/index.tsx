/**
 * This file provides VeriQ shared UI primitives: tone buttons, confirmation dialogs, and section headings: action copy
 * stays bilingual in Chinese and English, so callers can understand the cva path.
 */

import { useRef, useState, type ReactElement, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Button } from "./Button";
export { Button, ButtonBase } from "./Button";
import { DialogActions, DialogHeading, DialogSurface, useModalEscape } from "./dialog-surface";
import { Tooltip } from "./Tooltip";
export { Tooltip };
export { ChoiceTooltip } from "./Tooltip";
export { UuidText, compactUuidText } from "./UuidText";
export { Checkbox, Radio } from "./choice-controls";
export { HelpIcon } from "./help-icon";
export {
    DialogActions,
    DialogCloseButton,
    DialogDescription,
    DialogHeading,
    DialogSurface,
    focusDialogOnOpen,
    useModalEscape,
    type DialogSize,
} from "./dialog-surface";
/**
 * The shared confirmation dialog preserves Radix's focus management and keyboard close semantics; callers may supply
 * button copy in the current language or supply a ref-forwarding button as the trigger,
 * and when switching to a result popup, it may be deferred until after focus returns to the trigger, while other calls
 * keep the original timing.
 */
export function ConfirmDialog({
    title,
    children,
    trigger,
    onConfirm,
    triggerClassName,
    triggerIcon,
    triggerTitle,
    confirmClassName,
    disabled,
    confirmAfterClose = false,
    cancelLabel = "取消 / Cancel",
    confirmLabel = "确认 / Confirm",
}: {
    title: string;
    children: ReactNode;
    trigger: string | ReactElement;
    onConfirm: (trigger: HTMLButtonElement | null) => void;
    triggerClassName?: string;
    triggerIcon?: ReactNode;
    triggerTitle?: string;
    confirmClassName?: string;
    disabled?: boolean;
    confirmAfterClose?: boolean;
    cancelLabel?: string;
    confirmLabel?: string;
}) {
    const [open, setOpen] = useState(false);
    const content = useRef<HTMLDivElement>(null);
    useModalEscape(content, open ? () => setOpen(false) : undefined);
    const triggerButton = useRef<HTMLButtonElement>(null);
    const pendingConfirmation = useRef(false);
    return (
        <Dialog.Root open={open} onOpenChange={setOpen}>
            <Dialog.Trigger asChild ref={triggerButton} disabled={disabled}>
                {typeof trigger === "string" ? (
                    <Button
                        tone="secondary"
                        className={triggerClassName}
                        aria-label={triggerIcon ? trigger : undefined}
                        tooltip={triggerTitle ?? (triggerIcon ? trigger : undefined)}
                    >
                        {triggerIcon ?? trigger}
                    </Button>
                ) : (
                    trigger
                )}
            </Dialog.Trigger>
            <DialogSurface
                ref={content}
                confirmation
                onCloseAutoFocus={(event) => {
                    if (!pendingConfirmation.current) return;
                    pendingConfirmation.current = false;
                    const button = triggerButton.current;
                    if (!button?.isConnected || button.disabled) return;
                    event.preventDefault();
                    button.focus({ preventScroll: true });
                    onConfirm(button);
                }}
            >
                <DialogHeading title={title} description={children} confirmation />
                <DialogActions>
                    <Dialog.Close asChild>
                        <Button tone="secondary">{cancelLabel}</Button>
                    </Dialog.Close>
                    <Dialog.Close asChild>
                        <Button
                            className={confirmClassName}
                            onClick={() => {
                                if (confirmAfterClose) pendingConfirmation.current = true;
                                else onConfirm(triggerButton.current);
                            }}
                        >
                            {confirmLabel}
                        </Button>
                    </Dialog.Close>
                </DialogActions>
            </DialogSurface>
        </Dialog.Root>
    );
}
/**
 * The unified page section container first presents the block name with a third-level heading, then renders
 * caller-provided content, keeping feature pages structurally consistent.
 */
export function Section({ title, children }: { title: string; children: ReactNode }) {
    return (
        <section className="vq-section">
            <h3>{title}</h3>
            {children}
        </section>
    );
}
export { AttachmentPreview, AttachmentPreviewAction } from "./AttachmentPreview";
