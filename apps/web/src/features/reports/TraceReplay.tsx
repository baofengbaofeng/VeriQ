import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { traceViewerPreferences } from "@veriq/ui/trace-viewer";
import { Spinner } from "../../components/Spinner";
import { tx, useAppLocale } from "../../i18n/locale";
import type { ReportAdapter } from "./adapters";

/**
 * The isolated viewer receives only the bytes from the current authorized evidence request.
 */
export function TraceReplay({
    adapter,
    attemptId,
    artifactId,
    signal,
}: {
    adapter: Pick<ReportAdapter, "download">;
    attemptId: string;
    artifactId: string;
    signal: AbortSignal;
}) {
    const { language } = useAppLocale();
    const frame = useRef<HTMLIFrameElement>(null);
    const activeLanguage = useRef(language);
    const [failure, setFailure] = useState<string>();
    const [loading, setLoading] = useState(true);
    const sendPreferences = useCallback(() => {
        frame.current?.contentWindow?.postMessage(
            { method: "veriq-trace-preferences", preferences: traceViewerPreferences(activeLanguage.current) },
            location.origin,
        );
    }, []);

    useLayoutEffect(() => {
        activeLanguage.current = language;
        sendPreferences();
    }, [language, sendPreferences]);

    useLayoutEffect(() => {
        const controller = new AbortController();
        const active = AbortSignal.any([controller.signal, signal]);
        let pending: Blob | undefined;
        let ready = false;

        function deliver() {
            if (!ready || !pending || active.aborted) return;
            frame.current?.contentWindow?.postMessage({ method: "load", params: { trace: pending } }, location.origin);
            pending = undefined;
            setLoading(false);
        }

        function receive(event: MessageEvent) {
            if (
                event.origin !== location.origin ||
                event.source !== frame.current?.contentWindow ||
                event.data?.method !== "ready"
            )
                return;
            ready = true;
            sendPreferences();
            deliver();
        }

        const themeObserver = new MutationObserver(sendPreferences);
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
        const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
        systemTheme.addEventListener("change", sendPreferences);
        window.addEventListener("message", receive);
        const timeout = window.setTimeout(() => {
            if (!ready && !active.aborted) {
                controller.abort();
                pending = undefined;
                setFailure(tx("Trace Viewer could not start."));
            }
        }, 15_000);
        void adapter
            .download(attemptId, artifactId, active)
            .then((blob) => {
                if (active.aborted) return;
                if (!blob.size || blob.size > 32 * 1024 * 1024) throw new Error(tx("Invalid Trace file."));
                pending = blob;
                deliver();
            })
            .catch((error: unknown) => {
                if (!active.aborted)
                    setFailure(error instanceof Error ? error.message : tx("Trace Viewer could not start."));
            });

        return () => {
            controller.abort();
            pending = undefined;
            window.clearTimeout(timeout);
            window.removeEventListener("message", receive);
            systemTheme.removeEventListener("change", sendPreferences);
            themeObserver.disconnect();
        };
    }, [adapter, artifactId, attemptId, sendPreferences, signal]);

    if (failure) return <p role="alert">{failure}</p>;
    // The viewer's scoped worker replays sanitized snapshots. Popups and form submissions stay disabled.
    return (
        <>
            {loading && <Spinner className="report-trace-spinner" label={tx("Loading Trace…")} />}
            <iframe
                ref={frame}
                className="report-trace-frame"
                src="/trace-viewer/index.html"
                title="Playwright Trace"
                aria-hidden={loading || undefined}
                sandbox="allow-scripts allow-same-origin allow-downloads"
            />
        </>
    );
}
