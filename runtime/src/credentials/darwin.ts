import type { RuntimeDistribution } from "../distribution/runtime.ts";
import { VaultHelperBackend } from "./helper.ts";

/**
 * The Mac backend reuses the existing formal file-based Keychain helper and the same bounded V1 protocol, and the
 * helper program can only come from the private capability granted by the strict Mac inventory; a business profile
 * cannot specify a program, keychain path, interactive unlock, or development fault target.
 * The original helper retains ACL, locking, same-value restore, and uncertain-commit semantics; constructing the
 * backend does not immediately access the actual keychain, and real operations happen only in a subsequent explicit
 * business request.
 */
export class DarwinVaultBackend extends VaultHelperBackend {
    /**
     * The target check precedes obtaining the bounded helper capability, and a non-Mac host cannot use this wrapper to
     * choose another system backend; the deadline and observation callback still obey the existing five-second limit
     * and secret-free lifecycle output, and failure does not automatically degrade to plaintext storage.
     * This function has no shell, command argument, or environment search entry, and does not trigger a native keychain
     * self-test or modify default trust.
     */
    constructor(distribution: RuntimeDistribution, options: ConstructorParameters<typeof VaultHelperBackend>[1] = {}) {
        if (process.platform !== "darwin") throw new Error("VAULT_PLATFORM_UNSUPPORTED");
        super(distribution, options);
    }
}
