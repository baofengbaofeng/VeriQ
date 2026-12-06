import { sendLocalTable } from "./table-upload";
import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge } from "../shared/bridge";

/**
 * preload exposes only the individually enumerated business methods into the isolated world; Electron's raw IPC and
 * Node modules are not exposed to the page. The host still re-validates the source and payload of every request, and
 * a type declaration cannot be treated as proof of authorization.
 */
const bridge: DesktopBridge = {
    recordingOpen: (input) => ipcRenderer.invoke("veriq:desktop", "recordingOpen", input),
    recordingPreview: (sessionId, captureId, query) =>
        ipcRenderer.invoke("veriq:desktop", "recordingPreview", { sessionId, captureId, query }),
    recordingCapture: (sessionId, captureId) =>
        ipcRenderer.invoke("veriq:desktop", "recordingCapture", { sessionId, captureId }),
    recordingMode: (sessionId, mode) => ipcRenderer.invoke("veriq:desktop", "recordingMode", { sessionId, mode }),
    recordingAnnotationAction: (sessionId, targetId, action) =>
        ipcRenderer.invoke("veriq:desktop", "recordingAnnotationAction", { sessionId, targetId, action }),
    recordingBounds: (sessionId, bounds) =>
        ipcRenderer.invoke("veriq:desktop", "recordingBounds", { sessionId, bounds }),
    recordingNavigate: (sessionId, target) =>
        ipcRenderer.invoke("veriq:desktop", "recordingNavigate", { sessionId, target }),
    recordingClose: (sessionId) => ipcRenderer.invoke("veriq:desktop", "recordingClose", { sessionId }),
    recordingEvents: (listener) => {
        const forward = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value);
        ipcRenderer.on("veriq:recording-notice", forward);
        return () => {
            ipcRenderer.off("veriq:recording-notice", forward);
        };
    },
    state: () => ipcRenderer.invoke("veriq:desktop", "state"),
    configure: (origin, proxy) => ipcRenderer.invoke("veriq:desktop", "configure", { origin, proxy }),
    login: () => ipcRenderer.invoke("veriq:desktop", "login"),
    loginCancel: () => ipcRenderer.invoke("veriq:desktop", "loginCancel"),
    logout: () => ipcRenderer.invoke("veriq:desktop", "logout"),
    recordingDraft: (input) => ipcRenderer.invoke("veriq:desktop", "recordingDraft", input),
    localTable: sendLocalTable,
    workspaces: (query) => ipcRenderer.invoke("veriq:desktop", "workspaces", query),
    select: (workspaceId) => ipcRenderer.invoke("veriq:desktop", "select", { workspaceId }),
    cloud: (operation) => ipcRenderer.invoke("veriq:desktop", "cloud", operation),
    saveDownload: (operation) => ipcRenderer.invoke("veriq:desktop", "saveDownload", operation),
    local: (operation) => ipcRenderer.invoke("veriq:desktop", "local", operation),
    streamOpen: (request, handle) =>
        ipcRenderer.invoke("veriq:desktop", "streamOpen", handle === undefined ? request : { request, handle }),
    streamPull: (id) => ipcRenderer.invoke("veriq:desktop", "streamPull", { id }),
    streamClose: (id) => ipcRenderer.invoke("veriq:desktop", "streamClose", { id }),
    artifact: (input) => ipcRenderer.invoke("veriq:desktop", "artifact", input),
    lifecycle: (action) => ipcRenderer.invoke("veriq:desktop", "lifecycle", { action }),
    installUpdate: () => ipcRenderer.invoke("veriq:desktop", "installUpdate"),
    directory: () => ipcRenderer.invoke("veriq:desktop", "directory"),
};
contextBridge.exposeInMainWorld("veriq", Object.freeze(bridge));
