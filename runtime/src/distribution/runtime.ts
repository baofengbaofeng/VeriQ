import { createHash } from "node:crypto";
import { createReadStream, constants } from "node:fs";
import { lstat, readFile, readdir, realpath, open } from "node:fs/promises";
import { join, resolve, basename } from "node:path";
import type { ExecutionPaths } from "../execution/paths.ts";
import { registerNativeAddon } from "./native-capability.ts";
import { isNode24Version, isIndependentNode24 } from "./node-version.ts";
import { verifyMacRuntimeManifestV2, type MacChromeLayout, type MacRuntimeArch } from "./manifest-v2.ts";

/**
 * The installation release description stores only paths and independent versions after physical inventory
 * verification; signature source authentication is the installer's responsibility and is not replaced by a
 * self-reported manifest; before running, the selected engine inventory must still be loaded and the real Node and
 * browser capabilities verified.
 */
export interface RuntimeDistribution {
    root: string;
    productVersion: string;
    nodeVersion: string;
    engineVersion: string;
    engineDirectory: string;
    browserExecutable: string;
    agentExecutable: string;
    cliExecutable: string;
    agentEntry: string;
    cliEntry: string;
    execution: ExecutionPaths;
}

const nodeIdentities = new WeakMap<RuntimeDistribution, string>();
const vaultCapabilities = new WeakMap<RuntimeDistribution, string>();
/**
 * The vault helper can obtain execution capability only from a fully verified fixed release member, and an old
 * inventory can still be parsed read-only but requesting this capability must fail explicitly; copying release object
 * fields, a profile path, or environment variables cannot authorize source or global programs as substitute entries.
 */
export function verifiedVaultHelper(distribution: RuntimeDistribution): string {
    const path = vaultCapabilities.get(distribution);
    if (!path) throw new Error("RUNTIME_VAULT_CAPABILITY_UNVERIFIED");
    return path;
}
/**
 * The Mac installation entry must be provided by the host with an independently obtained complete identity and link
 * layout and cannot derive expected values from the manifest awaiting verification; the digest only binds the inventory
 * bytes, and the installer still needs to complete authorization of the release source, signature, and target
 * architecture before the call.
 * This type has no option to skip verification, and does not allow inferring the execution engine version from
 * Electron's bundled Node.
 */
export type TrustedMacRuntime = Readonly<{
    arch: MacRuntimeArch;
    layout: MacChromeLayout;
    manifestSha256: string;
    productVersion: string;
    nodeVersion: string;
    engineVersion: string;
}>;

/**
 * The Mac formal path reuses the second-version inventory's complete verification of the Framework's bounded links,
 * then strictly matches the independent identity delivered by the host; only the original returned object holds
 * native and vault capabilities, and field copies and static observations cannot be used to load the addon. An
 * ordinary standalone role must simultaneously match the real execution path and exact Node version, while the
 * Electron main process explicitly binds native capability after its own signature and identity verification. The
 * guardian field follows the execution path contract, but the Darwin stop implementation uses controlled process
 * evidence and does not start the Linux guardian.
 */
