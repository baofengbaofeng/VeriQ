import { LibraryPreview, PreviewButton } from "../../components/attachments/PreviewButton";
import { useRef, useState } from "react";
import { DialogActions, UuidText } from "@veriq/ui";
import { Button, Field, FileInput } from "../../components";
import { FormDialog } from "../../components/FormDialog";
import { tx } from "../../i18n/locale";
import type { StepManifest, StepFileReplacement } from "../../transport/step-files";
import { AttachmentPicker } from "../workspaces/attachments/AttachmentLibrary";

export function PlanStepFiles({
    workspaceId,
    signal,
    files,
    canEdit,
    canPreview,
    returnFocus,
    busy,
    close,
    submit,
}: {
    workspaceId: string;
    signal: AbortSignal;
    files: StepManifest;
    canEdit: boolean;
    canPreview: boolean;
    returnFocus: HTMLElement;
    busy: boolean;
    close: () => void;
    submit: (from: HTMLElement, files: Map<string, StepFileReplacement>) => void;
}) {
    const inputs = useRef(new Map<string, HTMLInputElement>());
    const [selected, setSelected] = useState(new Map<string, StepFileReplacement>());
    function replace(id: string, file?: StepFileReplacement) {
        const input = inputs.current.get(id);
        if (input && (!file || "id" in file)) input.value = "";
        const next = new Map(selected);
        if (file && !("id" in file && file.id === id)) next.set(id, file);
        else next.delete(id);
        setSelected(next);
    }
    return (
        <FormDialog
            open
            onOpenChange={(open) => {
                if (!open) close();
            }}
            busy={busy}
            returnFocus={returnFocus}
            title={tx("Execution input files")}
            description={tx(canEdit ? "Execution file defaults" : "Execution defaults only")}
        >
            <div className="vq-fields">
                {Object.values(files).map(({ versionId, name }) => {
                    const replacement = selected.get(versionId);
                    return (
                        <div key={versionId}>
                            <strong>{name}</strong>
                            {canPreview && (
                                <LibraryPreview
                                    workspace={workspaceId}
                                    name={name}
                                    version={versionId}
                                    signal={signal}
                                />
                            )}{" "}
                            · <UuidText>{versionId}</UuidText>
                            {canEdit && (
                                <Field label={tx("Replace step file")} htmlFor={versionId} hideLabel>
                                    <FileInput
                                        ref={(node) => {
                                            if (node) inputs.current.set(versionId, node);
                                            else inputs.current.delete(versionId);
                                        }}
                                        id={versionId}
                                        disabled={busy}
                                        aria-label={tx("Replace step file") + " " + name}
                                        onChange={(event) => replace(versionId, event.currentTarget.files?.[0])}
                                    />
                                    <AttachmentPicker
                                        workspaceId={workspaceId}
                                        signal={signal}
                                        disabled={busy}
                                        choose={(file) => replace(versionId, file)}
                                    />
                                    {replacement instanceof File && (
                                        <PreviewButton file={replacement} name={replacement.name} />
                                    )}
                                    {replacement && "id" in replacement && (
                                        <span className="vq-library-wrap">
                                            {replacement.name} · v{replacement.version}
                                            {canPreview && (
                                                <LibraryPreview
                                                    workspace={workspaceId}
                                                    name={replacement.name}
                                                    version={replacement.id}
                                                    signal={signal}
                                                />
                                            )}
                                        </span>
                                    )}
                                    {replacement && (
                                        <Button tone="ghost" disabled={busy} onClick={() => replace(versionId)}>
                                            {tx("Restore default file")}
                                        </Button>
                                    )}
                                </Field>
                            )}
                        </div>
                    );
                })}
            </div>
            <DialogActions>
                <Button tone="secondary" disabled={busy} onClick={close}>
                    {tx("Cancel")}
                </Button>
                <Button disabled={busy} onClick={(e) => submit(e.currentTarget, canEdit ? selected : new Map())}>
                    {tx("Run now with files")}
                </Button>
            </DialogActions>
        </FormDialog>
    );
}
