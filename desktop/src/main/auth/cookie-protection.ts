/**
 * Cookie disk encryption is determined jointly by the Electron binary fuse and the actual OS key provider, and an
 * available safeStorage result may still use the Linux fixed-key fallback; this latch verifies both facts separately
 * before creating a persistent Session and returns only non-secret diagnostics without exposing keys or Cookies to the
 * renderer.
 */
import { stat } from "node:fs/promises";
import { getCurrentFuseWire, FuseVersion, FuseV1Options } from "@electron/fuses";
import { requireMacDesktopIdentity, type DesktopHostIdentity } from "../../installation/host-identity";
import { probeCookieProvider, type CookieSafeStorage } from "./cookie-provider.ts";

/**
 * The limited storage type continues to be exported from the original protection module, so existing callers need not
 * change import paths for the module extraction; the Linux-specific backend method is now optional, and the formal
 * entry must still pass the platform and fuse latch first, never opening a Mac session early through type
 * compatibility.
 */
export type { CookieSafeStorage } from "./cookie-provider.ts";

async function currentFuses(): Promise<Record<string | number, unknown>> {
    if (process.versions.electron !== "45.3.1" || process.versions.chrome !== "156.0.8078.96")
        throw new Error("COOKIE_RUNTIME_UNVERIFIED");
    const executable = process.platform === "linux" ? "/proc/self/exe" : process.execPath;
    const info = await stat(executable);
    if (!info.isFile() || info.size < 1 || info.size > 536870912) throw new Error("COOKIE_RUNTIME_UNVERIFIED");
    return getCurrentFuseWire(executable);
}

/**
 * A formal persistent session first verifies the platform and the original Mac host identity capability, then checks
 * the current binary's Cookie fuse, and finally runs the limited provider probe; Mac installation, signature, and
 * minimum-system checks are all required, and a source delivery does not mark real Cookie or Keychain acceptance as
 * passed.
 */
export async function requireCookieProtection(
    storage: CookieSafeStorage,
    platform: NodeJS.Platform = process.platform,
    readFuses: () => Promise<Record<string | number, unknown>> = currentFuses,
    hostIdentity?: DesktopHostIdentity,
) {
    if (platform !== "linux" && platform !== "win32" && platform !== "darwin")
        throw new Error("COOKIE_PLATFORM_UNSUPPORTED");
    if (platform === "darwin") requireMacDesktopIdentity(hostIdentity);
    try {
        const fuses = await readFuses();
        if (fuses.version !== FuseVersion.V1 || fuses[FuseV1Options.EnableCookieEncryption] !== 49)
            throw new Error("COOKIE_ENCRYPTION_FUSE_REQUIRED");
    } catch {
        throw new Error("COOKIE_ENCRYPTION_FUSE_REQUIRED");
    }
    return probeCookieProvider(storage, platform);
}
