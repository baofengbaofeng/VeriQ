import { ipcRenderer } from "electron";
import type { TableCommand } from "../shared/local-query";
import { tableFrameBytes, tableUploadChannel } from "../shared/table-transfer";

/**
 * 端口只服务一次创建或替换，按主进程确认逐块发送。复制当前切片以免序列化子视图时连带整个底层缓冲区。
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
