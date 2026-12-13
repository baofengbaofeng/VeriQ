import { requirePresent } from "@veriq/contracts/required";
import { join } from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { canonicalBytes, validateSchema } from "@veriq/contracts";
import type { HostBuildInvocation, HostBuildObservation } from "./runtime-payload-entries.ts";
import type {
    SourceBindingV1,
    Build,
    BoundTree,
    Ref,
    NativeOutput,
    NativeReceipt,
    EngineReceipt,
    Target,
} from "./runtime-payload-inputs.ts";
import { InputReader, decode, sha, limits } from "./runtime-payload-tree.ts";
import { checked, schemas } from "./runtime-payload-receipts.ts";
import {
    copyReleaseFile,
    inventoryReleaseTree,
    releaseDirectory,
    writeReleaseJson,
    writeReleaseBytes,
    releaseFileIdentity,
} from "./runtime-release-files.ts";

/**
 * The build context explicitly separates the source root, the exclusive evidence root, and the
 * actual host Node, and real commands go through the existing bounded manager. There is no field
 * for injecting a success receipt or prefabricated binary, and on an unknown close this run's root
 * is always retained for later manual handling.
 * target's Darwin type is used only by the legacy Mac recipe; cross-platform builds use a separate
 * command entry, and a platform string cannot be rewritten to impersonate the same receipt.
 */
export type RuntimeBuildContext = Readonly<{
    sourceRoot: string;
    inputRoot: string;
    source: SourceBindingV1;
    sourceBindingSha256: string;
    target: Target;
    executable: string;
    headerCache: string;
    engineOutput: string;
    timeoutMs: number;
    run: (invocation: HostBuildInvocation) => Promise<HostBuildObservation>;
    /**
     * Optional signing applies only to this run's two newly built official native outputs, with the
     * operator explicitly choosing the identity, source-bound entitlements, and timestamp policy.
     * Signing happens before the final inventory and receipt digest, and the original Node/Chrome
     * archives are never re-signed or rewritten. The actual signer tool identity and each command
     * enter the opaque commandEvidence separately; the existing public Tool enum keeps its original
     * build-tool meaning, and signing does not automatically promote candidate status.
     */
    nativeSigning?: Readonly<{
        identity: string;
        entitlements?: Ref;
        timestamp?: "secure" | "none";
    }>;
}>;

/**
 * Command settlement records start and end, host identity, and all original bounded output at the
 * real call boundary, rejecting every incomplete close, signal, timeout, or truncation. This
 * function proves only observation of the direct child process and does not claim that arbitrary
 * compilation descendants were cleaned up.
 * stdout and stderr form separate evidence references; JSON never turns a Buffer into a
 * semantically lost number array and never interprets a command log as a release-pass conclusion.
 */
export async function observeRuntimeCommand(
    context: Pick<RuntimeBuildContext, "inputRoot" | "run" | "timeoutMs">,
    name: string,
    executable: string,
    args: readonly string[],
    cwd: string,
): Promise<{ evidence: Ref; stdout: string }> {
    const invocation = { executable, args: [...args], cwd, timeoutMs: context.timeoutMs };
    const started = new Date().toISOString();
    const result = await context.run(invocation);
    const finished = new Date().toISOString();
    const success =
        result.closeConfirmed === true &&
        result.admitted === true &&
        result.exit === 0 &&
        result.signal === null &&
        result.error === null &&
        !result.timedOut &&
        !result.truncated;
    const bounded =
        Buffer.isBuffer(result.stdout) &&
        Buffer.isBuffer(result.stderr) &&
        result.stdout.length <= 65536 &&
        result.stderr.length <= limits.json;
    // Failed observation must also leave facts instead of generating a successful domain receipt;
    // on an unknown close it writes only to the independent evidence root and never walks a build
    // root that the child may still be writing.
    const stdout = bounded
        ? await writeReleaseBytes(context.inputRoot, `release-evidence/${name}.stdout`, result.stdout)
        : null;
    const stderr = bounded
        ? await writeReleaseBytes(context.inputRoot, `release-evidence/${name}.stderr`, result.stderr)
        : null;
    const evidence = await writeReleaseJson(context.inputRoot, `release-evidence/${name}.json`, {
        operation: "BOUNDED_BUILD_COMMAND",
        invocation,
        started,
        finished,
        host: { platform: process.platform, arch: process.arch, node: process.versions.node },
        observation: { ...result, stdout, stderr },
    });
    if (!success || !bounded || !Number.isSafeInteger(result.pid) || requirePresent(result.pid) <= 0)
        throw new Error(result.closeConfirmed ? "RUNTIME_BUILD_COMMAND_FAILED" : "RUNTIME_BUILD_CLOSE_UNCONFIRMED");
    return { evidence, stdout: result.stdout.toString("utf8") };
}