export async function loadMacRuntimeDistribution(
    directory: string,
    trusted: TrustedMacRuntime,
): Promise<RuntimeDistribution> {
    const policy = structuredClone(trusted);
    if (process.platform !== "darwin" || process.arch !== policy.arch) throw new Error("RUNTIME_HOST_TARGET_MISMATCH");
    if (!/^[0-9a-f]{64}$/.test(policy.manifestSha256)) throw new Error("RUNTIME_TRUSTED_IDENTITY_INVALID");
    const inventory = await verifyMacRuntimeManifestV2(directory, {
        arch: policy.arch,
        layout: policy.layout,
    });
    const manifest = inventory.manifest;
    if (
        inventory.manifestSha256 !== policy.manifestSha256 ||
        manifest.productVersion !== policy.productVersion ||
        manifest.nodeVersion !== policy.nodeVersion ||
        manifest.engineVersion !== policy.engineVersion
    )
        throw new Error("RUNTIME_TRUSTED_IDENTITY_MISMATCH");
    const files = new Set(manifest.files.map((file) => file.path));
    const take = (name: string) => {
        if (!files.has(name)) throw new Error("RUNTIME_MEMBER_MISSING");
        return join(inventory.root, name);
    };
    take(`engines/${manifest.engineVersion}/inventory.json`);
    const distribution: RuntimeDistribution = {
        root: inventory.root,
        productVersion: manifest.productVersion,
        nodeVersion: manifest.nodeVersion,
        engineVersion: manifest.engineVersion,
        engineDirectory: join(inventory.root, "engines", manifest.engineVersion),
        browserExecutable: take(manifest.browser.executablePath),
        agentExecutable: take("roles/agent/veriq_agent"),
        cliExecutable: take("roles/cli/veriq_cli"),
        agentEntry: take("entry/agent.js"),
        cliEntry: take("entry/cli.js"),
        execution: {
            runnerExecutable: take("roles/runner/veriq_runner"),
            guardianExecutable: take("roles/runner/veriq_runner"),
            npmCli: take("npm/bin/npm-cli.js"),
            tsx: take("node_modules/tsx/dist/loader.mjs"),
            workerEntry: take("execution/worker.mjs"),
            providerEntry: take("execution/provider.mjs"),
            compileEntry: take("execution/compile-entry.mjs"),
        },
    };
    nodeIdentities.set(distribution, manifest.nodeVersion);
    registerNativeAddon(distribution, take("native/veriq_private_files.node"));
    vaultCapabilities.set(distribution, take("native/vault/veriq_agent"));
    const role = basename(process.execPath);
    if (["veriq_agent", "veriq_cli", "veriq_runner"].includes(role)) {
        const wanted =
            role === "veriq_agent"
                ? distribution.agentExecutable
                : role === "veriq_cli"
                  ? distribution.cliExecutable
                  : distribution.execution.runnerExecutable;
        if (
            resolve(process.execPath) !== wanted ||
            !isIndependentNode24(process.versions) ||
            process.versions.node !== manifest.nodeVersion
        )
            throw new Error("RUNTIME_ROLE_MISMATCH");
        const { bindDarwinDistribution } = await import("../native/darwin.ts");
        bindDarwinDistribution(distribution);
    }
    Object.freeze(distribution.execution);
    return Object.freeze(distribution);
}

/**
 * The installed command line reads the independent Mac policy from the fixed desktop release description outside
 * Runtime and cannot derive link permission or expected digests from the runtime-manifest awaiting verification; source
 * authentication of the description itself is still the responsibility of installation, signing, and the trusted
 * startup path.
 * Non-Mac keeps the existing first-version loading contract, and a Mac package missing the desktop description fails
 * explicitly without falling back to source Node, global Chrome, or a self-reported manifest.
 */
export async function loadInstalledRuntimeDistribution(directory: string): Promise<RuntimeDistribution> {
    if (process.platform !== "darwin") return loadRuntimeDistribution(directory);
    const parent = resolve(directory, "..");
    if ((await realpath(parent)) !== parent) throw new Error("RUNTIME_LINK_FORBIDDEN");
    const descriptor = await member(parent, "desktop-release.json");
    const info = await lstat(descriptor, { bigint: true });
    if (info.nlink !== 1n || info.size > 1024n * 1024n) throw new Error("RUNTIME_RELEASE_DESCRIPTOR_INVALID");
    const handle = await open(descriptor, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size)
            throw new Error("RUNTIME_RELEASE_DESCRIPTOR_CHANGED");
        const buffer = Buffer.alloc(Number(info.size) + 1);
        let position = 0;
        while (position < buffer.length) {
            const result = await handle.read(buffer, position, buffer.length - position, position);
            if (!result.bytesRead) break;
            position += result.bytesRead;
        }
        const settled = await handle.stat({ bigint: true });
        if (
            position !== Number(info.size) ||
            settled.size !== info.size ||
            settled.mtimeNs !== info.mtimeNs ||
            settled.ctimeNs !== info.ctimeNs ||
            settled.mode !== info.mode ||
            settled.nlink !== 1n
        )
            throw new Error("RUNTIME_RELEASE_DESCRIPTOR_CHANGED");
        bytes = buffer.subarray(0, position);
    } finally {
        await handle.close();
    }
    const value = JSON.parse(bytes.toString("utf8")) as { trustedRuntime?: TrustedMacRuntime };
    if (!value?.trustedRuntime) throw new Error("RUNTIME_TRUSTED_IDENTITY_REQUIRED");
    return loadMacRuntimeDistribution(directory, value.trustedRuntime);
}

