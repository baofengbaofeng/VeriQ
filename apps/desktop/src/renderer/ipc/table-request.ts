import type { TableCommand } from "../../shared/local-query";

/**
 * After an in-flight creation succeeds, the identifier returned by the main process is retained for the shared control
 * to compensate with a close; other read-only receipts still follow the original call's cancellation state.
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
