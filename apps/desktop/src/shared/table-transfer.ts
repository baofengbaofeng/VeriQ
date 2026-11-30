/**
 * 表快照按固定上限切帧，宿主每次只接收一块，避免 Electron 在分发 IPC 前一次反序列化整个工作副本。
 */
export const tableFrameBytes = 1024 * 1024;
export const tableCapacityBytes = 64 * 1024 * 1024;
export const tableUploadChannel = "veriq:local-table-upload";
