import { object } from "../../shared/ipc-payload.js";

/**
 * 本地授权切换在发起和结束时均撤销窗口私有表，异步授权前后不能创建可在返回旧工作区时复用的上下文。
 */
export async function scopedLocalCommand(
    input: unknown,
    forward: (command: unknown) => Promise<unknown>,
    invalidate: () => void,
) {
    const command = object(input);
    if (command.operation !== "select") return forward(command);
    invalidate();
    try {
        return await forward(command);
    } finally {
        invalidate();
    }
}
