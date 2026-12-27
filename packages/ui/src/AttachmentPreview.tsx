import * as Dialog from "@radix-ui/react-dialog";
import { createContext, useContext, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { DialogCloseButton, DialogSurface, useModalEscape } from "./dialog-surface";
import "./attachment-preview.css";

const ActionTarget = createContext<HTMLDivElement | null>(null);

function previewLayout(ext: string) {
    if (/^(docx?|odt|rtf)$/.test(ext)) return "paper";
    if (ext === "pdf") return "pdf";
    if (/^(md|markdown|html?|txt)$/.test(ext)) return "reading";
    if (/^(xlsx?|ods|csv|tsv|xmind)$/.test(ext)) return "canvas";
    if (/^(pptx?|odp)$/.test(ext)) return "slides";
    if (/^(zip|tar|tgz|gz)$/.test(ext)) return "archive";
    if (/^(mp3|wav|ogg|m4a|flac|aac|oga|opus)$/.test(ext)) return "audio";
    return "standard";
}

function FileBadge({ ext }: { ext: string }) {
    const label = ext === "xmind" ? "XMind" : /^(md|markdown)$/.test(ext) ? "Markdown" : ext.toUpperCase();
    return (
        <span className="vq-preview-badge" data-type={ext}>
            {label}
        </span>
    );
}

export function AttachmentPreviewAction({ children }: { children: ReactNode }) {
    const target = useContext(ActionTarget);
    return target && createPortal(children, target);
}

export function AttachmentPreview({
    name,
    mediaSize,
    size,
    description,
    full,
    actions,
    closeLabel,
    onDismiss,
    children,
}: {
    name: string;
    mediaSize?: { width: number; height: number };
    size?: string;
    description: string;
    full: boolean;
    actions: ReactNode;
    closeLabel: string;
    onDismiss?: () => void;
    children: ReactNode;
}) {
    const ext = name.match(/\.([a-z0-9]{1,12})$/i)?.[1]?.toLowerCase() ?? "file";
    const mediaStyle = mediaSize && {
        "--media-width": mediaSize.width + "px",
        "--media-height": mediaSize.height + "px",
        "--media-ratio": mediaSize.width / mediaSize.height,
    };
    const [target, setTarget] = useState<HTMLDivElement | null>(null);
    const content = useRef<HTMLDivElement>(null);
    useModalEscape(content, onDismiss);
    return (
        <DialogSurface
            ref={content}
            size="extra-wide"
            className="vq-attachment-preview"
            onCloseAutoFocus={(event) => {
                // The deferred restore must not take focus from a newer action in the parent form.
                const active = document.activeElement;
                if (active && active !== document.body) event.preventDefault();
            }}
            data-full={full}
            data-layout={mediaSize ? "media" : previewLayout(ext)}
            style={mediaStyle as CSSProperties}
            aria-describedby={undefined}
            aria-description={description}
        >
            <div className="vq-card-heading">
                <FileBadge ext={ext} />
                <Dialog.Title>{name}</Dialog.Title>
                {actions}
                <DialogCloseButton label={closeLabel} />
            </div>
            <ActionTarget.Provider value={target}>
                <div className="vq-preview-body">{children}</div>
            </ActionTarget.Provider>
            <div className="vq-preview-tools" ref={setTarget}>
                {size && <span className="vq-preview-size">{size}</span>}
            </div>
        </DialogSurface>
    );
}
