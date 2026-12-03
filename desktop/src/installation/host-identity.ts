import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { agentEnvironment } from "./agent-environment";
import type { DesktopRelease } from "@veriq/runtime/desktop-installation";

/**
 * The host identity capability is issued only after the real Mac layout and signature checks in the same module; the
 * public object has no authorization field usable for deserialization. The Cookie latch must query the private set
 * again, and a plain boolean flag, cloned object, or synthetic unit input cannot authorize a real persistent session.
 */
export type DesktopHostIdentity = Readonly<{ platform: "darwin" }>;
const identities = new WeakSet<object>();

/**
 * The Cookie latch accepts only the original identity object actually verified by this process; interface shape or a
 * platform string cannot bypass the installation identity check. This capability includes no credentials, native file
 * interfaces, process-stop proof, or extra authorization to operate on the Keychain.
 */
export function requireMacDesktopIdentity(identity: unknown): void {
    if (!identity || typeof identity !== "object" || !identities.has(identity))
        throw new Error("COOKIE_MAC_HOST_IDENTITY_REQUIRED");
}

/**
 * The Mac entry verifies the real application layout, minimum system, and fixed bundle ID before loading any private
 * file or native plugin; the signing mode determines whether native signature verification is also required, and
 * unsigned explicitly retains a development identity and is not treated as a signed release just because a
 * same-named application exists.
 * The publisher identity is written into installation resources by the external expectation, and signature verification
 * cannot infer the approved value from the current app's self-reported Authority. ad-hoc requires only a valid local
 * code signature without claiming an official publisher, while production mode matches the Developer ID Authority
 * exactly.
 * All commands use fixed system tools and argument arrays, never splicing renderer, environment, or manifest fields
 * into a shell. Actual release signature acceptance for Windows and Linux remains registered with the independent
 * target gates and is not claimed as accepted for other platforms through the Mac check.
 */
export async function verifyDesktopHost(
    release: DesktopRelease,
    resources: string,
): Promise<DesktopHostIdentity | undefined> {
    if (release.platform !== process.platform || release.arch !== process.arch)
        throw new Error("DESKTOP_RELEASE_TARGET_MISMATCH");
    if (release.platform !== "darwin") return;
    const contents = dirname(resolve(resources));
    const application = dirname(contents);
    if (
        !application.endsWith("/veriq.app") ||
        (await realpath(application)) !== application ||
        resolve(process.execPath) !== join(contents, "MacOS/veriq")
    )
        throw new Error("DESKTOP_APPLICATION_IDENTITY_INVALID");
    const execute = promisify(execFile);
    const options = { timeout: 10000, maxBuffer: 65536, env: agentEnvironment("") };
    const version = await execute("/usr/bin/sw_vers", ["-productVersion"], options);
    if (!/^\d+\.\d+(?:\.\d+)?$/.test(version.stdout.trim()) || Number(version.stdout.trim().split(".")[0]) < 15)
        throw new Error("DESKTOP_MACOS15_REQUIRED");
    const identifier = await execute(
        "/usr/libexec/PlistBuddy",
        ["-c", "Print :CFBundleIdentifier", join(contents, "Info.plist")],
        options,
    );
    if (identifier.stdout.trim() !== release.appId) throw new Error("DESKTOP_APPLICATION_IDENTITY_INVALID");
    const identity = (): DesktopHostIdentity => {
        const value = Object.freeze({ platform: "darwin" as const });
        identities.add(value);
        return value;
    };
    if (release.signing.mode === "DEVELOPMENT_UNSIGNED") return identity();
    await execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", application], options);
    const signature = await execute("/usr/bin/codesign", ["--display", "--verbose=4", application], options);
    const lines = signature.stderr.split(/\r?\n/);
    if (!lines.includes(`Identifier=${release.appId}`)) throw new Error("DESKTOP_SIGNATURE_IDENTITY_INVALID");
    if (
        release.signing.mode === "NATIVE_SIGNED" &&
        (!release.signing.identity || !lines.includes(`Authority=${release.signing.identity}`))
    )
        throw new Error("DESKTOP_SIGNATURE_IDENTITY_INVALID");
    return identity();
}
