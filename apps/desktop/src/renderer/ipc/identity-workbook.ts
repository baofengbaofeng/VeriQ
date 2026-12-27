import { invoke } from "@tauri-apps/api/core";
import type { SaveIdentityWorkbook } from "@veriq/web/desktop";

/**
 * Scope cancellation to this invocation. A stale panel must never cancel a later retry.
 * Native picker dismissal resolves silently. Other failures reach the shared table alert.
 */
export const saveIdentityWorkbook: SaveIdentityWorkbook = async (selection, signal) => {
    signal.throwIfAborted();
    const requestId = crypto.randomUUID();
    const cancel = () => {
        void invoke("cancel_identity_workbook", { requestId }).catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
        const { workspaceId, table, language, q, sort, total, pages } = selection;
        const input = { workspaceId, requestId, table, language, q, sort, total, pages };
        await invoke<void>("save_identity_workbook", { input });
    } finally {
        signal.removeEventListener("abort", cancel);
    }
};
