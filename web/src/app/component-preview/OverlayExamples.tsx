import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Checkbox, DialogActions, Radio } from "@veriq/ui";
import { ActionDialog } from "../../components/ActionDialog";
import { Button, Field, Input, Sheet, Textarea } from "../../components";
import { FormDialog } from "../../components/FormDialog";
import { nonBlankTextPattern } from "../../components/inline-form-validation";
import { useOperationFeedback, type PendingOperation } from "../../components/operation-feedback";
import { tx } from "../../i18n/locale";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { usePreviewCopy } from "./copy";

function useExampleDialog(active: boolean) {
    const [open, setOpen] = useState(false);
    useEffect(() => {
        if (!active) setOpen(false);
    }, [active]);
    return [active && open, setOpen] as const;
}

export function FeedbackExample({ active }: { active: boolean }) {
    const t = usePreviewCopy();
    const feedback = useOperationFeedback();
    const pending = useRef<{ timer: number; operation: PendingOperation }>();
    useEffect(() => {
        if (!active) return;
        return () => {
            if (!pending.current) return;
            window.clearTimeout(pending.current.timer);
            pending.current.operation.withdraw();
            pending.current = undefined;
        };
    }, [active]);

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
    );
}

export function ConfirmationExample({ active }: { active: boolean }) {
    const t = usePreviewCopy();
    const [removed, setRemoved] = useState(false);
    if (!active) return null;
    return (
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
    );
}

export function ActionExample({ active }: { active: boolean }) {
    const t = usePreviewCopy();
    const [open, setOpen] = useExampleDialog(active);
    const [pinned, setPinned] = useState(false);
    return (
        <>
            <Button size="regular" tone="secondary" onClick={() => setOpen(true)}>
                {t("action")}
            </Button>
            {pinned && <p role="status">{t("pinned")}</p>}
            <ActionDialog
                open={open}
                onOpenChange={setOpen}
                title={t("action")}
                description={t("actionHint")}
                action={
                    <Button
                        size="regular"
                        onClick={() => {
                            setPinned(true);
                            setOpen(false);
                        }}
                    >
                        {t("pin")}
                    </Button>
                }
            />
        </>
    );
}

export function FormExample({ active }: { active: boolean }) {
    const t = usePreviewCopy();
    const [open, setOpen] = useExampleDialog(active);
    const [savedName, setSavedName] = useState("");
    return (
        <>
            <Button size="regular" tone="secondary" onClick={() => setOpen(true)}>
                {t("form")}
            </Button>
            {savedName && (
                <p role="status">
                    {t("savedName")}
                    {savedName}
                </p>
            )}
            <FormDialog
                open={open}
                onOpenChange={setOpen}
                title={t("form")}
                description={tx("Enter a sample name and save it to update the preview.")}
            >
                <form
                    className="stack"
                    onSubmit={(event) => {
                        event.preventDefault();
                        setSavedName(String(new FormData(event.currentTarget).get("name")).trim());
                        setOpen(false);
                    }}
                >
                    <Field label={t("name")} hint={t("nameHint")} required>
                        <Input name="name" required pattern={nonBlankTextPattern(80)} maxLength={80} />
                    </Field>
                    <div className="vq-preview-controls" role="group" aria-label={t("checkboxInputs")}>
                        <label className="check">
                            <Checkbox name="enabled" defaultChecked />
                            {tx("Enabled")}
                        </label>
                        <label className="check">
                            <Checkbox defaultChecked disabled />
                            {tx("Disabled")}
                        </label>
                    </div>
                    <div className="vq-preview-controls" role="radiogroup" aria-label={t("radioButtons")}>
                        <label className="check">
                            <Radio name="example-status" value="ready" defaultChecked />
                            {t("ready")}
                        </label>
                        <label className="check">
                            <Radio name="example-status" value="paused" />
                            {t("paused")}
                        </label>
                    </div>
                    <DialogActions>
                        <Button size="regular" tone="secondary" onClick={() => setOpen(false)}>
                            {tx("Cancel")}
                        </Button>
                        <Button size="regular" type="submit">
                            {tx("Save")}
                        </Button>
                    </DialogActions>
                </form>
            </FormDialog>
        </>
    );
}

export function DrawerExample({ active }: { active: boolean }) {
    const t = usePreviewCopy();
    const [open, setOpen] = useExampleDialog(active);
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
