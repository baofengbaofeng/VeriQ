import { lstat, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { readBoundedRegularFile } from "./bounded-file.ts";
import { createPublicKey } from "node:crypto";
import { loadRuntimeDistribution, loadMacRuntimeDistribution, type RuntimeDistribution } from "./runtime.ts";
import type { MacChromeLayout } from "./manifest-v2.ts";

/**
 * The installation identity is verified against an independent expectation by the build command and carried with the
 * native installer package; the digest only represents byte consistency, while publisher authenticity still comes from
 * the installer signature; an ordinary profile, environment override, and business package cannot replace the fixed
 * resource members here. candidate keeps the immutable candidate name, and sourceCommit points to the actual source
 * rather than a GUI-reported version. productVersion is stored separately from the standalone Node and engineVersion,
 * avoiding a silent engine change when the desktop is updated. trustedRuntime.layout comes from independent review
 * input and cannot bootstrap the link policy from the Mac manifest awaiting verification. An update public key may
 * only be Ed25519, and when it is missing the manual install-update entry is disabled rather than trying to obtain
 * trust online. Neither DEVELOPMENT_UNSIGNED nor AD_HOC means formally releasable, and diagnostics and handover always
 * keep this distinction.
 */
export interface DesktopRelease {
    schemaVersion: 1;
    appId: "io.github.baofengbaofeng.veriq";
    productName: "VeriQ";
    candidate: string;
    sourceCommit: string;
    platform: "darwin" | "win32" | "linux";
    arch: "x64" | "arm64";
    productVersion: string;
    signing: { mode: "DEVELOPMENT_UNSIGNED" | "AD_HOC" | "NATIVE_SIGNED"; identity?: string };
    guiInventorySha256: string;
    profileFormat: 2;
    updatePublicKeyPem?: string;
    trustedRuntime: {
        arch: "x64" | "arm64";
        manifestSha256: string;
        productVersion: string;
        nodeVersion: string;
        engineVersion: string;
        layout?: MacChromeLayout;
    };
}

/**
 * Before reading the resource description, verify the actual regular file, size, and fixed installation identity, then
 * validate the target host and version relationships; a validation failure aborts directly, and an already running
 * Agent or a development environment path cannot bypass this installation entry's integrity requirements. This function
 * only parses identity, does not load native modules, and does not run any certificate or trust-store tool. JSON is
 * explicitly limited to one MiB, rejecting links and resource locations pointing to other directories. The native
 * installer signature protects this description itself, and a self-signed candidate cannot thereby gain production
 * source trust.
 */
export async function readDesktopRelease(resources: string): Promise<DesktopRelease> {
    const root = resolve(resources);
    if ((await realpath(root)) !== root) throw new Error("DESKTOP_RELEASE_PATH_INVALID");
    const file = join(root, "desktop-release.json");
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) throw new Error("DESKTOP_RELEASE_INVALID");
    return parseDesktopRelease(JSON.parse((await readBoundedRegularFile(file, 1024 * 1024)).toString("utf8")));
}

/**
 * The release description allows only the four supported target combinations and requires the Runtime identity to match
 * the desktop version; the public key must also actually parse through the standard crypto library; this does not
 * conclude a formal release just because a field exists, a file name is correct, or a signature mode is self-reported.
 * Both Mac architectures must provide an independent Chrome layout, and Windows and Ubuntu accept only x64. The version
 * includes an optional pre-release segment, and the ending is anchored to reject newlines and arbitrary strings with
 * paths. Runtime host and architecture matching is still checked by loadDesktopRuntime at load time.
 */
export function parseDesktopRelease(input: unknown): DesktopRelease {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("DESKTOP_RELEASE_INVALID");
    const release = input as DesktopRelease;
    const version = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
    const hash = /^[0-9a-f]{64}$/;
    if (
        release.schemaVersion !== 1 ||
        release.appId !== "io.github.baofengbaofeng.veriq" ||
        release.productName !== "VeriQ" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(release.candidate ?? "") ||
        !/^[0-9a-f]{40}$/.test(release.sourceCommit ?? "") ||
        !["darwin", "win32", "linux"].includes(release.platform) ||
        !["x64", "arm64"].includes(release.arch) ||
        (release.platform !== "darwin" && release.arch !== "x64") ||
        !version.test(release.productVersion ?? "") ||
        !hash.test(release.guiInventorySha256 ?? "") ||
        release.profileFormat !== 2 ||
        !["DEVELOPMENT_UNSIGNED", "AD_HOC", "NATIVE_SIGNED"].includes(release.signing?.mode) ||
        (release.signing.mode === "AD_HOC" && release.platform !== "darwin") ||
        !release.trustedRuntime ||
        release.trustedRuntime.arch !== release.arch ||
        release.trustedRuntime.productVersion !== release.productVersion ||
        !hash.test(release.trustedRuntime.manifestSha256 ?? "") ||
        !/^24\.\d+\.\d+$/.test(release.trustedRuntime.nodeVersion ?? "") ||
        !version.test(release.trustedRuntime.engineVersion ?? "") ||
        (release.platform === "darwin" && !release.trustedRuntime.layout)
    )
        throw new Error("DESKTOP_RELEASE_INVALID");
    if (release.updatePublicKeyPem !== undefined) {
        if (
            typeof release.updatePublicKeyPem !== "string" ||
            release.updatePublicKeyPem.length > 4096 ||
            createPublicKey(release.updatePublicKeyPem).asymmetricKeyType !== "ed25519"
        )
            throw new Error("DESKTOP_UPDATE_KEY_INVALID");
    }
    return release;
}

/**
 * The formal host always loads from the fixed Runtime root under the resources and the sibling description, and the
 * Mac call keeps the second-version resolver with the external layout policy; it returns the original verified object
 * to preserve its private capability brand, and copying fields cannot obtain authorization for Node, native plugins,
 * or the vault helper. This layer does not automatically bind plugins, and Electron main and the standalone role
 * explicitly bind after obtaining the object. Windows/Linux keep the existing complete inventory check and additionally
 * bind the installer-selected manifest identity with the description digest. When installation material is absent it
 * must keep failing and cannot fall back to the system Node, source, or a Linux browser substitute.
 */
export async function loadDesktopRuntime(runtimeRoot: string): Promise<RuntimeDistribution> {
    const release = await readDesktopRelease(dirname(resolve(runtimeRoot)));
    if (release.platform !== process.platform || release.arch !== process.arch)
        throw new Error("DESKTOP_RELEASE_TARGET_MISMATCH");
    if (process.platform === "darwin") {
        const trusted = release.trustedRuntime;
        if (!trusted.layout) throw new Error("DESKTOP_RELEASE_INVALID");
        return loadMacRuntimeDistribution(runtimeRoot, { ...trusted, layout: trusted.layout });
    }
    const { createHash } = await import("node:crypto");
    const bytes = await readBoundedRegularFile(join(runtimeRoot, "runtime-manifest.json"), 1024 * 1024);
    if (
        bytes.length > 1024 * 1024 ||
        createHash("sha256").update(bytes).digest("hex") !== release.trustedRuntime.manifestSha256
    )
        throw new Error("DESKTOP_RUNTIME_IDENTITY_MISMATCH");
    const distribution = await loadRuntimeDistribution(runtimeRoot);
    if (
        distribution.productVersion !== release.productVersion ||
        distribution.nodeVersion !== release.trustedRuntime.nodeVersion ||
        distribution.engineVersion !== release.trustedRuntime.engineVersion
    )
        throw new Error("DESKTOP_RUNTIME_IDENTITY_MISMATCH");
    return distribution;
}
