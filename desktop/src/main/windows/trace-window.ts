import { diagnosticCode, getLogger } from "@veriq/runtime/diagnostics";
import { traceViewerPreferencesScript, type TraceViewerPreferences } from "@veriq/ui/trace-viewer";
import { BrowserWindow, session } from "electron";
import { randomUUID } from "node:crypto";
import type { DesktopAgentClient } from "../../agent/client";
import { object } from "../../shared/ipc-payload.js";
import { ownedTraceOrigin, allowedTraceRequest } from "./viewer-policy";

declare const __VERIQ_TYPOGRAPHY_CSS__: string;

/**
 * Native Trace uses a temporary Session isolated from both the main UI and ordinary login, and the window has no
 * preload or VeriQ bridge; navigation outside the fixed Agent listener source, popups, network, and permission requests
 * are all rejected, preventing the evidence page from obtaining platform credentials.
 */
export async function openNativeTrace(
    client: DesktopAgentClient,
    input: unknown,
    preferences: TraceViewerPreferences,
): Promise<void> {
    const value = object(input, ["viewerId", "url", "pid"]);
    if (typeof value.url !== "string" || typeof value.viewerId !== "string" || !/^[0-9a-f-]{36}$/.test(value.viewerId))
        throw new Error("TRACE_VIEWER_INVALID");
    const origin = ownedTraceOrigin(value.url),
        viewerId = value.viewerId;
    const isolated = session.fromPartition(`veriq-trace-${randomUUID()}`);
    isolated.setPermissionRequestHandler((_content, _permission, answer) => answer(false));
    isolated.setPermissionCheckHandler(() => false);
    isolated.webRequest.onBeforeRequest((request, answer) => {
        answer({ cancel: !allowedTraceRequest(request.url, request.resourceType, origin) });
    });
    await client.call({ operation: "viewerKeepAlive", viewerId });
    const viewer = new BrowserWindow({
        title: "Playwright Trace",
        width: 1280,
        height: 800,
        webPreferences: {
            session: isolated,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: false,
        },
    });
    viewer.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    viewer.webContents.on("will-navigate", (event, url) => {
        if (new URL(url).origin !== origin) event.preventDefault();
    });
    const pulse = setInterval(() => {
        void client.call({ operation: "viewerKeepAlive", viewerId }).catch(() => viewer.destroy());
    }, 5000);
    viewer.once("closed", () => {
        clearInterval(pulse);
        void client
            .call({ operation: "viewerClose", viewerId })
            .finally(() => isolated.clearStorageData())
            .catch((error) =>
                getLogger("desktop.trace").error("desktop.trace_viewer_cleanup_failed", {
                    code: diagnosticCode(error, "TRACE_VIEWER_CLEANUP_FAILED"),
                }),
            );
    });
    try {
        await viewer.loadURL(value.url);
        await viewer.webContents.executeJavaScriptInIsolatedWorld(100, [
            { code: traceViewerPreferencesScript(preferences, __VERIQ_TYPOGRAPHY_CSS__) },
        ]);
    } catch (error) {
        if (!viewer.isDestroyed()) viewer.destroy();
        throw error;
    }
}
