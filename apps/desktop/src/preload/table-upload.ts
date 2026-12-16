import { ipcRenderer } from "electron";
import type { TableCommand } from "../shared/local-query";
import { tableFrameBytes, tableUploadChannel } from "../shared/table-transfer";

/**
 * The port serves a single create or replace and sends chunks according to main-process confirmation. The current
 * slice is copied so serializing a subview does not drag along the entire underlying buffer.
 */
export function sendLocalTable(input: TableCommand): Promise<unknown> {
    if (
        (input?.action !== "create" && input?.action !== "replace") ||
        !(input.rows instanceof Uint8Array) ||
        input.rows.byteLength <= tableFrameBytes
    )
        return ipcRenderer.invoke("veriq:desktop", "localTable", input);
    const { rows, ...command } = input;
    const { port1, port2 } = new MessageChannel();
    let offset = 0;
    return new Promise((resolve, reject) => {
        port1.onmessage = ({ data }) => {
            if (data === "next" && offset < rows.byteLength) {
                const chunk = rows.slice(offset, offset + tableFrameBytes);
                offset += chunk.byteLength;
                port1.postMessage(chunk);
                return;
            }
            port1.close();
            if (data && typeof data === "object" && "result" in data) resolve(data.result);
            else reject(new Error(data?.error ?? "TABLE_QUERY_WORKER_FAILED"));
        };
        port1.addEventListener("close", () => reject(new Error("TABLE_QUERY_WORKER_FAILED")), { once: true });
        try {
            ipcRenderer.postMessage(tableUploadChannel, { ...command, rows: rows.byteLength }, [port2]);
        } catch (error) {
            port1.close();
            port2.close();
            reject(error);
        }
    });
}
