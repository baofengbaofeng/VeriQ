import type { TableCommand } from "../../shared/local-query";

/**
 * 在途创建成功后保留主进程返回的标识供共享控件补偿关闭；其他只读回执仍遵守原始调用的取消状态。
 */
export async function submitLocalTable<T>(
    send: (command: TableCommand) => Promise<unknown>,
    command: TableCommand,
    signal?: AbortSignal,
): Promise<T> {
    signal?.throwIfAborted();
    const value = await send(command);
    if (command.action !== "create") signal?.throwIfAborted();
    return value as T;
}
