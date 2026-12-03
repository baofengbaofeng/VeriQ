/**
 * The Linux platform entry reuses the validated bounded helper transport and exit-ownership implementation, and the
 * platform check still completes before capability acquisition; the actual key semantics continue to be handled by the
 * original formal libsecret program, and extracting the shared host logic introduces neither a plaintext fallback nor
 * another system backend.
 */
import type { RuntimeDistribution } from "../distribution/runtime.ts";
import { VaultHelperBackend } from "./helper.ts";
export type { VaultHelperObservation } from "./helper.ts";

/**
 * Linux backend construction accepts only release inventory capabilities and the original bounded deadline and
 * non-secret observation options; other platforms cannot use this entry to choose a different program; all public key
 * operations inherit the same fixed protocol and offer no arbitrary command, path, or system credential enumeration
 * interface.
 */
export class LinuxVaultBackend extends VaultHelperBackend {
    constructor(distribution: RuntimeDistribution, options: ConstructorParameters<typeof VaultHelperBackend>[1] = {}) {
        if (process.platform !== "linux") throw new Error("VAULT_PLATFORM_UNSUPPORTED");
        super(distribution, options);
    }
}
