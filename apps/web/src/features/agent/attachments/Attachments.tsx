import { PreviewButton } from "../../../components/attachments/PreviewButton";
/**
 * Files awaiting send exist only in the current session view. Saved turns render only the file metadata
 * persisted by the server.
 */
import { useEffect, useId, useRef, useState } from "react";
import { useDropzone } from "react-dropzone";
import { attachmentBatchCount, attachmentFileBytes, attachmentNameCharacters } from "@veriq/contracts";
import { IconButton } from "../../../components/Button";
import { Tooltip } from "../../../components/Tooltip";
import { tx, useAppLocale } from "../../../i18n/locale";
import type { AgentSchemas } from "../adapters";
import type { AgentDraftAttachment } from "../draft-attachment";
import { uploadAttachment, type AttachmentReference } from "../../../transport/attachment-upload";

type Upload = AttachmentReference<AgentSchemas["AgentAttachmentUpload"]>;
type Metadata = NonNullable<AgentSchemas["AgentTurnDTO"]["attachmentDetails"]>[number];
const fileTypes: Partial<Record<string, Upload["mediaType"]>> = {
    txt: "text/plain",
    md: "text/markdown",
    markdown: "text/markdown",
    csv: "text/csv",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
};
const sizes = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const draftPreviewCount = 2;

export function agentAttachmentMediaType(name: string) {
    const dot = name.lastIndexOf(".");
    const suffix = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
    return Object.hasOwn(fileTypes, suffix) ? fileTypes[suffix] : undefined;
}

/**
 * The file picker accepts the same suffixes as the backend. The browser may miss textual MIME types, but actual
 * content is still checked by the server, which blocks sending on failure.
 */
const agentAttachmentAccept = Object.keys(fileTypes)
    .map((suffix) => `.${suffix}`)
    .join(",");

const paperclipPath = "m21 11-8.5 8.5a5 5 0 0 1-7-7L14 4a3 3 0 0 1 4 4l-8.5 8.5a1 1 0 0 1-1.5-1.5L16 7";

export function AgentAttachmentPicker({
    disabled,
    reattach,
    onAdd,
}: {
    disabled: boolean;
    reattach: boolean;
    onAdd?: (files: File[]) => void;
}) {
    useAppLocale();
    const helpId = useId();

    const picker = useDropzone({
        onDrop: (files) => {
            onAdd?.(files);
            picker.clearFiles();
        },
        disabled,
        noDrag: true,
        useFsAccessApi: false,
    });
    const guidance = tx(reattach ? "Reattach the original files to reuse them." : "Attachment upload guidance");
    return (
        <div className="vq-agent-composer-attachments">
            <input
                {...picker.getInputProps({
                    "aria-label": tx("Select attachments"),
                    hidden: true,
                    style: { display: "none" },
                    accept: agentAttachmentAccept,
                    disabled,
                })}
            />
            <Tooltip content={guidance} disableHoverableContent>
                <IconButton
                    type="button"
                    disabled={disabled}
                    aria-label={tx("Add attachments")}
                    aria-describedby={helpId}
                    onClick={picker.open}
                >
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                        <path
                            d={paperclipPath}
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                        />
                    </svg>
                </IconButton>
            </Tooltip>
            <span id={helpId} className="vq-visually-hidden">
                {guidance}
            </span>
        </div>
    );
}

/**
 * Staged attachments use local IDs to separate independent action areas; file name and size projections serve
 * previews, and real content is read only when the user submits.
 */
export interface StagedAgentAttachment extends Metadata {
    mediaType: Upload["mediaType"];
    id: string;
    file: File;
}

/**
 * On selection, validate count, individual file size and the image switch against the current staged list;
 * failure keeps the existing list and starts no model request.
 */
export function stageAgentAttachments(
    current: StagedAgentAttachment[],
    files: readonly File[],
    supportsImages: boolean,
): StagedAgentAttachment[] {
    if (current.length + files.length > attachmentBatchCount) throw new Error("AGENT_ATTACHMENT_LIMIT");
    const next = files.map((file) => {
        if (file.size > attachmentFileBytes) throw new Error("AGENT_ATTACHMENT_LIMIT");
        const mediaType = agentAttachmentMediaType(file.name);
        if ([...file.name].length > attachmentNameCharacters) throw new Error("AGENT_ATTACHMENT_NAME_LIMIT");
        if (!mediaType || !file.size) throw new Error("AGENT_ATTACHMENT_INVALID");
        if (!supportsImages && mediaType.startsWith("image/")) throw new Error("AGENT_IMAGE_UNSUPPORTED");
        return { id: crypto.randomUUID(), file, name: file.name, sizeBytes: file.size, mediaType };
    });
    return [...current, ...next];
}

/**
 * Upload browser and shortcut files only on send, preserving draft order for the replay digest. A session
 * switch interrupts the upload before the turn can be submitted.
 */
export async function uploadAgentAttachments(
    workspaceId: string,
    attachments: StagedAgentAttachment[],
    signal: AbortSignal,
): Promise<Upload[]> {
    const uploads: Upload[] = [];
    for (const { file, mediaType } of attachments) {
        uploads.push({ ...(await uploadAttachment(workspaceId, "ASSISTANT", file, signal)), mediaType });
    }
    return uploads;
}

