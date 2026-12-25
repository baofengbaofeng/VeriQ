import type { ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { DialogActions } from "@veriq/ui";
import { FormDialog } from "./FormDialog";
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
        <FormDialog open={open} onOpenChange={onOpenChange} title={title} description={description} confirmation>
            <DialogActions>
                <Dialog.Close asChild>
                    <Button size="regular" tone="secondary">
                        {tx("Cancel")}
                    </Button>
                </Dialog.Close>
                {action}
            </DialogActions>
        </FormDialog>
    );
}
