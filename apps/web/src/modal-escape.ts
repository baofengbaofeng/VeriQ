/**
 * 在模态层交接期间仍处理退出键。当浏览器暂时把焦点放回页面主体时，按实际可访问的顶层弹窗分派。
 */
import { useLayoutEffect, type RefObject } from "react";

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
            if (target instanceof Element && target.closest('[aria-haspopup][aria-expanded="true"]')) return;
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