function AttachmentThumbnail({ file, mediaType }: Pick<StagedAgentAttachment, "file" | "mediaType">) {
    const [source, setSource] = useState<string>();
    useEffect(() => {
        const url = URL.createObjectURL(file.slice(0, file.size, mediaType));
        setSource(url);
        return () => URL.revokeObjectURL(url);
    }, [file, mediaType]);
    return source ? <img src={source} alt="" /> : null;
}

/**
 * The history list links stored originals to an explicit download action. Drafts remain local until submission.
 */
export function AgentAttachmentList({
    attachments,
    compactDraft = false,
    historyPath,
    saveOriginal,
    remove,
    disabled,
}: {
    attachments: readonly (Metadata | StagedAgentAttachment | (AgentDraftAttachment & { unavailable: boolean }))[];
    compactDraft?: boolean;
    historyPath?: string;
    saveOriginal?: (id: string, trigger: HTMLElement) => void;
    remove?: (id: string) => void;
    disabled?: boolean;
}) {
    const listId = useId();
    const removeButtons = useRef<(HTMLButtonElement | null)[]>([]);
    const [expanded, setExpanded] = useState(false);
    if (!attachments.length) return null;
    const canExpand = compactDraft && attachments.length > draftPreviewCount;
    const visible = canExpand && !expanded ? attachments.slice(0, draftPreviewCount) : attachments;
    const list = (
        <ul
            id={compactDraft ? listId : undefined}
            className="vq-agent-attachments"
            aria-label={tx(remove ? "Selected attachments" : "Attachments")}
            tabIndex={canExpand && expanded ? 0 : undefined}
        >
            {visible.map((attachment, index) => {
                const local = "file" in attachment ? attachment : undefined;
                const selectionId = "id" in attachment ? attachment.id : undefined;
                const unavailable = "unavailable" in attachment && attachment.unavailable;
                const original = "attachmentId" in attachment ? attachment.attachmentId : undefined;
                const size = attachment.sizeBytes;
                return (
                    <li key={selectionId ?? index} className="vq-agent-attachment">
                        {local?.mediaType.startsWith("image/") && (
                            <AttachmentThumbnail file={local.file} mediaType={local.mediaType} />
                        )}
                        <Tooltip content={attachment.name} disableHoverableContent>
                            <span className="vq-agent-attachment-name" tabIndex={compactDraft ? 0 : undefined}>
                                {attachment.name}
                            </span>
                        </Tooltip>
                        {size !== undefined && (
                            <small>
                                {size >= 1024 ? `${sizes.format(size / 1024)} KiB` : `${sizes.format(size)} B`}
                            </small>
                        )}
                        {local?.file && !unavailable && <PreviewButton name={attachment.name} file={local.file} />}
                        {historyPath && original && (
                            <PreviewButton name={attachment.name} path={historyPath + "/" + original} size={size} />
                        )}
                        {historyPath &&
                            (original ? (
                                saveOriginal ? (
                                    <button
                                        type="button"
                                        onClick={(event) => saveOriginal(original, event.currentTarget)}
                                    >
                                        {tx("Download original")}
                                    </button>
                                ) : (
                                    <a href={`${historyPath}/${original}`} download={attachment.name}>
                                        {tx("Download original")}
                                    </a>
                                )
                            ) : (
                                <small>{tx("Original unavailable")}</small>
                            ))}
                        {unavailable && <small>{tx("Unsupported attachment format")}</small>}
                        {selectionId && remove && (
                            <button
                                ref={(button) => {
                                    removeButtons.current[index] = button;
                                }}
                                data-vq-icon-only=""
                                type="button"
                                disabled={disabled}
                                aria-label={tx("Remove {{name}}", { name: attachment.name })}
                                onClick={() => {
                                    const adjacent =
                                        removeButtons.current[index + 1] ?? removeButtons.current[index - 1];
                                    adjacent?.focus();
                                    if (compactDraft && attachments.length === draftPreviewCount + 1)
                                        setExpanded(false);
                                    remove(selectionId);
                                }}
                            >
                                ×
                            </button>
                        )}
                    </li>
                );
            })}
        </ul>
    );
    return compactDraft ? (
        <div className="vq-agent-draft-attachments">
            <div className="vq-agent-draft-heading">
                <span>
                    {tx("Attachments")} · {sizes.format(attachments.length)}
                </span>
                {canExpand && (
                    <button
                        type="button"
                        className="vq-agent-show-toggle"
                        aria-expanded={expanded}
                        aria-controls={listId}
                        onClick={() => setExpanded((open) => !open)}
                    >
                        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none">
                            <path
                                d={expanded ? "m6 15 6-6 6 6" : "m6 9 6 6 6-6"}
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            />
                        </svg>
                        {expanded
                            ? tx("Collapse attachments")
                            : tx("Show all {{total}} attachments", { total: attachments.length })}
                    </button>
                )}
            </div>
            {list}
        </div>
    ) : (
        list
    );
}
