import { requirePresent } from "@veriq/contracts/required";
import { build, Platform, Arch } from "electron-builder";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rm, statfs, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
    loadRuntimeDistribution,
    parseDesktopRelease,
    readBoundedRegularFile,
    verifyMacRuntimeManifestV2,
    type DesktopRelease,
} from "@veriq/runtime/desktop-installation";
import { desktopInventory } from "./desktop-inventory.mjs";
import { desktopBuilderConfiguration } from "../electron-builder.config.mjs";

type Expected = DesktopRelease & { runtimeReceiptSha256: string };

/**
 * The packaging entry consumes only the already-built GUI, real Runtime, and independent expected file explicitly
 * provided by the operator, and rejects any implicit latest directory or success based on a file name; this is
 * not another engine producer, and all execution bytes follow the Runtime's existing inventory contract. Targets
 * are specified by the expectation and fully matched with the host, and the two Mac architectures must be built
 * on their real targets separately. Each parameter may appear only once, and environment variables cannot
 * secretly override the candidate root or signing mode. Signing choices and external approval content must
 * agree, and when no certificate is configured the candidate remains failed rather than degraded. The CLI has no
 * switch for publish, skipping inventory, or generating expected.
 */
function argumentsOf(args: string[]): Map<string, string> {
    /**
     * The parameter name set intentionally offers no option for skipping validation, automatically choosing a
     * candidate, or executing publishing, and missing any core position must fail before large resources are read;
     * extra signing parameters are used only for explicit native signing mode and do not let self-reported state
     * inside JSON change the operation scope. Each loop consumes one key-value pair, so odd length or a second
     * switch used as a value is rejected. The Map retains the fact of prior occurrence, and a duplicate parameter
     * cannot silently override the previous source. All five core file positions require absolute paths, and
     * signing mode must be explicit text. These materials are not filled in from process.env, and subsequent
     * resource verification still checks the real physical root.
     */
    const permitted = [
        "--expected",
        "--runtime",
        "--receipt",
        "--gui",
        "--output",
        "--signing",
        "--identity",
        "--installer-identity",
    ];
    const flags = new Map<string, string>();
    for (let index = 0; index < args.length; index += 2) {
        const key = requirePresent(args[index]),
            value = args[index + 1];
        if (!permitted.includes(key) || flags.has(key) || !value || value.startsWith("--"))
            throw new Error("DESKTOP_PACKAGE_ARGUMENT_INVALID");
        flags.set(key, value);
    }
    for (const key of permitted.slice(0, 6)) if (!flags.has(key)) throw new Error("DESKTOP_PACKAGE_ARGUMENT_MISSING");
    for (const key of permitted.slice(0, 5))
        if (!isAbsolute(requirePresent(flags.get(key)))) throw new Error("DESKTOP_PACKAGE_PATH_INVALID");
    return flags;
}

/**
 * The external identity and receipt are bounded regular JSON files, and symbolic links and non-canonical ancestors
 * are rejected directly; expectations are not sought inside the Runtime under verification, and an unbounded
 * receipt cannot exhaust memory before JSON parsing. The upper layer also checks the receipt's original digest
 * rather than re-serializing and claiming to bind the same material. Real run results and static assembly
 * receipts are strictly distinguished, and the latter is not promoted to completed acceptance by this entry.
 */
async function bounded(path: string): Promise<Buffer> {
    return readBoundedRegularFile(path, 16 * 1024 * 1024);
}

/**
 * The manifest digest must first exactly equal the independent expectation, and only then is the original
 * full-tree verifier invoked to check all real members; Mac retains the limited Framework link rules of the
 * trusted layout, while Windows and Linux follow the first-version complete inventory that rejects all links and
 * extra files. Verification does not invoke the browser, Agent, Keychain, or development entry, and static
 * integrity is not treated as target execution acceptance. The product, standalone Node, and engine versions are
 * matched item by item to prevent combining inventories and resources from other candidates. The actual resource
 * tree after builder copying also runs this function again, avoiding checking only the source directory and
 * missing packaging transformations.
 */
