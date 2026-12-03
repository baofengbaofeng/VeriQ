import { randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { mkdir, mkdtemp, lstat, realpath } from "node:fs/promises";
import { canonicalBytes } from "@veriq/contracts";
import { ArchiveTransaction } from "./runtime-payload-transaction.ts";
import { withEntryInputViews, type EntryInputOptions } from "./runtime-payload-entries.ts";
import { withDependencyInputViews, type DependencyInputOptions } from "./runtime-payload-dependencies.ts";
import { stageMacRuntimePayload, type PayloadResult } from "./runtime-payload-stage.ts";
import { prepareMacNodeBootstrap } from "./runtime-node-bootstrap.ts";
import { checked, schemas } from "./runtime-payload-receipts.ts";
import { InputReader, sha, limits } from "./runtime-payload-tree.ts";
import type { Recipe, BoundTree, ExpectedPayloadInputs, SourceBindingV1, Ref } from "./runtime-payload-inputs.ts";
import { admitReleaseRoot, copyReleaseFile, mergeReleaseView, writeReleaseJson } from "./runtime-release-files.ts";
import {
    produceMacNativeTree,
    produceMacEngineTree,
    runtimeBuildHeader,
    type RuntimeBuildContext,
} from "./runtime-release-builds.ts";

/**
 * The five-tree production job receives only independent source material, real tool paths, and
 * the original asset recipe; the original recipe contains neither the not-yet-produced five trees
 * nor Expected. The outer layer must separately review the recipe produced this run and cannot
 * automatically upgrade a new digest to trusted Expected. seedRoot holds the original Node/Chrome
 * archives, tools, and source evidence; sourceRoot is an exclusive source working view with frozen
 * dependencies and real build tools. workParent must lie outside the source root and be exclusively
 * owned by the caller, and the build script's own native output and engineOutput remain inside the
 * explicit source work scope.
 */
export type MacRuntimeProductionJob = Readonly<{
    sourceRoot: string;
    seedRoot: string;
    workParent: string;
    candidateName: string;
    recipe: Omit<Recipe, "entries" | "execution" | "dependencies" | "native" | "engine">;
    hostBuild: Omit<EntryInputOptions["hostBuild"], "run"> &
        Readonly<{
            pnpmCli: string;
            pnpmStore: string;
            headerCache: string;
            engineOutput: string;
        }>;
    targetNode: DependencyInputOptions["targetNode"];
    nodeBootstrapAssets?: Ref;
    nativeSigning?: RuntimeBuildContext["nativeSigning"];
}>;

/**
 * The output description points only at the real five-tree material, the recipe raw bytes, and each
 * producer's cleanup settlement, and its state explicitly remains awaiting independent review. It
 * contains no Expected document, ready, signature, or installation-complete field and cannot
 * directly serve as the desktop's trustedRuntime.
 * Failure retains this run's exclusive root; existing SDD evidence and other candidate directories
 * are neither overwritten nor cleaned up.
 */
export type RuntimeProductionResult = Readonly<{
    kind: "MAC_RUNTIME_INPUTS_PRODUCED";
    inputRoot: string;
    recipe: Ref;
    workDirectory: string;
    producerTransactionsCleanup: "CONFIRMED";
    status: "AWAITING_INDEPENDENT_EXPECTED";
}>;

/**
 * Source material is read from the independent binding and re-verified before and after the whole
 * production window, and every source copy keeps its original relative path. This function never
 * walks node_modules or .git in the source root and never interprets a Git commit declaration as
 * obtained release-source approval.
 * Identical source shared across trees is copied once, and if seedRoot initially already has a
 * copy, the merge verifies exact byte equality instead of overwriting it.
 */
async function sourceSnapshot(
    sourceRoot: string,
    inputRoot: string,
    source: SourceBindingV1,
): Promise<() => Promise<void>> {
    const reader = new InputReader(sourceRoot, undefined, []);
    await reader.initialize();
    for (const ref of source.files) {
        await reader.ref(ref, false, limits.file, false);
        const existing = await lstat(join(inputRoot, ref.path)).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return null;
        });
        if (!existing) await copyReleaseFile(join(sourceRoot, ref.path), inputRoot, ref.path, ref, 0o644);
        else {
            const duplicate = new InputReader(inputRoot, undefined, []);
            await duplicate.initialize();
            await duplicate.ref(ref, false, limits.file, false);
            await duplicate.finish();
        }
    }
    return async () => {
        for (const ref of source.files) await reader.ref(ref, false, limits.file, false);
        await reader.finish();
    };
}

/**
 * Each producer has its own transaction and its own empty build root, and the callback copies only
 * a read-only view into the caller's third intake root. Only after it returns completely and
 * finishes its own reader finalization may a later producer continue modifying that intake, keeping
 * D04's live view from being polluted by its own writes. Real processes run through the
 * caller-provided existing bounded manager; command observation cannot be replaced by a
 * prefabricated receipt, and build output is not read after an unknown close. This function only
 * produces material and never calls stage, so timestamps and real build evidence are not hidden by
 * circular trust in a self-derived Expected.
 */
