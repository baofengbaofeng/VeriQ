/**
 * Files awaiting send exist only in the current session view, and their content is read into the submission body
 * within limits; saved turns render only the file metadata persisted by the server.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useDropzone } from "react-dropzone";
import { attachmentBatchCount, attachmentFileBytes } from "@veriq/contracts";
import { Tooltip } from "../../../components/Tooltip";
import { tx, useAppLocale } from "../../../i18n/locale";
import type { AgentSchemas } from "../adapters";
import type { DefectDraftAttachment } from "../defect-draft";
import { fileBase64 } from "../../../lib/file-base64";

type Upload = NonNullable<AgentSchemas["AgentTurnSubmit"]["attachments"]>[number];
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
// Preserve the space previously reserved for inline guidance when the footer can fit it beside the send controls.
const inlineGuidanceWidth = 220;

export function AgentAttachmentPicker({
    disabled,
    reattach,
    onAdd,
}: {
    disabled: boolean;
    reattach: boolean;
    onAdd: (files: File[]) => void;
}) {
    useAppLocale();
    const row = useRef<HTMLDivElement>(null);
    const helpId = useId();
    const [compact, setCompact] = useState(false);
    useLayoutEffect(() => {
        const element = row.current;
        if (!element) return;
        setCompact(element.getBoundingClientRect().width < inlineGuidanceWidth);
        const observer = new ResizeObserver(([entry]) => {
            if (entry) setCompact(entry.contentRect.width < inlineGuidanceWidth);
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, []);

    const picker = useDropzone({
        onDrop: (files) => {
            onAdd(files);
            picker.clearFiles();
        },
        disabled,
        noDrag: true,
        useFsAccessApi: false,
    });
    const guidance = tx(reattach ? "Reattach the original files to reuse them." : "Attachment upload guidance");
    const showTooltip = compact && !reattach;
    return (
        <div ref={row} className="vq-agent-composer-attachments">
            <input
                {...picker.getInputProps({
                    "aria-label": tx("Select attachments"),
                    hidden: true,
                    style: { display: "none" },
                    accept: agentAttachmentAccept,
                    disabled,
                })}
            />
            <Tooltip content={showTooltip ? guidance : null} disableHoverableContent>
                <button
                    type="button"
                    className="vq-agent-attach"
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
                </button>
            </Tooltip>
            <p id={helpId} className={showTooltip ? "vq-visually-hidden" : "vq-agent-attachment-help"}>
                {guidance}
            </p>
        </div>
    );
}

/**
 * Staged attachments use local IDs to separate independent action areas; file name and size projections serve
 * previews, and real content is read only when the user submits.
 */
export interface StagedAgentAttachment extends Metadata {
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
        if (!mediaType || !file.size || [...file.name].length > 180) throw new Error("AGENT_ATTACHMENT_INVALID");
        if (!supportsImages && mediaType.startsWith("image/")) throw new Error("AGENT_IMAGE_UNSUPPORTED");
        return { id: crypto.randomUUID(), file, name: file.name, sizeBytes: file.size, mediaType };
    });
    return [...current, ...next];
}

/**
 * Encode browser files only when the user sends; chunked conversion limits function argument counts, and after a
 * session switch, already-read material is no longer converted nor a submission ID established.
 */
export async function encodeAgentAttachments(
    attachments: StagedAgentAttachment[],
    signal: AbortSignal,
): Promise<Upload[]> {
    const encoded: Upload[] = [];
    for (const { file, name, mediaType } of attachments) {
        encoded.push({ name, mediaType, dataBase64: await fileBase64(file, signal) });
    }
    return encoded;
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
 * The staged list provides removable local thumbnails, while the history list shows only name and original size and
 * never re-reads, downloads, or resends the original file.
 */
export function AgentAttachmentList({
    attachments,
    remove,
    disabled,
}: {
    attachments: readonly (Metadata | StagedAgentAttachment | (DefectDraftAttachment & { unavailable: boolean }))[];
    remove?: (id: string) => void;
    disabled?: boolean;
}) {
    if (!attachments.length) return null;
    return (
        <ul className="vq-agent-attachments" aria-label={tx(remove ? "Selected attachments" : "Attachments")}>
            {attachments.map((attachment, index) => {
                const local = "file" in attachment ? attachment : undefined;
                const selectionId = "id" in attachment ? attachment.id : undefined;
                const unavailable = "unavailable" in attachment && attachment.unavailable;
                const size = attachment.sizeBytes;
                return (
                    <li key={selectionId ?? index} className="vq-agent-attachment">
                        {local?.mediaType.startsWith("image/") && (
                            <AttachmentThumbnail file={local.file} mediaType={local.mediaType} />
                        )}
                        <Tooltip content={attachment.name} disableHoverableContent>
                            <span>{attachment.name}</span>
                        </Tooltip>
                        <small>{size >= 1024 ? `${sizes.format(size / 1024)} KiB` : `${sizes.format(size)} B`}</small>
                        {unavailable && <small>{tx("Not supported by this Agent model")}</small>}
                        {selectionId && remove && (
                            <button
                                type="button"
                                disabled={disabled}
                                aria-label={tx("Remove {{name}}", { name: attachment.name })}
                                onClick={() => remove(selectionId)}
                            >
                                ×
                            </button>
                        )}
                    </li>
                );
            })}
        </ul>
    );
}
