import { DialogCloseButton, DialogHeading, DialogSurface } from "@veriq/ui";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "../../components/Button";
import { SourceEditor } from "../../components/SourceEditor";
import { Spinner } from "../../components/Spinner";
import { tx } from "../../i18n/locale";
import type { ReportAdapter, ReportArtifact } from "./adapters";
import { formatEvidenceJson, formatEvidenceXml } from "./evidence-formatting";
import { reportI18n } from "./i18n";
import { TraceReplay } from "./TraceReplay";

const textKinds = new Set(["LOG", "JUNIT", "XML", "HTML", "JSON", "SOURCE", "MANIFEST", "DOWNLOAD"]);
const maxTextPreview = 256 * 1024;
const maxHtmlPreview = 4 * 1024 * 1024;

export function canPreviewReportEvidence(kind: string, native: boolean) {
    return kind === "TRACE" || kind === "SCREENSHOT" || (!native && textKinds.has(kind));
}

type FileFormat = "html" | "json" | "xml" | "source" | "log" | "unsupported";

function fileFormat(kind: string, text: string, truncated: boolean): FileFormat {
    if (kind === "HTML") return "html";
    if (kind === "JSON" || kind === "MANIFEST") return "json";
    if (kind === "XML" || kind === "JUNIT") return "xml";
    if (kind === "LOG") return "log";
    const start = text.trimStart();
    if (/^(?:<!doctype\s+html\b|<(?:html|head|body|main|div|section|p|h[1-6]|table)(?=[\s>]))/iu.test(start)) {
        return kind === "SOURCE" ? "source" : "html";
    }
    if (/^<(?:\?xml\s|[a-z_][\w.:-]*(?=[\s/>]))/iu.test(start)) return "xml";
    if (start.startsWith("{") || start.startsWith("[")) {
        if (truncated) return "json";
        try {
            JSON.parse(text);
            return "json";
        } catch {
            // Plain text can start with the same punctuation.
        }
    }
    return kind === "SOURCE" ? "source" : "unsupported";
}

function previewText(format: FileFormat, text: string, truncated: boolean) {
    if (format === "html") return isolatedHtml(text);
    if (!truncated && format === "json") return formatEvidenceJson(text);
    if (!truncated && format === "xml") return formatEvidenceXml(text);
    return text;
}

function isolatedHtml(text: string) {
    const fragment = document.createElement("template");
    fragment.innerHTML = text;
    for (const element of fragment.content.querySelectorAll(
        "script, meta[http-equiv], base, link, iframe, frame, object, embed, portal",
    )) {
        element.remove();
    }
    for (const element of fragment.content.querySelectorAll("[href], [xlink\\:href], [ping], [formaction]")) {
        for (const name of ["href", "xlink:href"]) {
            const target = element.getAttribute(name);
            if (target && !target.startsWith("#")) element.removeAttribute(name);
        }
        element.removeAttribute("ping");
        element.removeAttribute("formaction");
    }
    // The opaque-origin frame displays the document without running code or loading external resources.
    const policy =
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src " +
        "data:; media-src data:; base-uri 'none'; form-action 'none'";
    return (
        `<!doctype html><meta charset="utf-8">` +
        `<meta http-equiv="Content-Security-Policy" content="${policy}">${fragment.innerHTML}`
    );
}

type Content =
    | { format: "image"; url: string }
    | { format: Exclude<FileFormat, "unsupported">; text: string; truncated: boolean }
    | { format: "unsupported" };

