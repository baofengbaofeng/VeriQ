import { Spinner } from "../Spinner";
import { AttachmentPreviewAction } from "@veriq/ui";
import { Presentation } from "lucide-react";
import { IconButton } from "../Button";
import { PreviewZoom } from "./PreviewZoom";
import { tx } from "../../i18n/locale";
import { useEffect, useRef, useState } from "react";
import { extension } from "./formats";
import { marked } from "marked";
import DOMPurify from "dompurify";

const policy = "default-src 'none';base-uri 'none';form-action 'none';connect-src 'none';style-src 'unsafe-inline';";
// A failed viewer bundle still fires the frame's load event. Report it over the opening port
// before any partially loaded viewer can process the file. A stalled load still uses the timeout.
const viewerGuard = `
    document.addEventListener("error", (event) => {
        if (!(event.target instanceof HTMLScriptElement)) return;
        window.addEventListener("message", function reportFailure(open) {
            if (open.source !== parent || open.data?.kind !== "veriq-open-document" || !open.ports[0]) return;
            window.removeEventListener("message", reportFailure, true);
            open.stopImmediatePropagation();
            open.ports[0].postMessage("error");
        }, true);
    }, { capture: true, once: true });
`;

export function DocumentFrame({
    file,
    zh,
    dark,
    fail,
    close,
    timeoutMs = 20000,
}: {
    file: File;
    zh: boolean;
    dark: boolean;
    fail: () => void;
    close: () => void;
    timeoutMs?: number;
}) {
    const frame = useRef<HTMLIFrameElement>(null);
    const presentButton = useRef<HTMLButtonElement>(null);
    const channel = useRef<MessagePort>();
    const [ready, setReady] = useState(false);
    const [view, setView] = useState<{ status: string; scale?: number; slides: boolean }>();
    const present = zh ? "播放幻灯片" : "Present slides";
    useEffect(() => {
        if (ready) return;
        const timeout = setTimeout(fail, timeoutMs);
        return () => clearTimeout(timeout);
    }, [ready, fail, timeoutMs]);
    useEffect(
        () => () => {
            channel.current?.close();
            channel.current = undefined;
        },
        [],
    );
    // Firefox gives sandboxed srcdoc an opaque origin, so 'self' cannot load the host's viewer scripts.
    // Authorize just these script elements and keep the nonce stable across ready-state renders.
    const [nonce] = useState(() => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))));
    const script = (name: "pdf" | "office") =>
        `<script nonce="${nonce}" src="/assets/veriq-${name}-frame.js"></script>`;
    const scripts = (extension(file.name) === "pdf" ? script("pdf") : "") + script("office");
    // Only the fixed viewer bundles are loaded. The document cannot request links, images, fonts or APIs.
    const csp = policy + `script-src 'nonce-${nonce}';worker-src blob:;img-src data: blob:;font-src data: blob:;`;
    const html =
        '<!doctype html><meta http-equiv="Content-Security-Policy" content="' +
        csp +
        '"><style>html,body,#viewer{height:100%;margin:0}' +
        '#viewer :is(.de-zoom,.de-present-btn){display:none}</style><div id="viewer"></div>' +
        `<script nonce="${nonce}">${viewerGuard}</script>` +
        scripts;
    return (
        <>
            {!ready && <Spinner className="vq-preview-center" label={tx("Loading…")} />}
            {ready && view && (
                <AttachmentPreviewAction>
                    {view.status && <span className="vq-preview-status">{view.status}</span>}
                    {view.scale && (
                        <PreviewZoom
                            zh={zh}
                            scale={view.scale}
                            min={0.25}
                            max={3}
                            zoomIn={() => channel.current?.postMessage("zoomIn")}
                            zoomOut={() => channel.current?.postMessage("zoomOut")}
                            reset={() => channel.current?.postMessage("fit")}
                        />
                    )}
                    {view.slides && (
                        <IconButton
                            ref={presentButton}
                            aria-label={present}
                            tooltip={present}
                            onClick={() => {
                                frame.current?.focus();
                                channel.current?.postMessage("present");
                            }}
                        >
                            <Presentation size={16} />
                        </IconButton>
                    )}
                </AttachmentPreviewAction>
            )}
            <iframe
                ref={frame}
                title={file.name}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                srcDoc={html}
                style={ready ? undefined : { position: "absolute", inset: 0, opacity: 0, pointerEvents: "none" }}
                tabIndex={ready ? 0 : -1}
                onErrorCapture={fail}
                onLoad={() => {
                    if (channel.current || !frame.current?.contentWindow) return;
                    const { port1, port2 } = new MessageChannel();
                    channel.current = port1;
                    port1.onmessage = (e) => {
                        if (e.data === "ready") setReady(true);
                        if (e.data === "error") fail();
                        if (e.data === "close") close();
                        if (e.data === "presentation-ended" && document.activeElement === frame.current)
                            presentButton.current?.focus();
                        if (e.data?.kind === "view" && typeof e.data.status === "string") {
                            const { status, scale, slides } = e.data;
                            setView({
                                status,
                                scale: Number.isFinite(scale) && scale > 0 ? scale : undefined,
                                slides: slides === true,
                            });
                        }
                    };
                    try {
                        frame.current.contentWindow.postMessage({ kind: "veriq-open-document", file, zh, dark }, "*", [
                            port2,
                        ]);
                    } catch {
                        fail();
                    }
                }}
            />
        </>
    );
}

export function markupDocument(text: string, language: string, dark: boolean) {
    // Parse in inert template contents. Discard every URL, form, style and active element.
    const template = document.createElement("template");
    template.innerHTML =
        language.startsWith("md") || language === "markdown" ? marked.parse(text, { async: false }) : text;
    const html = DOMPurify.sanitize(template.content, {
        ALLOWED_TAGS: (
            "p h1 h2 h3 h4 h5 h6 div span em b strong i s u del hr br blockquote pre code " +
            "ul ol li table thead tbody tr td th tfoot sub sup details summary"
        ).split(" "),
        ALLOWED_ATTR: ["colspan", "rowspan"],
        ALLOW_DATA_ATTR: false,
    });
    return (
        '<!doctype html><meta http-equiv="Content-Security-Policy" content="' +
        policy +
        '"><style>body{color-scheme:' +
        (dark ? "dark" : "light") +
        ";color:CanvasText;background:Canvas;font:12px/1.7 system-ui;overflow-wrap:anywhere}" +
        "pre{white-space:pre-wrap}td,th,pre,blockquote{padding:8px;border:1px solid #8886}" +
        "table{border-collapse:collapse}</style>" +
        html
    );
}
