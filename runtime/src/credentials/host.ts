/**
 * The host credential factory accepts only the capability object issued by the complete release resolver; a business
 * profile, workspace, and environment cannot choose a system helper; by default it explicitly uses the operating system
 * vault, and on missing support or inventory members it fails before reading any private credential instead of
 * automatically degrading.
 */
import type { RuntimeDistribution } from "../distribution/runtime.ts";
import { LinuxVaultBackend } from "./linux.ts";
import { WindowsVaultBackend } from "./windows.ts";
import { DarwinVaultBackend } from "./darwin.ts";
import type { CredentialOptions } from "./profile.ts";

/**
 * When the installed host constructs the credential context, it directly verifies the bounded execution capability of
 * the corresponding platform, and the caller then hands the same context to device and business consumers; an
 * unsupported platform returns a fixed error, and this must not search for a global binary or development output, or
 * fall back to plaintext configuration.
 */
export function installedCredentials(distribution: RuntimeDistribution): CredentialOptions {
    if (process.platform === "linux") return { backend: new LinuxVaultBackend(distribution) };
    if (process.platform === "win32") return { backend: new WindowsVaultBackend(distribution) };
    if (process.platform === "darwin") return { backend: new DarwinVaultBackend(distribution) };
    throw new Error("VAULT_PLATFORM_UNAVAILABLE");
}
