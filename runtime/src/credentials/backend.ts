/**
 * The system key backend contract allows access only to random keys of a specified version in this product's profile,
 * explicitly distinguishing missing, locked, unavailable, and uncertain-commit states; this file offers no plaintext
 * fallback, system call entry, or fabricated production vault implementation.
 */

/**
 * Key location uses a stable profile identifier and an immutable key version, both canonical UUIDs; a later system
 * adapter must validate this bounded scope and cannot expand caller input into arbitrary system attributes or
 * enumeration of another user's vault.
 */
export type VaultKeyScope = { profileId: string; keyVersion: string };

/**
 * A backend failure returns only a bounded status that contains no secret or raw system error; missing must come
 * from an actual lookup result, and locked and service-unavailable cannot be folded into missing; an unknown failure
 * likewise cannot trigger automatic key creation or selection of plaintext storage.
 */
export type VaultBackendFailure = { status: "missing" | "locked" | "unavailable" | "failed" };

/**
 * If a system modification loses completion evidence after the service accepted it, it must report uncertainty, and the
 * caller cannot falsely claim a rollback or retry blindly; the subsequent recovery flow must verify the actual state by
 * the same profile and key version before deciding to continue the commit or keep the journal.
 */
export type VaultMutationResult = { status: "ok" } | VaultBackendFailure | { status: "mutation-unconfirmed" };

/**
 * The bounded asynchronous backend stores only a thirty-two-byte random key, delivers an independently owned byte copy
 * on read, and must not modify the caller's buffer on write; each call accepts a cancellation signal and the adapter
 * performs a bounded wait without implicitly unlocking or opening an interactive prompt.
 */
export interface VaultKeyBackend {
    get(scope: VaultKeyScope, signal: AbortSignal): Promise<{ status: "ok"; key: Buffer } | VaultBackendFailure>;
    set(scope: VaultKeyScope, key: Buffer, signal: AbortSignal): Promise<VaultMutationResult>;
    delete(scope: VaultKeyScope, signal: AbortSignal): Promise<VaultMutationResult>;
    probe(signal: AbortSignal): Promise<{ status: "ready" } | VaultBackendFailure>;
}
