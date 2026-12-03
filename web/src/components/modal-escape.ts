/**
 * Still handle the exit key during modal layer handoffs. When the browser temporarily returns focus to the page body,
 * dispatch according to the actually accessible topmost dialog.
 */
import { useLayoutEffect, type RefObject } from "react";

/**
 * Forms and operation results both use the main area or its focusable heading as a temporary fallback position, so
 * focus can still be returned to the original entry after the form unmounts.
 */
export function modalPageFocusFallback() {
    return document.querySelector<HTMLElement>("main h1[tabindex='-1'], main[tabindex='-1']");
}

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