/**
 * The Build header references only the real producers and configuration files already present in
 * the independent source binding, and the lock digest likewise comes from the original binding. If
 * any required file is missing it rejects immediately and never auto-writes a source document to
 * suit this run's artifacts.
 * commandEvidence is added separately after the real action completes, preventing an unexecuted
 * plan from impersonating a run receipt.
 */
export function runtimeBuildHeader(
    context: RuntimeBuildContext,
    producer: string,
    config: string,
    toolNames: Build["toolNames"],
): Omit<Build, "commandEvidence"> {
    const find = (path: string) => {
        const ref = context.source.files.find((file) => file.path === path);
        if (!ref) throw new Error("RUNTIME_SOURCE_BINDING_MISSING");
        return ref;
    };
    return {
        commit: context.source.commit,
        sourceBindingSha256: context.sourceBindingSha256,
        pnpmLockSha256: find("pnpm-lock.yaml").sha256,
        target: { platform: "darwin", arch: context.target.arch },
        producer: find(producer),
        config: find(config),
        toolNames,
    };
}

/**
 * The Mac official native artifacts reuse the existing two build scripts, then use system lipo and
 * otool to check this run's real file architectures and minimum-system declarations; the SDK path
 * and version come from real xcrun, and test switches, fault macros, and test binaries never enter
 * the command arguments.
 * node-gyp uses the cache explicitly provided by the caller, while preparing the production
 * script's own tools and headers remains the responsibility of the later controlled build
 * environment.
 * This function executes no addon, Keychain helper, or any real credential operation; static build
 * evidence does not represent business-capability acceptance.
 */
