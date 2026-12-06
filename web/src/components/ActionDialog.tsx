import type { ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { DialogActions, DialogCloseButton, DialogDescription, DialogHeading, DialogSurface } from "@veriq/ui";
import { tx, useAppLocale } from "../i18n/locale";
import { Button } from "./Button";

/**
 * An externally opened action dialog shares its dismiss controls and action row.
 */
export function ActionDialog({
    open,
    onOpenChange,
    title,
    description,
    action,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    description: ReactNode;
    action: ReactNode;
}) {
    useAppLocale();
    return (
        <Dialog.Root open={open} onOpenChange={onOpenChange}>
            <DialogSurface>
                <DialogHeading title={title}>
                    <DialogCloseButton label={tx("Close")} />
                </DialogHeading>
                <DialogDescription className="vq-workspace-key-hint">{description}</DialogDescription>
                <DialogActions>
                    <Dialog.Close asChild>
                        <Button size="regular" tone="secondary">
                            {tx("Cancel")}
                        </Button>
                    </Dialog.Close>
                    {action}
                </DialogActions>
            </DialogSurface>
        </Dialog.Root>
    );
}
