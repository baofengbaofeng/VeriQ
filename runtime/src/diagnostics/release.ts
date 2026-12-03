import type { BrowserMode } from "../browser/policy.ts";
import { loadRelease } from "../execution/release.ts";
import type { RuntimeDistribution } from "../distribution/runtime.ts";
import { doctor } from "./doctor.ts";

/**
 * The CLI, cloud, and desktop use the same release self-check flow and must fully load the selected engine before
 * providing component versions to the existing browser probe; the inventory engineVersion is reported only after all
 * actual checks succeed, and an SDK package number cannot be treated as the running release identity.
 */
export async function diagnoseRelease(options: {
    engineDirectory: string;
    engineVersion: string;
    browserExecutable: string;
    browserMode?: BrowserMode;
    server?: string;
    signal?: AbortSignal;
    /**
     * Mac release diagnostics must explicitly borrow the original inventory object and the real observer capability,
     * and cannot infer an executable platform from version text; this context only changes the self-check branch of
     * already verified installation paths, and source approval and signed installation remain the responsibility of the
     * outer release job.
     * Other platforms keep the existing behavior, and Darwin without the context still fails closed along the old path.
     */
    runtime?: RuntimeDistribution;
    darwinSource?: import("../execution/darwin-source.ts").DarwinSourceCapability;
}) {
    const release = await loadRelease(options.engineDirectory, options.engineVersion);
    const result = await doctor({
        executablePath: options.browserExecutable,
        ...(options.browserMode ? { browserMode: options.browserMode } : {}),
        ...(options.server ? { server: options.server } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        distribution: release.entry,
        browserVersionPolicy: options.runtime ? "pinned" : "local-patch",
        ...(options.runtime ? { runtime: options.runtime } : {}),
        ...(options.darwinSource ? { darwinSource: options.darwinSource } : {}),
    });
    result.checks.push({
        name: "Production engine inventory",
        ok: true,
        detail: release.entry.engineVersion + " " + release.inventoryHash,
    });
    if (result.capabilities) result.capabilities.engineVersion = release.entry.engineVersion;
    return result;
}
