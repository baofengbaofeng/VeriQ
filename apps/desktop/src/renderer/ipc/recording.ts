import { draftTransport } from "./draft-transport";
import { invoke } from "@tauri-apps/api/core";
import type { DesktopBridge } from "../../shared/bridge";
import type { RecordingEvent } from "../../shared/recording";

import { recordingSession } from "./recording-session";

// Track the native handle separately from renderer listeners. A component can unsubscribe while the
// host is still finishing an export for that recording.
let active: ReturnType<typeof recordingSession> | undefined;
const observers = new Set<(event: RecordingEvent) => void>();

/**
 * Send a recording operation through the native command boundary. Only the host can translate session
 * and resource IDs into browser handles or local output paths.
 */
function send<T>(request: object) {
    return invoke<T>("recording", { request });
}
/**
 * Bind the recorder window to the session ID granted by the host. Only that session can be
 * drained or closed by this editor. A late response from an old view must leave it intact.
 */
export const recordingBridge: Partial<DesktopBridge> = {
    /**
     * Start polling only after the host has accepted the requested workspace, resource version and
     * initial path and supplied a session ID.
     */
    recordingOpen: async (input) => {
        const result = await send<{ sessionId: string }>({
            op: "open",
            workspace: input.workspaceId,
            resource: input.resourceId,
            version: input.versionId,
            path: input.target || "/",
        });
        active = recordingSession(result.sessionId, send, (event) => {
            for (const listener of observers) listener(event);
        });
        return result;
    },
    recordingAnnotationAction: (id, target, action) => send({ op: "choose", id, target, action }),
    recordingCapture: (id, capture) => send({ op: "capture", id, capture }),
    recordingPreview: (id, capture, query) => send({ op: "preview", id, capture, query }),
    recordingMode: (id, mode) => send({ op: "mode", id, mode }),
    recordingNavigate: (id, path) => send({ op: "navigate", id, path }),
    /**
     * Freeze and drain only the active producer. A stale editor cannot use its old ID to consume
     * another session's remaining events.
     */
    recordingPrepare: async (id) => {
        if (active?.id !== id) throw new Error("VIEW_CLOSED");
        await active.prepare();
    },
    /**
     * Retain the session object across completion and retry. Its close promise distinguishes an already
     * confirmed publication from an outstanding or rejected attempt.
     */
    recordingClose: async (id) => {
        if (active?.id !== id) throw new Error("VIEW_CLOSED");
        await active.close();
    },
    /**
     * Ask for the next unresolved export owned by the current editor without exposing stored source
     * text to the renderer.
     */
    recordingPending: (owner) => send({ op: "pending", owner }),
    /**
     * Resume by owner and session ID even after a restart has discarded the original in-memory
     * recorder.
     */
    recordingResume: (owner, id) => send({ op: "resume", owner, id }),
    /**
     * Release the browser without claiming a successful export. Recheck the ID after the host reply so
     * a newly opened session survives an older leave request.
     */
    recordingLeave: async (id) => {
        if (active?.id !== id) throw new Error("VIEW_CLOSED");
        await send({ op: "leave", id });
        if (active?.id === id) active = undefined;
    },
    /**
     * Return a listener-specific unsubscribe function. Closing one view must leave other observers and
     * the shared polling loop intact.
     */
    recordingEvents: (listener) => {
        observers.add(listener);
        return () => observers.delete(listener);
    },
    // Chromium owns a separate native window and has no overlapping embedded bounds.
    recordingBounds: async () => undefined,
    // Draft revisions and temporary table revisions are independent even when both views
    // refer to one draft. Keep the store selector outside the caller's command.
    recordingDraft: draftTransport((command) => invoke("recording_data", { table: false, command })),
    localTable: (command) => {
        // Decode only row snapshots. Invalid JSON must fail before allocating a native reader.
        if ("rows" in command && command.rows instanceof Uint8Array) {
            return invoke("recording_data", {
                table: true,
                command: { ...command, rows: JSON.parse(new TextDecoder().decode(command.rows)) },
            });
        }
        return invoke("recording_data", { table: true, command });
    },
};
