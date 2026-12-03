import type { RuntimeDistribution } from "../distribution/runtime.ts";

export {
    loadDesktopRuntime,
    parseDesktopRelease,
    readDesktopRelease,
    type DesktopRelease,
} from "../distribution/desktop.ts";
export { loadRuntimeDistribution, type RuntimeDistribution } from "../distribution/runtime.ts";
export { readBoundedRegularFile } from "../distribution/bounded-file.ts";
export { verifyMacRuntimeManifestV2 } from "../distribution/manifest-v2.ts";
export { isNode24Version } from "../distribution/node-version.ts";

/**
 * Electron may bind the native capability of the verified Runtime inventory only after completing host identity
 * validation.
 */
export async function bindDesktopNativeDistribution(distribution: RuntimeDistribution): Promise<void> {
    if (process.platform === "darwin") {
        const { bindDarwinDistribution } = await import("../native/darwin.ts");
        bindDarwinDistribution(distribution);
    } else if (process.platform === "win32") {
        const { bindWindowsDistribution } = await import("../native/windows.ts");
        bindWindowsDistribution(distribution);
    }
}