export async function produceMacRuntimeInputs(
    jobInput: MacRuntimeProductionJob,
    run: RuntimeBuildContext["run"],
): Promise<RuntimeProductionResult> {
    const job = structuredClone(jobInput);
    if (
        job.recipe.target.platform !== "darwin" ||
        process.platform !== "darwin" ||
        process.arch !== job.recipe.target.arch
    )
        throw new Error("RUNTIME_PRODUCTION_HOST_TARGET_MISMATCH");
    const nodeTool = job.recipe.tools.find((tool) => tool.name === "node");
    if (
        !nodeTool ||
        nodeTool.artifactSha256 !== job.targetNode.artifactSha256 ||
        job.targetNode.version !== job.recipe.target.nodeVersion
    )
        throw new Error("RUNTIME_TARGET_NODE_TOOL_IDENTITY_MISMATCH");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(job.candidateName)) throw new Error("RUNTIME_CANDIDATE_NAME_INVALID");
    for (const path of [
        job.sourceRoot,
        job.seedRoot,
        job.workParent,
        job.hostBuild.executable,
        job.hostBuild.viteCli,
        job.hostBuild.pnpmCli,
        job.hostBuild.pnpmStore,
        job.hostBuild.headerCache,
        job.hostBuild.engineOutput,
        job.targetNode.executable,
    ]) {
        if (!isAbsolute(path)) throw new Error("RUNTIME_ABSOLUTE_PATH_REQUIRED");
    }
    for (const root of [job.sourceRoot, job.seedRoot, job.workParent]) await admitReleaseRoot(root);
    for (const root of [job.sourceRoot, job.seedRoot]) {
        const a = resolve(root),
            b = resolve(job.workParent);
        if (a === b || a.startsWith(b + "/") || b.startsWith(a + "/")) throw new Error("RUNTIME_WORK_ROOT_OVERLAP");
    }
    if (
        resolve(job.hostBuild.executable) !== (await realpath(process.execPath)) ||
        process.versions.node !== job.recipe.target.nodeVersion
    )
        throw new Error("RUNTIME_BUILD_NODE_IDENTITY_MISMATCH");
    const seed = new InputReader(job.seedRoot, undefined, []);
    await seed.initialize();
    const sourceBytes = await seed.ref(job.recipe.source.binding, true);
    const source: SourceBindingV1 = checked(JSON.parse(sourceBytes.toString()), schemas.source);
    if (source.commit !== job.recipe.source.commit || sha(canonicalBytes(source)) !== job.recipe.source.binding.sha256)
        throw new Error("RUNTIME_SOURCE_BINDING_MISMATCH");
    const owned = await mkdtemp(join(job.workParent, `.veriq-runtime-${job.candidateName}-`));
    const inputRoot = join(owned, "input"),
        transactions = join(owned, "transactions"),
        entryBuild = join(owned, "entry-build"),
        dependencyBuild = join(owned, "dependency-build"),
        dependencySnapshot = join(owned, "dependency-snapshot");
    for (const root of [inputRoot, transactions, entryBuild, dependencyBuild, dependencySnapshot])
        await mkdir(root, { mode: 0o700 });
    await mergeReleaseView(job.seedRoot, inputRoot);
    const finishSource = await sourceSnapshot(job.sourceRoot, inputRoot, source);
    const context: RuntimeBuildContext = {
        sourceRoot: job.sourceRoot,
        inputRoot,
        source,
        sourceBindingSha256: job.recipe.source.binding.sha256,
        target: job.recipe.target,
        executable: job.hostBuild.executable,
        headerCache: job.hostBuild.headerCache,
        engineOutput: job.hostBuild.engineOutput,
        timeoutMs: job.hostBuild.timeoutMs,
        run,
        ...(job.nativeSigning ? { nativeSigning: job.nativeSigning } : {}),
    };
    // The Node/npm bootstrap consumes the outer independent asset input separately and preserves the
    // original UNREVIEWED_SOURCE and pending states; the raw tree extraction result never impersonates
    // an executable layout. The official stage later still re-consumes the original archive and the
    // independent receipt.
    if (job.nodeBootstrapAssets) {
        const assets = await seed.ref(job.nodeBootstrapAssets, true);
        const bootstrapParent = join(owned, "bootstrap");
        await mkdir(bootstrapParent, { mode: 0o700 });
        const bootstrap = await prepareMacNodeBootstrap(assets, {
            inputRoot: job.seedRoot,
            outputParent: bootstrapParent,
            candidateName: "node-source",
        });
        if (bootstrap.cleanup !== "CONFIRMED") throw new Error("RUNTIME_BOOTSTRAP_CLEANUP_INCOMPLETE");
        await writeReleaseJson(inputRoot, "release-evidence/node-bootstrap-result.json", bootstrap);
    }
    let entryTrees: Readonly<{ entries: BoundTree; execution: BoundTree }> | undefined;
    const entryWork = new ArchiveTransaction(job.sourceRoot, transactions, `entry-${randomUUID()}`, undefined, "work");
    await entryWork.initialize();
    await withEntryInputViews(
        entryWork,
        {
            source,
            entries: runtimeBuildHeader(
                context,
                "runtime/scripts/runtime-payload-entries.ts",
                "runtime/runtime.vite.config.mjs",
                ["node", "vite"],
            ),
            execution: runtimeBuildHeader(
                context,
                "runtime/scripts/runtime-payload-entries.ts",
                "runtime/scripts/runtime-payload-entries.ts",
                ["node"],
            ),
            buildRoot: entryBuild,
            hostBuild: { ...job.hostBuild, run },
        },
        async (root, trees) => {
            await mergeReleaseView(root, inputRoot);
            entryTrees = structuredClone(trees);
        },
    );
    if (!entryTrees || (await entryWork.cleanup()) !== "CONFIRMED")
        throw new Error("RUNTIME_ENTRY_LIFETIME_UNCONFIRMED");
    const settledEntries = entryTrees as Readonly<{ entries: BoundTree; execution: BoundTree }>;
    let dependencyTrees: Readonly<{ dependencies: BoundTree }> | undefined;
    const dependencyWork = new ArchiveTransaction(
        job.sourceRoot,
        transactions,
        `dependency-${randomUUID()}`,
        undefined,
        "work",
    );
    await dependencyWork.initialize();
    await withDependencyInputViews(
        dependencyWork,
        {
            source,
            dependencies: runtimeBuildHeader(
                context,
                "runtime/scripts/runtime-payload-dependencies.ts",
                "pnpm-workspace.yaml",
                ["node", "pnpm"],
            ),
            buildRoot: dependencyBuild,
            consumers: { inputRoot, ...settledEntries },
            hostBuild: {
                executable: job.hostBuild.executable,
                pnpmCli: job.hostBuild.pnpmCli,
                pnpmStore: job.hostBuild.pnpmStore,
                timeoutMs: job.hostBuild.timeoutMs,
                run,
            },
            targetNode: job.targetNode,
        },
        async (root, trees) => {
            // The dependency producer still holds the consumers reader, so the callback phase may only
            // write to another snapshot; only after its finalization completes may dependency and
            // generated-source evidence be merged into the third intake root.
            await mergeReleaseView(root, dependencySnapshot, true);
            dependencyTrees = structuredClone(trees);
        },
    );
    if (!dependencyTrees || (await dependencyWork.cleanup()) !== "CONFIRMED")
        throw new Error("RUNTIME_DEPENDENCY_LIFETIME_UNCONFIRMED");
    const settledDependencies = dependencyTrees as Readonly<{ dependencies: BoundTree }>;
    await mergeReleaseView(dependencySnapshot, inputRoot, true);
    const native = await produceMacNativeTree(context),
        engine = await produceMacEngineTree(context);
    await finishSource();
    await seed.finish();
    const recipe = checked<Recipe>(
        { ...job.recipe, ...settledEntries, ...settledDependencies, native, engine },
        schemas.recipe,
    );
    const recipeRef = await writeReleaseJson(inputRoot, "runtime-inputs.json", recipe);
    await writeReleaseJson(inputRoot, "release-evidence/source-delivery.json", {
        kind: "RUNTIME_SOURCE_DELIVERY",
        recipe: recipeRef,
        target: recipe.target,
        status: "AWAITING_INDEPENDENT_EXPECTED",
        source: recipe.source,
        workDirectory: owned,
        boundary:
            "Actual production commands completed; no candidate execution, release promotion, signing or readiness c" +
            "laim.",
    });
    return {
        kind: "MAC_RUNTIME_INPUTS_PRODUCED",
        inputRoot,
        recipe: recipeRef,
        workDirectory: owned,
        producerTransactionsCleanup: "CONFIRMED",
        status: "AWAITING_INDEPENDENT_EXPECTED",
    };
}

/**
 * The independent stage invocation receives only the Expected supplied by the reviewer and
 * delegates directly to the existing five-tree verifier, generating or correcting no trusted
 * value. The output preserves the original cleanup state, and callers cannot mark a candidate that
 * committed successfully but has unknown finalization as releasable.
 * Keeping production input separate from stage lets the reviewer approve the exact recipe digest
 * after all real command evidence exists, preventing the producer from also acting as release
 * approver.
 */
export async function stageProducedMacRuntime(
    recipe: Uint8Array,
    expected: ExpectedPayloadInputs,
    inputRoot: string,
    outputParent: string,
    candidateName: string,
): Promise<PayloadResult> {
    return stageMacRuntimePayload(recipe, expected, { inputRoot, outputParent, candidateName });
}