/**
 * All members in the manifest must be portable regular relative paths and cannot reference a parent directory, drive
 * letter, or NTFS alternate data stream; this check uses the same rule on any host, preventing a Linux producer from
 * accepting a path Windows would interpret differently.
 */
function portable(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= 1024 &&
        // biome-ignore lint/suspicious/noControlCharactersInRegex: reject path control chars and DEL; safety, not typo
        !/[\\:\x00-\x1f\x7f]/.test(value) &&
        value.split("/").every((part) => !!part && part !== "." && part !== ".." && !/[. ]$/.test(part))
    );
}

/**
 * Physical members reject links at every level and confirm intermediate nodes are directories, because the standalone
 * Node cannot read virtual resources inside an Electron ASAR; the final file hash is computed with a stream to avoid
 * the browser and role binaries occupying all memory at once.
 */
async function member(root: string, name: string) {
    let path = root;
    const parts = name.split("/");
    for (const [index, part] of parts.entries()) {
        path = join(path, part);
        const info = await lstat(path);
        if (info.isSymbolicLink()) throw new Error("RUNTIME_LINK_FORBIDDEN");
        if (index < parts.length - 1 ? !info.isDirectory() : !info.isFile()) throw new Error("RUNTIME_FILE_MISMATCH");
    }
    return path;
}

/**
 * A running release must completely verify the real files listed in the manifest, and all execution roles and engine
 * inventory must also belong to that list; an unknown or missing target cannot fall back to the development workspace,
 * and the verification result is only an integrity fact and does not impersonate a formal release signature.
 */
