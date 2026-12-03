/**
 * The Windows platform entry accesses the current user's Credential Manager through the real veriq_agent helper process
 * in the trusted inventory, continuing the bounded private pipe and actual exit evidence; the system API does not
 * enter the host event loop and does not change the process token, owner rules, or interactive logon policy.
 */
import type { RuntimeDistribution } from "../distribution/runtime.ts";
import { VaultHelperBackend } from "./helper.ts";

/**
 * The Windows backend allows only the fixed platform and a verified helper capability, rejecting a missing capability
 * or the wrong platform immediately; same-value restore, conflict rejection, and uncertain mutation are still expressed
 * by the fixed protocol, and the caller cannot inject a DLL, program path, or arbitrary native operation through
 * options.
 */
export class WindowsVaultBackend extends VaultHelperBackend {
    constructor(distribution: RuntimeDistribution, options: ConstructorParameters<typeof VaultHelperBackend>[1] = {}) {
        if (process.platform !== "win32") throw new Error("VAULT_PLATFORM_UNSUPPORTED");
        super(distribution, options);
    }
}
