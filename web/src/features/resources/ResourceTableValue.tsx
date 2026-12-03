import { useLayoutEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { tx } from "../../i18n/locale";
import { Button } from "../../components";

/**
 * * Resource names and IDs truncate to a single line, and the keyboard can open the full value from a text button;
 * when the primary name already has a detail action, it still goes directly to the editor.
 */
export function ResourceTableValue({ value, label, open }: { value: string; label: string; open?: () => void }) {
    const [element, setElement] = useState<HTMLElement | null>(null);
    const [truncated, setTruncated] = useState(false);
    // Add an open-full-text button only for static values that are actually truncated; ordinary dataset names
    // remain text, and overflow is rechecked on width or font-size changes.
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
