import { join } from "node:path";
import lockfile from "proper-lockfile";
import { VaultFiles } from "../credentials/files.ts";
import { requireStoppedHistory } from "../execution/stopped-history.ts";
import { LocalStore } from "../offline/store.ts";

/**
 * Upgrade preparation reuses the existing continuous-stop boundary from credential migration without canceling any
 * active task; the online Agent cooperation lock and the SQLite write transaction together prevent new execution
 * owners; unknown or quarantined histories, or histories without real drain proof, are still rejected, and an empty
 * status cannot substitute for a safe replacement.
 * The caller must already hold exclusive ownership of the desktop background and seal new commands for this instance.
 * Online history uses the existing bounded read-only verifier, sending no network requests, resuming no processes, and
 * sending no termination signals. Offline SQLite holdIdle rejects any persistent occupation, including QUARANTINED
 * and unknown preparation states. The returned release function retires only the transactions and locks actually
 * acquired this time, and deletes no logs, databases, or credentials. The Agent releases these cooperation resources
 * on exit, while the native installer still independently rejects product processes actually running at that time.
 */
export async function holdMaintenance(root: string): Promise<() => Promise<void>> {
    const owner = await VaultFiles.acquire(join(root, "agent-owner"));
    let release: (() => Promise<void>) | undefined;
    let store: LocalStore | undefined;
    let idle: (() => void) | undefined;
    try {
        release = await lockfile.lock(join(root, "agent-owner"), { realpath: false, retries: 0 });
        await requireStoppedHistory(join(root, "agent"));
        store = await LocalStore.open(join(root, "offline"));
        idle = store.holdIdle();
    } catch (error) {
        try {
            idle?.();
        } finally {
            try {
                store?.close();
            } finally {
                try {
                    await release?.();
                } finally {
                    await owner.close();
                }
            }
        }
        throw error;
    }
    let held = true;
    return async () => {
        if (!held) return;
        held = false;
        try {
            idle?.();
        } finally {
            try {
                store?.close();
            } finally {
                try {
                    await release?.();
                } finally {
                    await owner.close();
                }
            }
        }
    };
}
