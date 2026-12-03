/**
 * Table snapshots are split into frames with a fixed limit, and the host receives only one chunk at a time, preventing
 * Electron from deserializing the entire working copy at once before dispatching IPC.
 */
export const tableFrameBytes = 1024 * 1024;
export const tableCapacityBytes = 64 * 1024 * 1024;
export const tableUploadChannel = "veriq:local-table-upload";