export async function produceMacNativeTree(context: RuntimeBuildContext): Promise<BoundTree> {
    if (process.platform !== "darwin" || process.arch !== context.target.arch)
        throw new Error("RUNTIME_NATIVE_HOST_TARGET_MISMATCH");
    const command = (name: string, executable: string, args: readonly string[]) =>
        observeRuntimeCommand(context, name, executable, args, context.sourceRoot);
    const signing = context.nativeSigning ? structuredClone(context.nativeSigning) : undefined;
    if (
        signing &&
        (typeof signing.identity !== "string" ||
            !signing.identity.trim() ||
            signing.identity.length > 1024 ||
            // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters and DEL path input
            /[\x00-\x1f\x7f]/.test(signing.identity) ||
            (signing.timestamp !== undefined && !["secure", "none"].includes(signing.timestamp)))
    )
        throw new Error("RUNTIME_NATIVE_SIGNING_ARGUMENT_INVALID");
    if (
        signing?.entitlements &&
        !context.source.files.some(
            (file) =>
                file.path === requirePresent(signing.entitlements).path &&
                file.sizeBytes === requirePresent(signing.entitlements).sizeBytes &&
                file.sha256 === requirePresent(signing.entitlements).sha256,
        )
    )
        throw new Error("RUNTIME_NATIVE_ENTITLEMENTS_UNBOUND");
    const signer = signing ? await releaseFileIdentity(await realpath("/usr/bin/codesign")) : undefined;
    const signingCommands: Ref[] = [];
    const addon = await command("native-addon-build", context.executable, [
        join(context.sourceRoot, "runtime/scripts/build-darwin.mjs"),
        context.headerCache,
    ]);
    const vault = await command("native-vault-build", context.executable, [
        join(context.sourceRoot, "runtime/scripts/build-vault-darwin.mjs"),
    ]);
    await copyReleaseFile(
        join(context.sourceRoot, "runtime/build/vault-darwin/build-facts.json"),
        context.inputRoot,
        "release-evidence/native-vault-build-facts.json",
        undefined,
        0o644,
    );
    const sdkPath = (await command("native-sdk-path", "/usr/bin/xcrun", ["--show-sdk-path"])).stdout.trim();
    const sdkVersion = (await command("native-sdk-version", "/usr/bin/xcrun", ["--show-sdk-version"])).stdout.trim();
    if (!/^\d+(?:\.\d+){0,2}$/.test(sdkVersion) || !sdkPath.startsWith("/") || /[\r\n]/.test(sdkPath))
        throw new Error("RUNTIME_SDK_IDENTITY_INVALID");
    const settings = new InputReader(await realpath(sdkPath), undefined, []);
    await settings.initialize();
    const settingsBytes = await settings.input("SDKSettings.json");
    await settings.finish();
    const settingsEvidence = await writeReleaseJson(context.inputRoot, "release-evidence/native-sdk-settings.json", {
        sdkPath,
        sdkVersion,
        settingsSha256: sha(settingsBytes),
        settings: decode(settingsBytes),
    });
    await releaseDirectory(context.inputRoot, "native");
    const outputs: NativeOutput[] = [];
    for (const item of [
        {
            path: "veriq_private_files.node" as const,
            source: "runtime/build/darwin/veriq_private_files.node",
            targetName: "veriq_private_files" as const,
            defines: ["NAPI_CPP_EXCEPTIONS", "NAPI_VERSION=9"],
            sourceFiles: ["runtime/native/darwin/addon.cc", "runtime/native/darwin/private-files.h"],
        },
        {
            path: "vault/veriq_agent" as const,
            source: "runtime/build/vault-darwin/veriq_agent",
            targetName: "veriq_agent" as const,
            defines: [],
            sourceFiles: ["runtime/native/vault/darwin-vault.mm", "runtime/native/vault/darwin-acl.hpp"],
        },
    ]) {
        const original = join(context.sourceRoot, item.source);
        let unsigned: Ref | undefined;
        if (signing && signer) {
            unsigned = await releaseFileIdentity(original);
            const args = [
                "--force",
                "--sign",
                signing.identity,
                "--options",
                "runtime",
                signing.timestamp === "none" ? "--timestamp=none" : "--timestamp",
                ...(signing.entitlements
                    ? ["--entitlements", join(context.sourceRoot, signing.entitlements.path)]
                    : []),
                original,
            ];
            signingCommands.push((await command(`native-${item.targetName}-sign`, signer.path, args)).evidence);
            signingCommands.push(
                (
                    await command(`native-${item.targetName}-signature-verify`, signer.path, [
                        "--verify",
                        "--strict",
                        "--verbose=2",
                        original,
                    ])
                ).evidence,
            );
            signingCommands.push(
                (
                    await command(`native-${item.targetName}-signature-display`, signer.path, [
                        "--display",
                        "--verbose=4",
                        original,
                    ])
                ).evidence,
            );
        }
        const arch = await command(`native-${item.targetName}-arch`, "/usr/bin/lipo", ["-archs", original]);
        const load = await command(`native-${item.targetName}-load`, "/usr/bin/otool", ["-l", original]);
        const links = await command(`native-${item.targetName}-links`, "/usr/bin/otool", ["-L", original]);
        const architecture = context.target.arch === "arm64" ? "arm64" : "x86_64";
        if (arch.stdout.trim() !== architecture || !/\bminos 15\.0(?:\.0)?\b/.test(load.stdout))
            throw new Error("RUNTIME_NATIVE_BINARY_IDENTITY_MISMATCH");
        const fact = await copyReleaseFile(
            original,
            join(context.inputRoot, "native"),
            item.path,
            undefined,
            item.targetName === "veriq_agent" ? 0o755 : 0o644,
        );
        const inspectionEvidence = await writeReleaseJson(
            context.inputRoot,
            `release-evidence/native-${item.targetName}-inspection.json`,
            {
                architecture,
                minimumOs: "15.0",
                sha256: fact.sha256,
                commands: [arch.evidence, load.evidence, links.evidence],
                ...(unsigned ? { unsignedBuildOutput: unsigned, signingRequested: true } : {}),
            },
        );
        outputs.push({
            path: item.path,
            targetName: item.targetName,
            defines: item.defines,
            sourceFiles: item.sourceFiles.map((path) => {
                const ref = context.source.files.find((file) => file.path === path);
                if (!ref) throw new Error("RUNTIME_NATIVE_SOURCE_MISSING");
                return ref;
            }),
            sha256: fact.sha256,
            architecture,
            minimumOs: "15.0",
            sdk: { version: sdkVersion, settingsEvidence },
            inspectionEvidence,
        });
    }
    const inventory = await inventoryReleaseTree(join(context.inputRoot, "native"), "native");
    const inventoryRef = await writeReleaseJson(context.inputRoot, "release-evidence/native-inventory.json", inventory);
    const signerAfter = signer ? await releaseFileIdentity(signer.path) : undefined;
    if (signer && (signerAfter?.sha256 !== signer.sha256 || signerAfter.sizeBytes !== signer.sizeBytes))
        throw new Error("RUNTIME_NATIVE_SIGNER_CHANGED");
    const commandEvidence = await writeReleaseJson(context.inputRoot, "release-evidence/native-build.json", {
        operation: "NATIVE_PRODUCTION_BUILD",
        commands: [addon.evidence, vault.evidence],
        outputs,
        signing: signing
            ? {
                  requested: true,
                  identity: signing.identity,
                  entitlements: signing.entitlements ?? null,
                  timestamp: signing.timestamp ?? "secure",
                  signerBefore: signer,
                  signerAfter,
                  commands: signingCommands,
              }
            : { requested: false },
    });
    const receipt: NativeReceipt = checked(
        {
            schemaVersion: 1,
            kind: "NATIVE_PRODUCTION_BUILD",
            build: {
                ...runtimeBuildHeader(
                    context,
                    "runtime/scripts/build-darwin.mjs",
                    "runtime/native/darwin/binding.gyp",
                    ["node", "node-gyp", "clang"],
                ),
                commandEvidence,
            },
            treeInventorySha256: inventoryRef.sha256,
            outputs,
        },
        schemas.native,
    );
    return {
        root: "native",
        inventory: inventoryRef,
        buildReceipt: await writeReleaseJson(context.inputRoot, "release-evidence/native-receipt.json", receipt),
    };
}