export async function loadRuntimeDistribution(directory: string): Promise<RuntimeDistribution> {
    const root = resolve(directory);
    if ((await realpath(root)) !== root) throw new Error("RUNTIME_LINK_FORBIDDEN");
    const info = await lstat(root);
    if (info.isSymbolicLink()) throw new Error("RUNTIME_LINK_FORBIDDEN");
    if (!info.isDirectory() || root.split(/[\\/]/).some((part) => part.endsWith(".asar")))
        throw new Error("RUNTIME_DIRECTORY_INVALID");
    const manifestPath = await member(root, "runtime-manifest.json");
    if ((await lstat(manifestPath)).size > 1024 * 1024) throw new Error("RUNTIME_MANIFEST_INVALID");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const version = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
    if (
        manifest.schemaVersion !== 1 ||
        !isNode24Version(manifest.nodeVersion) ||
        manifest.platform !== process.platform ||
        manifest.arch !== process.arch ||
        !version.test(manifest.productVersion ?? "") ||
        !version.test(manifest.engineVersion ?? "") ||
        !Array.isArray(manifest.files) ||
        manifest.files.length > 20000
    )
        throw new Error("RUNTIME_MANIFEST_INVALID");
    const paths = new Map<string, string>();
    for (const entry of manifest.files) {
        if (
            !entry ||
            !portable(entry.path) ||
            paths.has(entry.path) ||
            !Number.isSafeInteger(entry.sizeBytes) ||
            entry.sizeBytes < 0 ||
            entry.sizeBytes > 2 * 1024 * 1024 * 1024 ||
            typeof entry.sha256 !== "string" ||
            !/^[0-9a-f]{64}$/.test(entry.sha256)
        )
            throw new Error("RUNTIME_MANIFEST_INVALID");
        const path = await member(root, entry.path);
        if ((await lstat(path)).size !== entry.sizeBytes) throw new Error("RUNTIME_FILE_MISMATCH");
        const hash = createHash("sha256");
        for await (const bytes of createReadStream(path)) hash.update(bytes);
        if (hash.digest("hex") !== entry.sha256) throw new Error("RUNTIME_FILE_MISMATCH");
        paths.set(entry.path, path);
    }
    /**
     * Extra code in the directory may change execution results through Node's dependency lookup, so the integrity check
     * not only verifies listed members but also recursively rejects unregistered files; the manifest itself is the only
     * exception, and a directory link is rejected immediately before expansion.
     */
    async function inventory(directory: string, prefix = "") {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const name = prefix + entry.name;
            if (entry.isSymbolicLink()) throw new Error("RUNTIME_LINK_FORBIDDEN");
            if (entry.isDirectory()) await inventory(join(directory, entry.name), name + "/");
            else if (!entry.isFile() || (!paths.has(name) && name !== "runtime-manifest.json"))
                throw new Error("RUNTIME_UNLISTED_MEMBER");
        }
    }
    await inventory(root);
    const take = (name: string) => {
        const path = paths.get(name);
        if (!path) throw new Error("RUNTIME_MEMBER_MISSING");
        return path;
    };
    const suffix = process.platform === "win32" ? ".exe" : "";
    const engineDirectory = join(root, "engines", manifest.engineVersion);
    take(`engines/${manifest.engineVersion}/inventory.json`);
    take("execution/archive.mjs");
    /**
     * The Worker loads the same reviewed command closure relatively with ordinary Node, and all running members must
     * first pass inventory; declaration files serve only type checking and are not installation execution dependencies,
     * and a missing MJS cannot fall back to the source directory.
     */
    for (const name of [
        "controlled-command.mjs",
        "controlled-child.mjs",
        "controlled-child-protocol.mjs",
        "controlled-child-preload.mjs",
    ])
        take("execution/" + name);
    const distribution: RuntimeDistribution = {
        root,
        productVersion: manifest.productVersion,
        nodeVersion: manifest.nodeVersion,
        engineVersion: manifest.engineVersion,
        engineDirectory,
        browserExecutable: take(
            process.platform === "win32" ? "browser/chrome-win64/chrome.exe" : "browser/chrome-linux64/chrome",
        ),
        agentExecutable: take(`roles/agent/veriq_agent${suffix}`),
        cliExecutable: take(`roles/cli/veriq_cli${suffix}`),
        agentEntry: take("entry/agent.js"),
        cliEntry: take("entry/cli.js"),
        execution: {
            runnerExecutable: take(`roles/runner/veriq_runner${suffix}`),
            guardianExecutable: take(`native/veriq_runner${suffix}`),
            npmCli: take("npm/bin/npm-cli.js"),
            tsx: take("node_modules/tsx/dist/loader.mjs"),
            workerEntry: take("execution/worker.mjs"),
            providerEntry: take("execution/provider.mjs"),
            compileEntry: take("execution/compile-entry.mjs"),
        },
    };
    /**
     * The specific Node identity is bound to the original returned object only after the complete physical inventory
     * passes, and the public version is only for diagnostic display; a shallow copy or manual field modification cannot
     * inherit this capability, and subsequent role checks still require the real process to exactly match this private
     * version.
     */
    nodeIdentities.set(distribution, manifest.nodeVersion);
    /**
     * Windows native members must belong to the complete inventory, and a real installation role must first match the
     * physical execution path before binding; ordinary Node read-only resolution does not load code in a self-reported
     * directory, and Electron reads the profile only after explicit binding by the trusted resource entry.
     */
    if (process.platform === "win32") {
        registerNativeAddon(distribution, take("native/veriq_native.node"));
        const role = basename(process.execPath)
            .replace(/\.exe$/i, "")
            .toLowerCase();
        if (["veriq_agent", "veriq_cli", "veriq_runner"].includes(role)) {
            const expected =
                role === "veriq_agent"
                    ? distribution.agentExecutable
                    : role === "veriq_cli"
                      ? distribution.cliExecutable
                      : distribution.execution.runnerExecutable;
            if (
                resolve(process.execPath) !== expected ||
                !isIndependentNode24(process.versions) ||
                process.versions.node !== nodeIdentities.get(distribution)
            )
                throw new Error("RUNTIME_ROLE_MISMATCH");
            const { bindWindowsDistribution } = await import("../native/windows.ts");
            bindWindowsDistribution(distribution);
        }
    }
    const vaultMember = `native/vault/veriq_agent${suffix}`;
    if (["linux", "win32"].includes(process.platform) && paths.has(vaultMember))
        vaultCapabilities.set(distribution, take(vaultMember));
    return Object.freeze(distribution);
}

/**
 * The installed standalone entry must be executed by the corresponding physical role Node and cannot be impersonated by
 * Electron's built-in Node or another system Node of the same version; the path check combined with the earlier
 * inventory digest means that on failure no device is enrolled and the work claim loop is not entered.
 */
export function assertRuntimeRole(distribution: RuntimeDistribution, role: "agent" | "cli") {
    const wanted = role === "agent" ? distribution.agentExecutable : distribution.cliExecutable;
    if (
        resolve(process.execPath) !== wanted ||
        !isIndependentNode24(process.versions) ||
        process.versions.node !== nodeIdentities.get(distribution)
    )
        throw new Error("RUNTIME_ROLE_MISMATCH");
}
