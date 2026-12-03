import { useLayoutEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { tx } from "../../i18n/locale";
import { Button } from "../../components";

/**
 * * 资源名称与标识在单行内截断，键盘可从文本按钮打开完整值；主要名称已有详情动作时仍直接进入编辑器。
 */
export function ResourceTableValue({ value, label, open }: { value: string; label: string; open?: () => void }) {
    const [element, setElement] = useState<HTMLElement | null>(null);
    const [truncated, setTruncated] = useState(false);
    // 只为确实截断的静态值添加打开全文的按钮，普通数据集名称仍是文本；改宽或切换字号时重新检查溢出。
    useLayoutEffect(() => {
        if (open || !element || element.textContent !== value) return;
        const update = () => setTruncated(element.scrollWidth > element.clientWidth);
        const resize = new ResizeObserver(update);
        update();
        resize.observe(element);
        return () => resize.disconnect();
    }, [element, open, value]);
    if (!open && !truncated)
        return (
            <span ref={setElement} className="vq-resource-table-value">
                {value}
            </span>
        );
    const trigger = (
        <Button
            ref={open ? undefined : setElement}
            tone="ghost"
            size="compact"
            className="vq-resource-table-value"
            title={value}
            onClick={open}
        >
            {value}
        </Button>
    );
    if (open) return trigger;
    return (
        <Dialog.Root>
            <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>
            <Dialog.Portal>
                <Dialog.Overlay className="vq-overlay" />
                <Dialog.Content className="vq-dialog vq-resource-value-dialog">
                    <Dialog.Title>{label}</Dialog.Title>
                    <Dialog.Description>{value}</Dialog.Description>
                    <Dialog.Close asChild>
                        <Button size="compact" tone="secondary">
                            {tx("Close")}
                        </Button>
                    </Dialog.Close>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    );
}