/**
 * Engine material must be genuinely generated by the existing production compiler rather than
 * accepting an externally filled ENGINE_PAYLOAD receipt; an existing output path refuses
 * overwriting, and the original inventory uses the existing Schema and separately verifies the
 * unique target entry and all real files.
 * The compiler includes the original TS source, JS compiled from the SDK and contracts, offline
 * vendor packages, and the frozen npm lock, with version and integrity decided by the original
 * producer.
 * candidate has no issuer or promotion entry; ApprovedEngineInventoryV1 is an existing document
 * format name, not an approval conclusion obtained this run.
 */
export async function produceMacEngineTree(context: RuntimeBuildContext): Promise<BoundTree> {
    const existing = await lstat(context.engineOutput).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
    });
    if (existing) throw new Error("RUNTIME_ENGINE_OUTPUT_EXISTS");
    const command = await observeRuntimeCommand(
        context,
        "engine-build",
        context.executable,
        [join(context.sourceRoot, "scripts/build_engine.mts"), context.target.engineVersion, context.engineOutput],
        context.sourceRoot,
    );
    const original = await inventoryReleaseTree(context.engineOutput, "engine");
    await releaseDirectory(context.inputRoot, "engine");
    for (const file of original.files)
        await copyReleaseFile(
            join(context.engineOutput, file.path),
            join(context.inputRoot, "engine"),
            file.path,
            file,
            0o644,
        );
    const inventory = await inventoryReleaseTree(join(context.inputRoot, "engine"), "engine");
    const reader = new InputReader(join(context.inputRoot, "engine"), undefined, []);
    await reader.initialize();
    const raw = await reader.input("inventory.json");
    const document = decode(raw) as {
        engines: Array<{
            engineVersion: string;
            compilerVersion: string;
            runnerSdkVersion: string;
            files: Ref[];
            dependencies: EngineReceipt["dependencies"];
        }>;
    };
    if (validateSchema("ApprovedEngineInventoryV1", document).length)
        throw new Error("RUNTIME_ENGINE_INVENTORY_INVALID");
    const matches = document.engines.filter((entry) => entry.engineVersion === context.target.engineVersion);
    if (matches.length !== 1) throw new Error("RUNTIME_ENGINE_VERSION_MISMATCH");
    const entry = requirePresent(matches[0]);
    for (const file of entry.files) await reader.ref(file, false, limits.file, false);
    await reader.finish();
    const inventoryRef = await writeReleaseJson(context.inputRoot, "release-evidence/engine-inventory.json", inventory);
    const receipt: EngineReceipt = checked(
        {
            schemaVersion: 1,
            kind: "ENGINE_PAYLOAD",
            build: {
                ...runtimeBuildHeader(context, "scripts/build_engine.mts", "scripts/build_engine.mts", [
                    "node",
                    "pnpm",
                ]),
                commandEvidence: command.evidence,
            },
            treeInventorySha256: inventoryRef.sha256,
            engineVersion: entry.engineVersion,
            compilerVersion: entry.compilerVersion,
            runnerSdkVersion: entry.runnerSdkVersion,
            inventory: { path: "inventory.json", sizeBytes: raw.length, sha256: sha(raw) },
            entrySha256: sha(canonicalBytes(entry)),
            files: entry.files,
            dependencies: entry.dependencies,
        },
        schemas.engine,
    );
    return {
        root: "engine",
        inventory: inventoryRef,
        buildReceipt: await writeReleaseJson(context.inputRoot, "release-evidence/engine-receipt.json", receipt),
    };
}