async function verifyRuntime(root: string, expected: Expected): Promise<void> {
    /**
     * The raw manifest digest must match the external identity first, and only then does the full-tree verifier
     * interpret members and targets, preventing a manifest from another legitimate release from being spliced into
     * the current candidate; inventory is not regenerated here, and files added inside the package are not ignored
     * as diagnostic material. The same verifier serves both the input copy and the builder's staged output. Mac's
     * limited Framework links must come from the external layout and cannot expand permissions from the manifest.
     * Windows and Linux retain the original manifest's rejection semantics for extra files and links. The concrete
     * Node version is compared separately from product and engine versions, and a compatible major version cannot
     * replace exact identity.
     */
    const bytes = await bounded(join(root, "runtime-manifest.json"));
    if (createHash("sha256").update(bytes).digest("hex") !== expected.trustedRuntime.manifestSha256)
        throw new Error("DESKTOP_RUNTIME_IDENTITY_MISMATCH");
    if (expected.platform === "darwin") {
        const inventory = await verifyMacRuntimeManifestV2(root, {
            arch: expected.arch,
            layout: requirePresent(expected.trustedRuntime.layout),
        });
        const manifest = inventory.manifest;
        if (
            manifest.productVersion !== expected.productVersion ||
            manifest.nodeVersion !== expected.trustedRuntime.nodeVersion ||
            manifest.engineVersion !== expected.trustedRuntime.engineVersion
        )
            throw new Error("DESKTOP_RUNTIME_VERSION_MISMATCH");
    } else {
        const distribution = await loadRuntimeDistribution(root);
        if (
            distribution.productVersion !== expected.productVersion ||
            distribution.nodeVersion !== expected.trustedRuntime.nodeVersion ||
            distribution.engineVersion !== expected.trustedRuntime.engineVersion
        )
            throw new Error("DESKTOP_RUNTIME_VERSION_MISMATCH");
    }
}

/**
 * The standalone Runtime's dependency tree must already be physically closed, and the GUI host reuses the same
 * verified bytes rather than looking up third-party packages from the development node_modules; top-level
 * versions are read from the real package.json, avoiding pnpm workspace links entering the installer or
 * triggering a second online resolution. This step only generates the Electron application's dependency
 * declarations and does not reinstall, resolve version ranges, or run package scripts. Workspace code has already
 * been compiled into the host artifact by the existing Vite entry, so the workspace protocol is not handed to the
 * installer. Native dependencies keep target artifacts and are not automatically rebuilt after electron-builder
 * guesses from the host.
 */
async function dependencies(root: string): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    const packages = join(root, "node_modules");
    async function item(name: string) {
        if (name.startsWith("@veriq/")) return;
        const file = join(packages, name, "package.json");
        const manifest = JSON.parse((await bounded(file)).toString("utf8"));
        if (manifest.name !== name || typeof manifest.version !== "string")
            throw new Error("DESKTOP_DEPENDENCY_INVALID");
        result[name] = manifest.version;
    }
    for (const entry of await readdir(packages, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("DESKTOP_DEPENDENCY_INVALID");
        if (entry.name.startsWith("@"))
            for (const child of await readdir(join(packages, entry.name))) await item(entry.name + "/" + child);
        else await item(entry.name);
    }
    return result;
}

/**
 * External expectations may only live outside the candidate and GUI trees, and the receipt must bind the real
 * source commit, target, and manifest digest; on completion it is still marked PACKAGED_UNVERIFIED, and installer
 * signing and all release gates cannot be replaced by a single packaging return value. Both GUI and Runtime
 * are first copied into a temporary directory owned by this run and then re-verified, and unknown old output is
 * not overwritten. The output parent directory must already exist and contain no links, this candidate directory
 * is created exclusively, and the failure scene is retained for later investigation. The temporary directory is
 * owned only by this command, and finally does not delete caller input, old candidates, or external user data.
 * The publisher never runs, and Electron fetch capability remains constrained by the caller's environment and
 * existing cache.
 */
