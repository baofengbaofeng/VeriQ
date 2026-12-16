import { object } from "../../shared/ipc-payload.js";

/**
 * Local authorization switching revokes window-private tables both at start and end, so no context created before or
 * after asynchronous authorization can be reused when returning to an old workspace.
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
