import { draftTransport } from "./draft-transport";
import { invoke } from "@tauri-apps/api/core";
import type { DesktopBridge } from "../../shared/bridge";
import type { RecordingEvent } from "../../shared/recording";

import { recordingSession } from "./recording-session";

let active: ReturnType<typeof recordingSession> | undefined;
const observers = new Set<(event: RecordingEvent) => void>();

function send<T>(request: object) {
    return invoke<T>("recording", { request });
}
/**
 * Bind the recorder window to the session ID granted by the host. Only that session can be
 * drained or closed by this editor. A late response from an old view must leave it intact.
 */
export const recordingBridge: Partial<DesktopBridge> = {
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
    recordingPrepare: async (id) => {
        if (active?.id !== id) throw new Error("VIEW_CLOSED");
        await active.prepare();
    },
    recordingClose: async (id) => {
        if (active?.id !== id) throw new Error("VIEW_CLOSED");
        await active.close();
    },
    recordingPending: (owner) => send({ op: "pending", owner }),
    recordingResume: (owner, id) => send({ op: "resume", owner, id }),
    recordingLeave: async (id) => {
        if (active?.id !== id) throw new Error("VIEW_CLOSED");
        await send({ op: "leave", id });
        if (active?.id === id) active = undefined;
    },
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
