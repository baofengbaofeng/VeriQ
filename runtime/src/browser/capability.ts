import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { browserDistribution, chromiumVersionAllowed, requireBrowserExecutableMode } from "./policy.ts";
import { access } from "node:fs/promises";
import { constants } from "node:fs";

/**
 * Browser capability comes from an actual version probe at a trusted installation path, and a known headless shell
 * can never become a visible browser; this judgment only confirms the distribution type and pinned version, while a
 * real visible window on the target OS still requires separate acceptance.
 */
/**
 * The visible-mode probe judges the installation path, executable permission, actual version, and known distribution
 * shape separately, and returns unavailable if any one of them fails; it can only prove that an installation candidate
 * is eligible to launch and cannot replace acceptance of a real display window on the target system. An unconfigured
 * path and a configured but wrong path use different explanations, helping the user distinguish not-installed from a
 * broken distribution. When the file name contains headless or shell, the same binary cannot be labeled a full visible
 * browser. Full mode accepts only known Chrome or Chromium executable file names. The basename check exposes no
 * directory and does not accept a binary path submitted by the renderer itself. The X_OK check runs before execution,
 * so a permission error is not misreported as version incompatibility. The version query uses only the fixed
 * --version argument and does not execute shell command strings. A five-second query limit prevents a corrupt
 * executable from keeping the whole background status waiting. An eight-KiB output limit is enough for version
 * information and prevents an abnormal program from sending unbounded output to the host. A regex extracts the
 * four-part version number instead of guessing the real version from the executable name. The matched value comes from
 * the Playwright browser pinned by this release, not from Electron's UI Chromium. A known shell can run headless
 * tests, but even with the correct version it cannot enable the visible option. Failure returns a capability summary
 * that contains no exception stack or local absolute path. The source in the detection result explains where the
 * capability comes from and cannot serve as trust proof for approving an engine. The signed package and production
 * engine are still re-verified by the existing Runtime at the execution entry.
 */
export async function probeBrowser(
    executable: string | undefined,
    headed: boolean,
): Promise<{ available: boolean; version?: string; source: string }> {
    if (!executable) return { available: false, source: "Not configured" };
    const distribution = browserDistribution(executable);
    const shell = distribution === "headless-shell";
    if (headed && shell) return { available: false, source: "Headless shell cannot provide visible windows" };
    if (headed && distribution !== "headed")
        return { available: false, source: "Unrecognized headed browser distribution" };
    try {
        const launchExecutable = await requireBrowserExecutableMode(executable, headed ? "headed" : "headless");
        await access(launchExecutable, constants.X_OK);
        const result = await promisify(execFile)(launchExecutable, ["--version"], {
            timeout: 5000,
            maxBuffer: 8192,
        });
        const version = /\b(\d+\.\d+\.\d+\.\d+)\b/.exec(result.stdout)?.[1];
        return {
            available: version !== undefined && chromiumVersionAllowed(version, "pinned"),
            ...(version ? { version } : {}),
            source: shell ? "Installed headless shell" : "Configured Chromium distribution",
        };
    } catch {
        return { available: false, source: "Executable version probe failed" };
    }
}