export function ReportEvidencePreview({
    adapter,
    attemptId,
    artifact,
    kindLabel,

    trigger,
    signal,
}: {
    adapter: Pick<ReportAdapter, "download">;

    attemptId: string;
    artifact: Pick<ReportArtifact, "kind" | "id">;
    kindLabel: string;
    trigger: HTMLButtonElement;
    signal: AbortSignal;
}) {
    const { t } = useTranslation("reports", { i18n: reportI18n });
    const [content, setContent] = useState<Content>();
    const [failure, setFailure] = useState<string>();
    const [imageSize, setImageSize] = useState<{ width: number; height: number }>();
    const [zoom, setZoom] = useState(1);
    const zoomIn = useRef<HTMLButtonElement>(null);
    const zoomOut = useRef<HTMLButtonElement>(null);
    function changeZoom(delta: number) {
        const next = Math.max(1, Math.min(4, zoom + delta));
        // Move focus before the active control becomes disabled at the limit.
        if (next === 1) zoomIn.current?.focus({ preventScroll: true });
        if (next === 4) zoomOut.current?.focus({ preventScroll: true });
        setZoom(next);
    }
    useEffect(() => {
        if (artifact.kind === "TRACE") return;
        const controller = new AbortController();
        const active = AbortSignal.any([signal, controller.signal]);
        let url: string | undefined;
        void adapter
            .download(attemptId, artifact.id, active)
            .then(async (blob) => {
                active.throwIfAborted();
                if (artifact.kind === "SCREENSHOT") {
                    url = URL.createObjectURL(blob.slice(0, blob.size, "image/png"));
                    setContent({ format: "image", url });
                    return;
                }
                const sizeLimit = artifact.kind === "HTML" ? maxHtmlPreview : maxTextPreview;
                const head = await blob.slice(0, sizeLimit).arrayBuffer();
                active.throwIfAborted();
                let text: string;
                try {
                    const strict = artifact.kind === "DOWNLOAD" || artifact.kind === "SOURCE";
                    text = new TextDecoder("utf-8", { fatal: strict }).decode(head, {
                        stream: blob.size > sizeLimit,
                    });
                    if (strict && text.includes("\0")) {
                        setContent({ format: "unsupported" });
                        return;
                    }
                } catch {
                    setContent({ format: "unsupported" });
                    return;
                }
                const format = fileFormat(artifact.kind, text, blob.size > sizeLimit);
                const limit = format === "html" ? maxHtmlPreview : sizeLimit;
                if (limit > sizeLimit && blob.size > sizeLimit) text = await blob.slice(0, limit).text();
                active.throwIfAborted();
                const truncated = blob.size > limit;
                setContent(
                    format === "unsupported"
                        ? { format }
                        : { format, text: previewText(format, text, truncated), truncated },
                );
            })
            .catch((error: unknown) => {
                if (!active.aborted) setFailure(error instanceof Error ? error.message : "");
            });
        return () => {
            controller.abort();
            if (url) URL.revokeObjectURL(url);
        };
    }, [adapter, artifact.id, artifact.kind, attemptId, signal]);

    const trace = artifact.kind === "TRACE";
    const title = trace ? "Playwright Trace" : t("previewEvidence", { kind: kindLabel });
    const image = content?.format === "image" && failure === undefined;
    const wideDocument = textKinds.has(artifact.kind);
    const surface = [
        "report-evidence-preview",
        trace && "report-evidence-trace-preview",
        wideDocument && "report-evidence-document-preview",
        zoom > 1 && "report-evidence-zoomed",
    ]
        .filter(Boolean)
        .join(" ");
    const fitWidth = imageSize
        ? `min(${imageSize.width}px, var(--report-preview-content-width), ` +
          `var(--report-preview-content-height) * ${imageSize.width / imageSize.height})`
        : undefined;
    const imageStyle: CSSProperties | undefined = fitWidth ? { inlineSize: `calc(${zoom} * ${fitWidth})` } : undefined;
    const imageDialogStyle = imageSize
        ? ({ "--report-image-height": `${imageSize.height}px`, "--report-zoom": zoom } as CSSProperties)
        : undefined;

    function renderContent() {
        if (trace)
            return <TraceReplay adapter={adapter} attemptId={attemptId} artifactId={artifact.id} signal={signal} />;
        if (failure !== undefined) return <p role="alert">{failure || t("evidenceFailed")}</p>;
        if (!content) return <Spinner label={tx("Operation in progress")} />;
        switch (content.format) {
            case "image":
                return (
                    <img
                        className="report-preview-image"
                        src={content.url}
                        alt={t("previewAlt")}
                        style={imageStyle}
                        onError={() => setFailure("")}
                        onLoad={(event) => {
                            const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
                            if (width && height) setImageSize({ width, height });
                        }}
                    />
                );
            case "html":
                return (
                    <iframe
                        className="report-preview-html"
                        title={title}
                        srcDoc={content.text}
                        sandbox=""
                        referrerPolicy="no-referrer"
                    />
                );
            case "json":
            case "xml":
            case "source":
                return (
                    <SourceEditor
                        label={title}
                        value={content.text}
                        language={content.format === "source" ? "plaintext" : content.format}
                        readOnly
                        automaticTabNavigation
                    />
                );
            case "log":
                return <pre className="report-preview-text">{content.text}</pre>;
            case "unsupported":
                return <p className="report-preview-unsupported">{t("previewUnsupported")}</p>;
        }
    }

    return (
        <DialogSurface
            className={surface}
            style={imageDialogStyle}
            onCloseAutoFocus={(event) => {
                event.preventDefault();
                if (trigger.isConnected) trigger.focus({ preventScroll: true });
            }}
        >
            <DialogHeading title={title} description={tx("Inspect the evidence captured during this execution.")}>
                {image && (
                    <div className="report-preview-zoom">
                        <IconButton
                            ref={zoomOut}
                            aria-label={t("previewZoomOut")}
                            tooltip={t("previewZoomOut")}
                            disabled={zoom <= 1}
                            onClick={() => changeZoom(-0.25)}
                        >
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                <path d="M4 8h8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                            </svg>
                        </IconButton>
                        <IconButton
                            ref={zoomIn}
                            aria-label={t("previewZoomIn")}
                            tooltip={t("previewZoomIn")}
                            disabled={!imageSize || zoom >= 4}
                            onClick={() => changeZoom(0.25)}
                        >
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                <path d="M4 8h8M8 4v8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                            </svg>
                        </IconButton>
                    </div>
                )}
                <DialogCloseButton label={tx("Close")} />
            </DialogHeading>
            <div className="report-preview-body">{renderContent()}</div>
            {content && "truncated" in content && content.truncated && <p>{t("previewTruncated")}</p>}
        </DialogSurface>
    );
}
