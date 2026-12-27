import { PreviewButton } from "../../../components/attachments/PreviewButton";
import { SelectedFileList } from "../../../components/attachments/SelectedFileList";
import { useId, useRef, useState, type FormEvent, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { attachmentBatchCount, attachmentFileBytes, attachmentNameCharacters } from "@veriq/contracts";
import type { components } from "@veriq/contracts/openapi";
import { Button, Field, FileInput, Input, Select, SelectItem, Textarea } from "../../../components";
import { Sheet } from "../../../components/Sheet";
import { nonBlankTextPattern } from "../../../components/inline-form-validation";
import { useAction, values } from "../../../components/ui";
import { tx } from "../../../i18n/locale";
import { uploadAttachment, type AttachmentReference } from "../../../transport/attachment-upload";
import { request } from "../../../transport/api";
import { DefectExecutionCombobox } from "./DefectExecutionCombobox";
import { evidenceLabels, submitter, uuid, type SourceEvidenceDraft } from "./defect-form";
import "./defects.css";

type Schemas = components["schemas"];

export function CreateDefectDrawer({
    open,
    fallbackFocus,
    workspaceId,
    sourceDraft,
    signal,
    close,
    afterClose,
}: {
    open: boolean;
    fallbackFocus: RefObject<HTMLButtonElement>;
    workspaceId: string;
    sourceDraft?: SourceEvidenceDraft;
    signal?: AbortSignal;
    close: () => void;
    afterClose: () => void;
}) {
    const id = useId();
    const client = useQueryClient();
    const root = `/workspaces/${workspaceId}/test-defects`;
    const [source, setSource] = useState<SourceEvidenceDraft["type"]>(sourceDraft?.type ?? "manual");
    const [sourceExecutionId, setSourceExecutionId] = useState(sourceDraft?.executionId ?? "");
    const [invalidExecution, setInvalidExecution] = useState(false);
    const fileInput = useRef<HTMLInputElement>(null);
    const [files, setFiles] = useState<File[]>([]);
    const [fileError, setFileError] = useState("");
    const replay = useRef<{ fingerprint: string; files: File[]; requestId: string }>();
    const action = useAction();

    function removeFile(index: number) {
        const input = fileInput.current;
        if (!input || action.busy) return;
        const remaining = files.filter((_, position) => position !== index);
        const selection = new DataTransfer();
        for (const file of remaining) selection.items.add(file);
        input.files = selection.files;
        setFiles(remaining);
        input.focus();
    }

    function submit(event: FormEvent<HTMLFormElement>) {
        const form = values(event);
        if (action.busy || signal?.aborted || fileError) return;
        if (!uuid.test(sourceExecutionId)) {
            document.getElementById(`${id}-source`)?.focus();
            setInvalidExecution(true);
            return;
        }
        const input: Omit<Schemas["TestDefectCreate"], "requestId"> = {
            title: form.title.trim(),
            description: form.description.trim(),
            issueKey: form.issueKey.trim(),
            [source === "manual" ? "manualExecutionId" : "caseExecutionId"]: sourceExecutionId,
        };
        const fingerprint = JSON.stringify(input);
        if (replay.current?.fingerprint !== fingerprint || replay.current.files !== files) {
            replay.current = { fingerprint, files, requestId: crypto.randomUUID() };
        }
        const { requestId } = replay.current;
        void action.submit(
            async (complete) => {
                const attachments: AttachmentReference<Schemas["DefectAttachmentUpload"]>[] = [];
                for (const file of files) attachments.push(await uploadAttachment(workspaceId, "DEFECT", file, signal));
                await request<Schemas["TestDefectDTO"]>(
                    root,
                    "POST",
                    { ...input, requestId, ...(attachments.length && { attachments }) },
                    signal,
                );
                void client.invalidateQueries({ queryKey: ["workspace", workspaceId, "test-defects"] });
                complete(tx("Test defect created."), close);
            },
            { signal, waitingFrom: submitter(event), dismissible: false },
        );
    }

    return (
        <Sheet
            open={open}
            title={tx("Create test defect")}
            resizable
            fallbackFocus={fallbackFocus}
            onAfterClose={afterClose}
            onOpenChange={(next) => {
                if (!next && !action.busy) close();
            }}
        >
            <form
                className="vq-form"
                onSubmit={submit}
                onInput={({ target }) => {
                    if (target instanceof HTMLInputElement && target.id === `${id}-source`) setInvalidExecution(false);
                }}
            >
                <Field
                    label={tx("Test defect title")}
                    htmlFor={`${id}-title`}
                    required
                    hint={tx("Enter a short title for this test defect.")}
                >
                    <Input
                        id={`${id}-title`}
                        name="title"
                        required
                        maxLength={200}
                        pattern={nonBlankTextPattern(200)}
                    />
                </Field>
                <Field
                    label={tx("Test defect description")}
                    htmlFor={`${id}-description`}
                    required
                    hint={tx("Describe the observed failure.")}
                >
                    <Textarea
                        id={`${id}-description`}
                        name="description"
                        required
                        maxLength={8000}
                        onChange={({ currentTarget }) =>
                            currentTarget.setCustomValidity(
                                currentTarget.value && !currentTarget.value.trim()
                                    ? tx("Describe the observed failure.")
                                    : "",
                            )
                        }
                    />
                </Field>
                <div className="vq-defect-attachment-field">
                    <Field
                        label={tx("Defect attachments")}
                        htmlFor={`${id}-attachments`}
                        hint={fileError || tx("Select up to ten files, each at most 10 MiB.")}
                        invalid={Boolean(fileError)}
                    >
                        <FileInput
                            ref={fileInput}
                            id={`${id}-attachments`}
                            multiple
                            disabled={action.busy}
                            onChange={({ currentTarget }) => {
                                const selected = Array.from(currentTarget.files ?? []);
                                const invalid =
                                    selected.length > attachmentBatchCount ||
                                    selected.some(
                                        (file) =>
                                            file.size === 0 ||
                                            file.size > attachmentFileBytes ||
                                            [...file.name].length > attachmentNameCharacters,
                                    );
                                const message = invalid
                                    ? tx("Use 1–10 nonempty files, up to 10 MiB each and 255 characters per name.")
                                    : "";
                                if (invalid) currentTarget.value = "";
                                currentTarget.setCustomValidity(message);
                                setFileError(message);
                                setFiles(invalid ? [] : selected);
                            }}
                        />
                    </Field>
                    {fileError && (
                        <Button
                            tone="secondary"
                            disabled={action.busy}
                            onClick={() => {
                                fileInput.current?.setCustomValidity("");
                                setFileError("");
                                fileInput.current?.focus();
                            }}
                        >
                            {tx("Continue without attachments")}
                        </Button>
                    )}
                    <SelectedFileList
                        files={files.map((file) => ({
                            name: file.name,
                            preview: <PreviewButton file={file} name={file.name} />,
                        }))}
                        disabled={action.busy}
                        onRemove={removeFile}
                    />
                </div>
                <Field
                    label={tx("External issue Key")}
                    htmlFor={`${id}-issue`}
                    hint={tx("Enter the external ticket key, if available (for example, QA-123).")}
                >
                    <Input id={`${id}-issue`} name="issueKey" maxLength={100} />
                </Field>
                <Field
                    label={tx("Test defect source type")}
                    htmlFor={`${id}-type`}
                    hint={tx("Choose the type of execution in which the defect was found.")}
                    required
                >
                    <Select
                        id={`${id}-type`}
                        value={source}
                        onValueChange={(value) => {
                            const next = value === "manual" ? "manual" : "automated";
                            if (next !== source) {
                                setSource(next);
                                setSourceExecutionId("");
                                setInvalidExecution(false);
                            }
                        }}
                        required
                        escapeClosesSelectOnly
                    >
                        <SelectItem value="manual">{tx(evidenceLabels.manual)}</SelectItem>
                        <SelectItem value="automated">{tx(evidenceLabels.automated)}</SelectItem>
                    </Select>
                </Field>
                <Field
                    label={tx("Source execution ID")}
                    htmlFor={`${id}-source`}
                    required
                    hint={tx(
                        source === "manual"
                            ? "Select a failed or blocked manual execution."
                            : "Select a failed execution of a published test case.",
                    )}
                    invalid={invalidExecution}
                >
                    <DefectExecutionCombobox
                        key={source}
                        id={`${id}-source`}
                        root={root}
                        scope={{ source }}
                        signal={signal}
                        value={sourceExecutionId}
                        required
                        disabled={action.busy}
                        onChange={(value) => {
                            setSourceExecutionId(value);
                            setInvalidExecution(false);
                        }}
                        onFocus={() => setInvalidExecution(false)}
                    />
                </Field>
                <div className="vq-actions vq-test-defect-form-actions">
                    <Button size="regular" tone="secondary" onClick={close} disabled={action.busy}>
                        {tx("Cancel")}
                    </Button>
                    <Button size="regular" type="submit" disabled={action.busy}>
                        {tx("Create test defect")}
                    </Button>
                </div>
            </form>
        </Sheet>
    );
}
