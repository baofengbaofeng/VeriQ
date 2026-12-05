import { useEffect, useRef, useState, type MouseEvent } from "react";
import { DialogActions } from "@veriq/ui";
import { ActionDialog } from "../../components/ActionDialog";
import { Button, Field, Input, Sheet, Textarea } from "../../components";
import { FormDialog } from "../../components/FormDialog";
import { nonBlankTextPattern } from "../../components/inline-form-validation";
import { useOperationFeedback, type PendingOperation } from "../../components/operation-feedback";
import { tx } from "../../i18n/locale";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { usePreviewCopy } from "./copy";

export function DialogExamples() {
    const t = usePreviewCopy();
    const feedback = useOperationFeedback();
    const [removed, setRemoved] = useState(false);
    const [actionOpen, setActionOpen] = useState(false);
    const [pinned, setPinned] = useState(false);
    const [formOpen, setFormOpen] = useState(false);
    const [savedName, setSavedName] = useState("");
    const pending = useRef<{ timer: number; operation: PendingOperation }>();
    useEffect(
        () => () => {
            if (!pending.current) return;
            window.clearTimeout(pending.current.timer);
            pending.current.operation.withdraw();
        },
        [],
    );

    function showWaiting(event: MouseEvent<HTMLButtonElement>) {
        const operation = feedback.showPending(t("waiting"), {
            trigger: event.currentTarget,
            dismissible: false,
            onClose: () => undefined,
        });
        const timer = window.setTimeout(() => {
            pending.current = undefined;
            operation.complete("success", t("completed"));
        }, 1400);
        pending.current = { timer, operation };
    }

    return (
        <div className="vq-preview-stack">
            <div className="vq-preview-example">
                <h3>{t("feedback")}</h3>
                <div className="vq-preview-controls">
                    <Button size="regular" onClick={() => feedback.showSuccess(t("completed"))}>
                        {t("successButton")}
                    </Button>
                    <Button size="regular" tone="danger" onClick={() => feedback.showFailure(t("failed"))}>
                        {t("failureButton")}
                    </Button>
                    <Button size="regular" tone="secondary" onClick={showWaiting}>
                        {t("waitingButton")}
                    </Button>
                </div>
            </div>
            <div className="vq-preview-example">
                <h3>{t("confirmation")}</h3>
                <div className="vq-preview-controls">
                    <ConfirmDialog
                        title={t("remove")}
                        trigger={t("remove")}
                        confirmClassName="vq-danger"
                        disabled={removed}
                        onConfirm={() => setRemoved(true)}
                    >
                        {t("removeHint")}
                    </ConfirmDialog>
                    {removed && (
                        <Button size="regular" tone="secondary" onClick={() => setRemoved(false)}>
                            {t("restore")}
                        </Button>
                    )}
                    <span role="status">{t(removed ? "removed" : "available")}</span>
                </div>
            </div>
            <div className="vq-preview-example">
                <div className="vq-preview-controls">
                    <Button size="regular" tone="secondary" onClick={() => setActionOpen(true)}>
                        {t("action")}
                    </Button>
                    <Button size="regular" tone="secondary" onClick={() => setFormOpen(true)}>
                        {t("form")}
                    </Button>
                </div>
                {pinned && <p role="status">{t("pinned")}</p>}
                {savedName && (
                    <p role="status">
                        {t("savedName")}
                        {savedName}
                    </p>
                )}
            </div>
            <ActionDialog
                open={actionOpen}
                onOpenChange={setActionOpen}
                title={t("action")}
                description={t("actionHint")}
                action={
                    <Button
                        size="regular"
                        onClick={() => {
                            setPinned(true);
                            setActionOpen(false);
                        }}
                    >
                        {t("pin")}
                    </Button>
                }
            />
            <FormDialog open={formOpen} onOpenChange={setFormOpen} title={t("form")}>
                <form
                    className="stack"
                    onSubmit={(event) => {
                        event.preventDefault();
                        setSavedName(String(new FormData(event.currentTarget).get("name")).trim());
                        setFormOpen(false);
                    }}
                >
                    <Field label={t("name")} hint={t("nameHint")} required>
                        <Input name="name" required pattern={nonBlankTextPattern(80)} maxLength={80} />
                    </Field>
                    <DialogActions>
                        <Button size="regular" tone="secondary" onClick={() => setFormOpen(false)}>
                            {tx("Cancel")}
                        </Button>
                        <Button size="regular" type="submit">
                            {tx("Save")}
                        </Button>
                    </DialogActions>
                </form>
            </FormDialog>
        </div>
    );
}

export function DrawerExample() {
    const t = usePreviewCopy();
    const [open, setOpen] = useState(false);
    const [draft, setDraft] = useState("");
    return (
        <>
            <Button size="regular" onClick={() => setOpen(true)}>
                {t("openDrawer")}
            </Button>
            <Sheet open={open} onOpenChange={setOpen} title={t("drawerTitle")} size="narrow" resizable>
                <div className="vq-preview-stack">
                    <Field label={t("draft")} hint={t("draftHint")}>
                        <Textarea value={draft} onChange={(event) => setDraft(event.target.value)} />
                    </Field>
                    <ConfirmDialog
                        title={t("resetDraft")}
                        trigger={t("resetDraft")}
                        disabled={!draft}
                        onConfirm={() => setDraft("")}
                    >
                        {t("resetDraftHint")}
                    </ConfirmDialog>
                </div>
            </Sheet>
        </>
    );
}