async function main(): Promise<void> {
    const flags = argumentsOf(process.argv.slice(2));
    /**
     * The independent expectation is provided by the operator during a prior review stage and this command only
     * reads it; runtime parsing checks the fixed product identity and the four target combinations. Without an
     * expectation file, the directory cannot be scanned and the observed bytes automatically promoted to
     * installable authorization. This layer does not check whether the Git working tree is clean, much less modify
     * the root lock or a concurrent implementer's source. sourceCommit is only the identity bound by outer
     * approval, and the real source bytes must already be proven by the Runtime admission chain. The Runtime
     * external receipt and GUI digest are verified separately below, with no single version string substituted for
     * them. After being wrapped as an installer it still remains PACKAGED_UNVERIFIED, and execution acceptance and
     * release stay independent.
     */
    const expectedPath = requirePresent(flags.get("--expected"));
    const expected = JSON.parse((await bounded(expectedPath)).toString("utf8")) as Expected;
    const release = parseDesktopRelease(expected);
    if (process.platform !== release.platform || process.arch !== release.arch)
        throw new Error("DESKTOP_NATIVE_TARGET_REQUIRED");
    if (flags.get("--signing") !== release.signing.mode) throw new Error("DESKTOP_SIGNING_MODE_MISMATCH");
    /**
     * Signing mode must equal the independent expectation and the native identity must match exactly; the Mac
     * application certificate and pkg Installer certificate are provided separately. Linux has no such native
     * signing protocol, so it explicitly requires independent manifest signing instead of producing a misleading
     * native-signed status. Unsigned or ad-hoc candidates reject extra identity parameters to avoid accidentally
     * using a production certificate. No certificate password parameter is accepted, and no signing environment
     * variables are printed to output. The two Mac architectures each run on their native host, and
     * cross-architecture configuration is not used to conceal an incomplete target build. These checks only
     * determine the builder configuration and cannot replace final installer native signing acceptance.
     */
    const identity = flags.get("--identity"),
        installerIdentity = flags.get("--installer-identity");
    if (
        release.signing.mode === "NATIVE_SIGNED" &&
        (!identity || identity !== release.signing.identity || (release.platform === "darwin" && !installerIdentity))
    )
        throw new Error("DESKTOP_SIGNING_IDENTITY_REQUIRED");
    if (release.signing.mode === "NATIVE_SIGNED" && release.platform === "linux")
        throw new Error("DESKTOP_LINUX_DETACHED_SIGNING_REQUIRED");
    if (release.signing.mode !== "NATIVE_SIGNED" && (identity || installerIdentity))
        throw new Error("DESKTOP_SIGNING_MODE_MISMATCH");
    const runtime = requirePresent(flags.get("--runtime")),
        gui = requirePresent(flags.get("--gui"));
    /**
     * expected must lie outside the candidate parent tree and the GUI tree, and path relationships are computed by
     * components rather than error-prone string prefixes; this cannot automatically prove the reviewer's identity,
     * but it can reject directly using a candidate's own file as its policy source. The candidate name must also
     * equal the Runtime's actual parent directory name, so an old directory is not reused under a new identity. The
     * runtime-manifest digest is compared separately, and matching directory naming cannot be grounds for inventory
     * success. The external receipt may live next to the candidate because it is only material, not a bootstrap
     * authorization source. This placement restriction does not delete or move any input provided by the caller.
     */
    for (const tree of [dirname(runtime), gui]) {
        const path = relative(resolve(tree), resolve(expectedPath));
        if (path === "" || (!path.startsWith("..") && !isAbsolute(path)))
            throw new Error("DESKTOP_INDEPENDENT_EXPECTED_REQUIRED");
    }
    if (basename(dirname(runtime)) !== expected.candidate) throw new Error("DESKTOP_CANDIDATE_MISMATCH");
    /**
     * The receipt must bind the raw byte digest before matching target, source, and manifest item by item, and
     * extra production command evidence remains in the external material; a successful JSON parse, an existing
     * path, or self-reported committed status is not treated as complete release authenticity. Mac follows the
     * existing payload-receipt without rewriting historical admission fields. Windows/Linux use the same-shaped
     * contract as the original producer, and a Mac receipt cannot be relabeled for another platform to impersonate
     * real material. Every version field participates in the comparison, and a receipt and Runtime cannot mix two
     * candidates. This entry has no issuer configuration and no engine promotion or official release
     * authorization action.
     */
    const receiptBytes = await bounded(requirePresent(flags.get("--receipt")));
    if (
        !/^[0-9a-f]{64}$/.test(expected.runtimeReceiptSha256 ?? "") ||
        createHash("sha256").update(receiptBytes).digest("hex") !== expected.runtimeReceiptSha256
    )
        throw new Error("DESKTOP_RECEIPT_IDENTITY_MISMATCH");
    const receipt = JSON.parse(receiptBytes.toString("utf8"));
    if (
        receipt.target?.platform !== expected.platform ||
        receipt.target?.arch !== expected.arch ||
        receipt.target?.productVersion !== expected.productVersion ||
        receipt.target?.nodeVersion !== expected.trustedRuntime.nodeVersion ||
        receipt.target?.engineVersion !== expected.trustedRuntime.engineVersion ||
        receipt.source?.commit !== expected.sourceCommit ||
        receipt.runtimeManifestSha256 !== expected.trustedRuntime.manifestSha256
    )
        throw new Error("DESKTOP_RECEIPT_IDENTITY_MISMATCH");
    await verifyRuntime(runtime, expected);
    if ((await desktopInventory(gui)).sha256 !== expected.guiInventorySha256)
        throw new Error("DESKTOP_GUI_IDENTITY_MISMATCH");
    const output = resolve(requirePresent(flags.get("--output")));
    if ((await realpath(dirname(output))) !== dirname(output)) throw new Error("DESKTOP_OUTPUT_PATH_INVALID");
    await mkdir(output);
    /**
     * Available space raises the minimum budget based on the real manifest size and checks the output and
     * temporary file systems separately; a nominal archive size cannot be treated as an installation space
     * commitment. When insufficient, an explicit failure is kept and old candidates, shared caches, or user
     * profiles are never cleared to make room. Source material has already passed full manifest verification in
     * the previous step, and cumulative size does not trust unverified input. A four-times Runtime budget covers
     * the main cost of role copies, installer staging, and application dependency copies. Two GiB of extra space
     * leaves room for Electron, GUI, and tool staging, and actual acceptance must also record the peak. The output
     * directory is created exclusively, and an unknown old directory cannot be reused to hide a previous failure.
     */
    const runtimeManifest = JSON.parse((await bounded(join(runtime, "runtime-manifest.json"))).toString("utf8"));
    const runtimeBytes = runtimeManifest.files.reduce(
        (total: number, file: { sizeBytes: number }) => total + file.sizeBytes,
        0,
    );
    const reserve = BigInt(Math.max(12 * 1024 * 1024 * 1024, runtimeBytes * 4 + 2 * 1024 * 1024 * 1024));
    for (const path of [output, await realpath(tmpdir())]) {
        const disk = await statfs(path, { bigint: true });
        if (disk.bavail * disk.bsize < reserve) throw new Error("DESKTOP_PACKAGE_DISK_RESERVE_REQUIRED");
    }
    const temporary = await mkdtemp(join(await realpath(tmpdir()), "veriq-desktop-"));
    try {
        const appDirectory = join(temporary, "app"),
            runtimeDirectory = join(temporary, "runtime"),
            releaseFile = join(temporary, "desktop-release.json");
        await mkdir(appDirectory);
        /**
         * The temporary directory owned by this run carries only copies of real audited input, and after copying the
         * target location is re-verified rather than reusing the source directory result; all of the GUI's local
         * workers and resources enter the same inventory, while the Runtime keeps its original POSIX modes and
         * limited link layout. The Mac temporary root is realpath'ed first to prevent system /var or /tmp aliases
         * from breaking the strict link-free path contract. cp does not dereference the Runtime, and legitimate
         * Framework links must keep their original target. A full-tree check after copying detects changed files,
         * missing modes, or extra members, and a copy return alone cannot mean success. The temporary directory
         * differs from user output, and finally only cleans up what this mkdtemp owns.
         */
        await cp(gui, join(appDirectory, "out"), { recursive: true, dereference: false });
        await cp(runtime, runtimeDirectory, {
            recursive: true,
            dereference: false,
            preserveTimestamps: true,
        });
        await verifyRuntime(runtimeDirectory, expected);
        if ((await desktopInventory(join(appDirectory, "out"))).sha256 !== expected.guiInventorySha256)
            throw new Error("DESKTOP_GUI_IDENTITY_MISMATCH");
        /**
         * Third-party packages needed by the GUI main process reuse the verified Runtime's physical production
         * dependencies, and the builder is not allowed to resolve development workspace symlinks or install on its
         * own; @electron/fuses is already inlined by the existing Vite configuration, and GUI-only React resources
         * are also bundled into the local renderer. The root package.json only describes the application entry and
         * real dependency versions for Electron and carries no development scripts. The product LICENSE and NOTICE
         * are copied by the GUI stage and participate in the earlier digest, and the original text is retained after
         * packaging. The standalone Agent's execution root is not changed to ASAR; the background still works from
         * the original resources/runtime. Subsequent independent acceptance must check the dynamic resolution
         * closure, not just the number of dependency directories.
         */
        await cp(join(runtimeDirectory, "node_modules"), join(appDirectory, "node_modules"), {
            recursive: true,
            dereference: false,
        });
        await writeFile(
            join(appDirectory, "package.json"),
            JSON.stringify(
                {
                    name: "veriq",
                    productName: "VeriQ",
                    version: expected.productVersion,
                    description: "VeriQ desktop workspace",
                    author: "VeriQ contributors",
                    homepage: "https://github.com/baofengbaofeng/VeriQ",
                    license: "AGPL-3.0-only",
                    type: "module",
                    main: "out/main/index.js",
                    dependencies: await dependencies(runtimeDirectory),
                },
                null,
                4,
            ) + "\n",
        );
        const { runtimeReceiptSha256: _receipt, ...installedRelease } = expected;
        await writeFile(releaseFile, JSON.stringify(installedRelease, null, 4) + "\n");
        const config = desktopBuilderConfiguration({
            appDirectory,
            runtimeDirectory,
            releaseFile,
            outputDirectory: output,
            release,
            signing: {
                mode: release.signing.mode,
                ...(identity ? { identity } : {}),
                ...(installerIdentity ? { installerIdentity } : {}),
            },
        });
        /**
         * Every builder stage locates the Runtime resources inside the actual application and reuses the original
         * expected value; if the signing tool rewrites any Node, native, or Chrome byte it fails. This does not use
         * afterSign to regenerate the inventory and thereby automatically authorize changed files. The real Mac
         * technical package name is derived from the lowercase executableName as veriq.app, with the display name set
         * separately as VeriQ. The Windows and Linux resources locations follow the builder's standard layout.
         * signIgnore preserves the Runtime's own signature, and GUI fuses and main shell signing do not enter this
         * inventory. Real installation resources and the final archive must still be re-checked during target
         * acceptance, and the hook is not a formal pass report.
         */
        const checkPackaged = async (context: { appOutDir: string }) => {
            const resources =
                expected.platform === "darwin"
                    ? join(context.appOutDir, "veriq.app", "Contents/Resources")
                    : join(context.appOutDir, "resources");
            await verifyRuntime(join(resources, "runtime"), expected);
        };
        const platform =
            expected.platform === "darwin"
                ? Platform.MAC
                : expected.platform === "win32"
                  ? Platform.WINDOWS
                  : Platform.LINUX;
        /**
         * Unsigned mode must not use production credentials just because the build machine happens to set CSC_LINK,
         * so limited environment keys are saved first and explicitly cleared during the call; all modes disable
         * automatic certificate discovery, and only an identity already matched on the command line may participate
         * in signing. Passwords and certificate content never enter logs or result files. finally restores the
         * original environment values, so a failure does not pollute later cleanup steps in this process.
         * NATIVE_SIGNED retains the explicitly configured certificate storage capability, but this command does not
         * request or import certificates. The builder always uses publish=never, and completing the installer does
         * not start the publisher.
         */
        const signingNames = [
            "CSC_LINK",
            "WIN_CSC_LINK",
            "CSC_KEY_PASSWORD",
            "WIN_CSC_KEY_PASSWORD",
            "CSC_NAME",
            "CSC_IDENTITY_AUTO_DISCOVERY",
        ];
        const signingEnvironment = new Map(signingNames.map((name) => [name, process.env[name]]));
        if (release.signing.mode !== "NATIVE_SIGNED") for (const name of signingNames) delete process.env[name];
        process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
        let artifacts: string[];
        try {
            artifacts = await build({
                targets: platform.createTarget(undefined, expected.arch === "arm64" ? Arch.arm64 : Arch.x64),
                config: { ...config, afterPack: checkPackaged, afterSign: checkPackaged },
                publish: "never",
            });
        } finally {
            for (const [name, value] of signingEnvironment) {
                if (value === undefined) delete process.env[name];
                else process.env[name] = value;
            }
        }
        /**
         * The returned list must contain the current target's real installer, and every artifact must be a regular
         * file inside this output root before final digests are computed as streams; an empty directory, another
         * platform's extension, or a link pointing outside cannot produce a formally successful packaging result.
         * NSIS may have additional side artifacts, so the digest and size of every actually returned file are
         * retained. The output manifest describes only current bytes and does not treat the signing mode field as a
         * system signature verification conclusion. status is fixed as unverified, and tests, installation, trusted
         * source, and release permission cannot be derived from here. Unknown errors emit only a stable English
         * classification, avoiding leakage of private paths or raw signing tool messages.
         */
        const extension = expected.platform === "darwin" ? ".pkg" : expected.platform === "win32" ? ".exe" : ".deb";
        if (!artifacts.some((file) => file.endsWith(extension))) throw new Error("DESKTOP_INSTALLER_OUTPUT_MISSING");
        const files = [];
        for (const file of artifacts) {
            const path = relative(output, resolve(file));
            const info = await lstat(file);
            if (path.startsWith("..") || isAbsolute(path) || !info.isFile() || info.isSymbolicLink())
                throw new Error("DESKTOP_INSTALLER_OUTPUT_INVALID");
            const hash = createHash("sha256");
            for await (const bytes of createReadStream(file)) hash.update(bytes);
            files.push({
                name: basename(file),
                sizeBytes: (await lstat(file)).size,
                sha256: hash.digest("hex"),
            });
        }
        await writeFile(
            join(output, "desktop-package-result.json"),
            JSON.stringify(
                {
                    schemaVersion: 1,
                    status: "PACKAGED_UNVERIFIED",
                    candidate: expected.candidate,
                    sourceCommit: expected.sourceCommit,
                    platform: expected.platform,
                    arch: expected.arch,
                    signingMode: expected.signing.mode,
                    runtimeReceiptSha256: expected.runtimeReceiptSha256,
                    runtimeManifestSha256: expected.trustedRuntime.manifestSha256,
                    guiInventorySha256: expected.guiInventorySha256,
                    files,
                },
                null,
                4,
            ) + "\n",
        );
        process.stdout.write(JSON.stringify({ status: "PACKAGED_UNVERIFIED", output, artifacts: files.length }) + "\n");
    } finally {
        await rm(temporary, { recursive: true, force: true });
    }
}
main().catch((error: unknown) => {
    process.stderr.write(
        `VeriQ desktop packaging failed: ${
            error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : "DESKTOP_PACKAGE_FAILED"
        }\n`,
    );
    process.exitCode = 1;
});
