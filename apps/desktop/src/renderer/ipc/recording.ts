import { draftTransport } from "./draft-transport";
import { invoke } from "@tauri-apps/api/core";
import type { DesktopBridge } from "../../shared/bridge";
import type { RecordingEvent } from "../../shared/recording";

let active: string | undefined;
const observers = new Set<(event: RecordingEvent) => void>();

function send<T>(request: object) {
    return invoke<T>("recording", { request });
}
async function poll(id: string) {
    if (active !== id) return;
    try {
        const reply = await send<{ events: RecordingEvent[] }>({ op: "poll", id });
        if (active !== id) return;
        for (const payload of reply.events) for (const listener of observers) listener({ ...payload, sessionId: id });
        setTimeout(() => void poll(id), 500);
    } catch {
        if (active !== id) return;
        active = undefined;
        for (const listener of observers)
            listener({ sessionId: id, id: crypto.randomUUID(), navigation: 0, type: "notice", code: "VIEW_CLOSED" });
    }
}

export const recordingBridge: Partial<DesktopBridge> = {
    recordingOpen: async (input) => {
        const result = await send<{ sessionId: string }>({
            op: "open",
            workspace: input.workspaceId,
            resource: input.resourceId,
            version: input.versionId,
            path: input.target || "/",
        });
        active = result.sessionId;
        setTimeout(() => void poll(result.sessionId), 0);
        return result;
    },
    recordingAnnotationAction: (id, target, action) => send({ op: "choose", id, target, action }),
    recordingCapture: (id, capture) => send({ op: "capture", id, capture }),
    recordingPreview: (id, capture, query) => send({ op: "preview", id, capture, query }),
    recordingMode: (id, mode) => send({ op: "mode", id, mode }),
    recordingNavigate: (id, path) => send({ op: "navigate", id, path }),
    recordingClose: async (id) => {
        if (active === id) active = undefined;
        await send({ op: "close", id });
    },
    recordingEvents: (listener) => {
        observers.add(listener);
        return () => observers.delete(listener);
    },
    // Chromium owns a separate native window and has no overlapping embedded bounds.
    recordingBounds: async () => undefined,
    recordingDraft: draftTransport((command) => invoke("recording_data", { table: false, command })),
    localTable: (command) => {
        if ("rows" in command && command.rows instanceof Uint8Array) {
            return invoke("recording_data", {
                table: true,
                command: { ...command, rows: JSON.parse(new TextDecoder().decode(command.rows)) },
            });
        }
        return invoke("recording_data", { table: true, command });
    },
};
