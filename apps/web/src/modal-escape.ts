/**
 * 在模态层交接期间仍处理退出键。当浏览器暂时把焦点放回页面主体时，按实际可访问的顶层弹窗分派。
 */
import { useLayoutEffect, type RefObject } from "react";

/**
 * 表单和操作结果都以主区或其可聚焦标题作为临时回退位置，以便表单卸载后仍能将焦点归还到原来的入口。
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
