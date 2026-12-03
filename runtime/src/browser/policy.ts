import { basename } from "node:path";
import { realpath } from "node:fs/promises";
import { readPrivate, updatePrivate } from "../host/private-files.ts";

export type BrowserMode = "headless" | "headed";
export type ChromiumVersionPolicy = "pinned" | "local-patch";

const PINNED_CHROMIUM_VERSION = "158.0.8127.18";
const [pinnedMajor, pinnedMinor, pinnedBuild, pinnedPatch] = PINNED_CHROMIUM_VERSION.split(".");

/**
 * A source host may use the current or a newer patch on the same Chromium build, while an installed release always
 * matches the pinned version exactly.
 */
export function chromiumVersionAllowed(version: string, policy: ChromiumVersionPolicy): boolean {
    if (policy !== "local-patch") return version === PINNED_CHROMIUM_VERSION;
    const parts = version.split(".");
    const [major, minor, build, patch] = parts;
    return (
        parts.length === 4 &&
        major === pinnedMajor &&
        minor === pinnedMinor &&
        build === pinnedBuild &&
        patch !== undefined &&
        /^(?:0|[1-9][0-9]*)(?![\s\S])/.test(patch) &&
        Number.isSafeInteger(Number(patch)) &&
        Number(patch) >= Number(pinnedPatch)
    );
}

/**
 * The browser mode is set only by the trusted Runtime host and defaults to headless, and an explicit configuration
 * must exactly match the enum; a job snapshot and resource content cannot override the local display policy.
 */
export function browserMode(value: unknown): BrowserMode {
    if (value === undefined) return "headless";
    if (value !== "headless" && value !== "headed") throw new Error("INVALID_BROWSER_MODE");
    return value;
}

/**
 * Distribution shape reuses the existing narrow desktop name rules, and a known headless-only file never has headed
 * eligibility; the Mac name of official full Chrome is also a supported distribution shape, the name only filters the
 * type, and the real distribution still requires independent version, inventory, and hash verification.
 */
export function browserDistribution(executable: string): "headless-shell" | "headed" | "unknown" {
    const name = basename(executable).toLowerCase();
    if (name.includes("headless") || name.includes("shell")) return "headless-shell";
    return ["chrome", "chrome.exe", "chromium", "chromium.exe", "google chrome for testing"].includes(name)
        ? "headed"
        : "unknown";
}

/**
 * Headed configuration validates both the candidate name and the dereferenced real target, rejecting a plain chrome
 * alias that shadows a headless-only file; it returns the physical path for reuse by the actual launch, headless mode
 * keeps the original candidate scope, and the distribution type check cannot replace fixed release inventory and
 * content hash authorization.
 */
export async function requireBrowserExecutableMode(
    executable: string,
    mode: BrowserMode = "headless",
): Promise<string> {
    if (browserMode(mode) === "headless") return executable;
    if (browserDistribution(executable) !== "headed") throw new Error("HEADED_BROWSER_REQUIRED");
    const physical = await realpath(executable);
    if (browserDistribution(physical) !== "headed") throw new Error("HEADED_BROWSER_REQUIRED");
    return physical;
}

/**
 * The private profile stores the execution side's browser choice, and only an explicit new value updates it; when the
 * launch option is missing the saved value is reused, and a corrupt configuration or permission error always fails
 * closed.
 */
export async function runtimeBrowserMode(directory: string, explicit?: unknown): Promise<BrowserMode> {
    if (explicit !== undefined) {
        const mode = browserMode(explicit);
        await updatePrivate(directory, "runtime-browser.json", () => ({ browserMode: mode }));
        return mode;
    }
    let stored: unknown;
    try {
        stored = await readPrivate(directory, "runtime-browser.json");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "headless";
        throw error;
    }
    if (
        !stored ||
        typeof stored !== "object" ||
        Array.isArray(stored) ||
        Object.keys(stored).length !== 1 ||
        !("browserMode" in stored) ||
        stored.browserMode === undefined
    )
        throw new Error("INVALID_BROWSER_MODE");
    return browserMode(stored.browserMode);
}
