/**
 * The bounded observation of the file backend and the actual I/O lifecycle must be separated, and the deadline only
 * decides when the caller gets a failure or uncertain result; isolation in the same directory is retained while the
 * real operation and its cleanup have not finished, preventing the next call from blindly replaying while the previous
 * unknown mutation may still complete.
 */
import type { VaultBackendFailure, VaultMutationResult } from "./backend.ts";

/**
 * The observation layer carries only the bounded results already defined by the credential backend and an independent
 * key buffer, and adds no general task or path execution capability; a successful result holding a key that arrives
 * after the observation is canceled must be zeroed, and an error result cannot carry raw file content, exception
 * objects, or arbitrary business payload.
 */
export type RestrictedFileResult =
    | { status: "ready" }
    | { status: "ok"; key: Buffer }
    | VaultBackendFailure
    | VaultMutationResult;
const pending = new Map<string, object>();
function erase(value: RestrictedFileResult) {
    if ("key" in value) value.key.fill(0);
}

/**
 * The caller holds the directory cooperation lock for the entire actual file operation and cleanup, and the
 * observation layer additionally isolates other backend instances in the same process; it returns after at most five
 * seconds or when the caller cancels, does not cancel the kernel request, a subsequent mutation marker must check
 * cancellation again, and isolation is released only on a real settle.
 */
export async function observeRestrictedOperation(
    directory: string,
    input: AbortSignal,
    run: (signal: AbortSignal, markMutation: () => void) => Promise<RestrictedFileResult>,
): Promise<RestrictedFileResult> {
    if (!(input instanceof AbortSignal) || input.aborted || pending.has(directory)) return { status: "failed" };
    const owner = {},
        signal = AbortSignal.any([input, AbortSignal.timeout(5000)]);
    pending.set(directory, owner);
    let mutationStarted = false;
    const failed = (): RestrictedFileResult => ({
        status: mutationStarted ? "mutation-unconfirmed" : "failed",
    });
    const actual = (async (): Promise<RestrictedFileResult> => {
        try {
            return await run(signal, () => {
                if (signal.aborted) throw new Error("RESTRICTED_FILE_OBSERVATION_ABORTED");
                mutationStarted = true;
            });
        } catch {
            return failed();
        } finally {
            if (pending.get(directory) === owner) pending.delete(directory);
        }
    })();
    return new Promise((resolve) => {
        let delivered = false;
        const aborted = () => {
            if (delivered) return;
            delivered = true;
            resolve(failed());
        };
        signal.addEventListener("abort", aborted, { once: true });
        void actual.then((value) => {
            signal.removeEventListener("abort", aborted);
            if (delivered) {
                erase(value);
                return;
            }
            delivered = true;
            resolve(value);
        });
        if (signal.aborted) aborted();
    });
}
