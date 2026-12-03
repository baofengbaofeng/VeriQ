import type { RuntimeDistribution } from "./runtime.ts";

const nativeCapabilities = new WeakMap<RuntimeDistribution, string>();

/**
 * After the complete inventory verification, the release resolver registers the native module path against the
 * original release object, and an object copy with the same fields cannot read this registration.
 */
export function registerNativeAddon(distribution: RuntimeDistribution, path: string): void {
    nativeCapabilities.set(distribution, path);
}

/**
 * Native capability belongs only to the release object returned after this resolver's complete verification and cannot
 * be obtained through a profile JSON with the same fields or a caller-declared path; this accessor does not re-search
 * source, global modules, or configuration directories, and does not misrepresent integrity verification as a release
 * signature.
 */
export function verifiedNativeAddon(distribution: RuntimeDistribution): string {
    const path = nativeCapabilities.get(distribution);
    if (!path) throw new Error("RUNTIME_NATIVE_CAPABILITY_UNVERIFIED");
    return path;
}
