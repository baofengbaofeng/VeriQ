import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge } from "../shared/bridge";

/**
 * preload 仅把逐项列举的业务方法放入隔离世界，Electron 原始 IPC 与 Node 模块不暴露给页面；宿主仍会对每个请求重新验证来
 * 源和正文，不能把类型声明当成授权证明。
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
    localTable: (input) => ipcRenderer.invoke("veriq:desktop", "localTable", input),
    workspaces: (query) => ipcRenderer.invoke("veriq:desktop", "workspaces", query),
    select: (workspaceId) => ipcRenderer.invoke("veriq:desktop", "select", { workspaceId }),
    cloud: (operation) => ipcRenderer.invoke("veriq:desktop", "cloud", operation),
    saveDownload: (operation) => ipcRenderer.invoke("veriq:desktop", "saveDownload", operation),
    local: (operation) => ipcRenderer.invoke("veriq:desktop", "local", operation),
    streamOpen: (operation) => ipcRenderer.invoke("veriq:desktop", "streamOpen", operation),
    streamPull: (id) => ipcRenderer.invoke("veriq:desktop", "streamPull", { id }),
    streamClose: (id) => ipcRenderer.invoke("veriq:desktop", "streamClose", { id }),
    artifact: (input) => ipcRenderer.invoke("veriq:desktop", "artifact", input),
    lifecycle: (action) => ipcRenderer.invoke("veriq:desktop", "lifecycle", { action }),
    installUpdate: () => ipcRenderer.invoke("veriq:desktop", "installUpdate"),
    directory: () => ipcRenderer.invoke("veriq:desktop", "directory"),
};
contextBridge.exposeInMainWorld("veriq", Object.freeze(bridge));
