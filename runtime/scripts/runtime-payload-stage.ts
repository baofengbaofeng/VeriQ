import { requirePresent } from "@veriq/contracts/required";
import { trackZipClosure, closeUntransferredZipFd } from "./runtime-payload-zip.ts";
import { createHash, randomUUID } from "node:crypto";
import { constants, open as openFd, fstat, createReadStream } from "node:fs";
import { join, dirname } from "node:path";
import { finished } from "node:stream/promises";
import { fromFdPromise, type Entry, type ZipFile } from "yauzl";
import { canonicalBytes } from "@veriq/contracts";
import {
    RuntimePayloadError,
    admitRuntimePayloadInputs,
    verifyRuntimePayloadInputs,
    type ExpectedPayloadInputs,
    type Cleanup,
    type Ref,
    type FileFact,
    type InputInspection,
} from "./runtime-payload-inputs.ts";
import {
    intakeRuntimeArchives,
    type StageOptions,
    type IntakeResult,
    type ArchiveMember,
} from "./runtime-payload-archive.ts";
import { ArchiveTransaction, controlledIoFailure } from "./runtime-payload-transaction.ts";
import { freeze, limits, paths, relative, sha } from "./runtime-payload-tree.ts";
import { projectNpm, copyPayloadFile, npmLinkSource, safeMode, once } from "./runtime-payload-npm.ts";
import { bindGeneratorSources } from "./runtime-payload-generation.ts";
import { renderBinShim, BIN_SHIM_TEMPLATE } from "./runtime-payload-bins.ts";
import { manifestBytes, type Origin, type OutputFact, type PayloadReceipt } from "./runtime-payload-manifest.ts";
import {
    verifyMacRuntimeManifestV2,
    MacRuntimeManifestError,
    type MacRuntimeStaticInventory,
} from "../src/distribution/manifest-v2.ts";

/**
 * The candidate result contains only the D3a inventory actually completed at the final path and the
 * external receipt digest, and every nested fact is deeply frozen before return. A commit whose lock
 * or work-directory finalization is unconfirmed still explicitly reports INCOMPLETE; committed
 * cannot be rewritten and the candidate cannot be deleted to falsely claim a rollback.
 */
export type PayloadResult = Readonly<{
    kind: "MAC_RUNTIME_PAYLOAD_CANDIDATE";
    candidateDirectory: string;
    runtimeDirectory: string;
    receiptSha256: string;
    inventory: MacRuntimeStaticInventory;
    committed: true;
    cleanup: Cleanup;
}>;

type Copy = { fact: OutputFact; root: string; source: Ref };
const rootPackage = Buffer.from('{"private":true,"type":"module"}\n');

/**
 * All Refs actually copied to the out-of-package input-evidence share a fixed sixty-four MiB total,
 * and the original recipe, independent expected, and this intake receipt are each counted. This
 * check verifies numeric budgets only and does not impersonate source or file-authenticity
 * verification; the remaining-disk write plan is handled separately.
 */
export function assertPayloadEvidenceBudget(receipts: readonly Ref[]): void {
    let total = 0;
    for (const receipt of receipts) {
        if (!Number.isSafeInteger(receipt.sizeBytes) || receipt.sizeBytes < 0)
            throw new RuntimePayloadError("PAYLOAD_LIMIT");
        total += receipt.sizeBytes;
        if (!Number.isSafeInteger(total) || total > limits.evidence) throw new RuntimePayloadError("PAYLOAD_LIMIT");
    }
}

/**
 * Before the first wait, the complete stage privately copies the recipe and independent policy and
 * snapshots all options, then genuinely re-verifies the five trees and this run's archive intake.
 * The final Runtime is generated only from independent copies of verified sources and fixed
 * templates; an unknown subtransaction state retains the parent directory and is not overwritten by
 * outer cleanup.
 */
export async function stageMacRuntimePayload(
    bytes: Uint8Array,
    expected: ExpectedPayloadInputs,
    options: StageOptions,
): Promise<Readonly<PayloadResult>> {
    const admitted = admitRuntimePayloadInputs(bytes, expected);
    const inputRoot = options?.inputRoot,
        outputParent = options?.outputParent,
        candidateName = options?.candidateName,
        signal = options?.signal;
    if (
        typeof inputRoot !== "string" ||
        typeof outputParent !== "string" ||
        typeof candidateName !== "string" ||
        (signal !== undefined && !(signal instanceof AbortSignal))
    )
        throw new RuntimePayloadError("PAYLOAD_INPUT_INVALID");
    const work = new ArchiveTransaction(inputRoot, outputParent, `s-work-${randomUUID()}`, signal, "work");
    const final = new ArchiveTransaction(inputRoot, outputParent, candidateName, signal, "runtime");
    let verified = false,
        workCleanup: Cleanup = "NOT_NEEDED";
    try {
        const report = await verifyRuntimePayloadInputs(admitted.bytes, admitted.expected, {
            inputRoot,
            ...(signal ? { signal } : {}),
        });
        verified = true;
        const generation = await bindGeneratorSources(report, inputRoot, signal);
        await final.initialize();
        final.phase = "COPY";
        await final.observeSources(report);
        await work.initialize();
        work.phase = "INTAKE";
        // The sub-intake uses a fixed short candidate name inside the work directory, and whether to
        // clean the parent directory can be decided only after an actual return or exception. Any
        // close or commit uncertainty immediately pins the work ownership; a successful independent
        // final cleanup cannot override this unknown fact.
        let intake: IntakeResult;
        try {
            intake = await intakeRuntimeArchives(admitted.bytes, admitted.expected, {
                inputRoot,
                outputParent: join(work.scratch, "intakes"),
                candidateName: "intake",
                ...(signal ? { signal } : {}),
            });
            if (intake.cleanup !== "CONFIRMED") {
                work.noteCloseFailure();
                throw new RuntimePayloadError("PAYLOAD_IO", null, "INCOMPLETE", {
                    phase: "INTAKE",
                    candidateDirectory: final.directory,
                });
            }
        } catch (error) {
            if (
                !(error instanceof RuntimePayloadError) ||
                error.code === "PAYLOAD_COMMIT_UNCONFIRMED" ||
                error.cleanup === "INCOMPLETE"
            )
                work.noteCloseFailure();
            throw error;
        }
        await explicitZipModes(intake, work);
        work.phase = "COPY";
        const npm = await projectNpm(report, intake, work);
        // Target ownership registers every logical member in memory first; file and case collisions are
        // rejected even with identical body digests, and only an explicit regular directory may be
        // merged. Real writing has not started yet, so the space plan and later inventory come from
        // the same final output set.
        const files: OutputFact[] = [],
            directories = new Set<string>(),
            copies: Copy[] = [],
            generated: { fact: OutputFact; bytes: Uint8Array }[] = [];
        const occupied = new Map<string, { path: string; kind: "file" | "directory" | "link" }>();
        const register = (path: string, kind: "file" | "directory" | "link") => {
            relative(path);
            const prior = occupied.get(path.toLowerCase());
            if (prior && (prior.path !== path || prior.kind !== "directory" || kind !== "directory"))
                final.fail("PAYLOAD_COLLISION");
            occupied.set(path.toLowerCase(), { path, kind });
            if (kind === "directory") directories.add(path);
        };
        const parents = (path: string) => {
            const list: string[] = [];
            for (let current = dirname(path); current !== "."; current = dirname(current)) list.push(current);
            for (const parent of list.reverse()) register(parent, "directory");
        };
        const addCopy = (
            root: string,
            source: Ref,
            path: string,
            mode: FileFact["mode"],
            origins: readonly Origin[],
        ) => {
            parents(path);
            register(path, "file");
            const fact: OutputFact = {
                path,
                sizeBytes: source.sizeBytes,
                sha256: source.sha256,
                mode,
                origins,
            };
            copies.push({ fact, root, source });
            files.push(fact);
        };
        // Generated sources may be chosen only from the fixed list after this run's real host source
        // and input copy match three ways; an arbitrary producer alias or forged empty path cannot
        // substitute. Every fixed generated file must obtain a real Ref before entering the candidate
        // output set.
        const code = (path: string, transform: Origin["transform"]): Origin => {
            const ref = generation.files.find((file) => file.path === `runtime/scripts/${path}`);
            if (!ref) throw new RuntimePayloadError("PAYLOAD_RECEIPT_MISMATCH");
            return { input: "generated", path: ref.path, sha256: ref.sha256, transform };
        };
        const addGenerated = (
            path: string,
            content: Uint8Array,
            mode: FileFact["mode"],
            origins: readonly Origin[],
        ) => {
            parents(path);
            register(path, "file");
            const fact: OutputFact = {
                path,
                sizeBytes: content.length,
                sha256: sha(content),
                mode,
                origins,
            };
            files.push(fact);
            generated.push({ fact, bytes: content });
        };
        const nodeMembers = requirePresent(intake.receipt.archives.find((archive) => archive.kind === "node")).members;
        const node = nodeMembers.find((member) => member.path === report.nodeReceipt.nodeMember);
        if (node?.kind !== "file" || !(node.mode & 0o111)) throw new RuntimePayloadError("PAYLOAD_ARCHIVE_UNSUPPORTED");
        for (const [role, name] of [
            ["agent", "veriq_agent"],
            ["cli", "veriq_cli"],
            ["runner", "veriq_runner"],
        ])
            addCopy(
                intake.directory,
                { ...node, path: `trees/node/${node.path}` },
                `roles/${role}/${name}`,
                safeMode(node.mode),
                [{ input: "node", path: node.path, sha256: node.sha256, transform: "role-copy" }],
            );
        const license = nodeMembers.find((member) => member.path === `${report.recipe.node.topDirectory}/LICENSE`);
        if (license?.kind !== "file") throw new RuntimePayloadError("PAYLOAD_ARCHIVE_UNSUPPORTED");
        addCopy(
            intake.directory,
            { ...license, path: `trees/node/${license.path}` },
            "licenses/node/LICENSE",
            safeMode(license.mode),
            [{ input: "node", path: license.path, sha256: license.sha256, transform: "copy" }],
        );
        for (const directory of npm.inventory.directories) {
            parents(directory);
            register(directory, "directory");
        }
        for (const file of npm.files) {
            if (report.nodeReceipt.npmGraph.bins.some((bin) => bin.sourceAlias === file.fact.path)) continue;
            addCopy(
                work.scratch,
                { ...file.fact, path: `views/${file.fact.path}` },
                file.fact.path,
                file.fact.mode,
                file.origins,
            );
        }
        for (const kind of ["entries", "execution", "dependencies", "native", "engine"] as const) {
            const tree = report.trees[kind],
                bound = report.recipe[kind];
            const prefix =
                kind === "entries"
                    ? "entry/"
                    : kind === "execution"
                      ? "execution/"
                      : kind === "native"
                        ? "native/"
                        : kind === "engine"
                          ? `engines/${report.recipe.target.engineVersion}/`
                          : "";
            for (const directory of tree.inventory.directories) {
                const path = prefix + directory;
                parents(path);
                register(path, "directory");
            }
            for (const file of tree.inventory.files) {
                if (
                    kind === "dependencies" &&
                    report.trees.dependencies.receipt.graph.bins.some((bin) => bin.sourceAlias === file.path)
                )
                    continue;
                addCopy(inputRoot, { ...file, path: `${bound.root}/${file.path}` }, prefix + file.path, file.mode, [
                    { input: kind, path: file.path, sha256: file.sha256, transform: "copy" },
                ]);
            }
        }
        for (const member of requirePresent(intake.receipt.archives.find((archive) => archive.kind === "chrome"))
            .members) {
            const path = `browser/${member.path}`;
            if (member.kind === "directory") {
                parents(path);
                register(path, "directory");
            } else if (member.kind === "link") {
                parents(path);
                register(path, "link");
            } else
                addCopy(
                    intake.directory,
                    { ...member, path: `trees/chrome/${member.path}` },
                    path,
                    safeMode(member.mode),
                    [
                        {
                            input: "chrome",
                            path: member.path,
                            sha256: member.sha256,
                            transform: safeMode(member.mode) === member.mode ? "copy" : "mode-normalize",
                        },
                    ],
                );
        }
        addGenerated("package.json", rootPackage, 0o644, [code("runtime-payload-stage.ts", "runtime-package-v1")]);
        // The original alias is first verified by real content and skipped exactly from the regular
        // copy set, and the original target always stays at its original package location. Only now is
        // an independent regular shim generated, with package.json, target body, original alias chain,
        // and fixed template code source recorded together in the receipt.
        for (const [graph, input, inventory] of [
            [report.nodeReceipt.npmGraph, "node", npm.inventory],
            [report.trees.dependencies.receipt.graph, "dependencies", report.trees.dependencies.inventory],
        ] as const)
            for (const bin of graph.bins) {
                const owner = requirePresent(graph.instances.find((instance) => instance.id === bin.owner));
                const pkg = requirePresent(inventory.files.find((file) => file.path === `${owner.root}/package.json`));
                const target = requirePresent(inventory.files.find((file) => file.path === bin.targetPath));
                const origins: Origin[] = [
                    {
                        input,
                        path: input === "node" ? `${report.nodeReceipt.npmRoot}/${pkg.path.slice(4)}` : pkg.path,
                        sha256: pkg.sha256,
                        transform: "bin-shim-v1",
                    },
                    {
                        input,
                        path: input === "node" ? `${report.nodeReceipt.npmRoot}/${target.path.slice(4)}` : target.path,
                        sha256: target.sha256,
                        transform: "bin-shim-v1",
                    },
                    code("runtime-payload-bins.ts", "bin-shim-v1"),
                ];
                if (bin.sourceAlias && input === "node")
                    origins.push(
                        ...npmLinkSource(
                            `${report.nodeReceipt.npmRoot}/${bin.sourceAlias.slice(4)}`,
                            nodeMembers,
                            report.nodeReceipt.npmRoot,
                        ).origins,
                    );
                else if (bin.sourceAlias) {
                    const link = inventory.links.find((value) => value.path === bin.sourceAlias),
                        file = inventory.files.find((value) => value.path === bin.sourceAlias);
                    if (!link && !file) final.fail("PAYLOAD_BIN_UNSUPPORTED");
                    origins.push({
                        input,
                        path: bin.sourceAlias,
                        sha256: link ? sha(Buffer.from(link.target)) : requirePresent(file).sha256,
                        transform: "bin-shim-v1",
                    });
                }
                addGenerated(bin.aliasPath, renderBinShim(bin), 0o755, origins);
            }
        verifyConsumers(report, files, final);
        paths(
            [
                ...directories,
                ...files.map((file) => file.path),
                ...report.chromeLayout.layout.allowedLinks.map((link) => link.path),
            ],
            [...directories],
        );
        const manifest = manifestBytes(
            report.recipe,
            report.chromeLayout.layout,
            files,
            [...directories],
            report.chromeLayout.layout.allowedLinks,
        );
        addGenerated("runtime-manifest.json", manifest, 0o644, [code("runtime-payload-manifest.ts", "manifest-v2")]);
        // Large source and original compressed archives keep only their external identity and are not
        // copied into the installation tree. Required small evidence uses the refs subdirectory to
        // keep its original relative path, while the original recipe, independent expected, and this
        // intake's original receipt occupy separate fixed names, avoiding naming conflicts with input
        // evidence.
        const sourceNames = new Set(report.sourceBinding.files.map((file) => file.path));
        const excluded = new Set([
            report.recipe.source.archive.path,
            report.recipe.node.file.path,
            report.recipe.chrome.file.path,
        ]);
        const evidence = report.checkedEvidence.filter(
            (ref) =>
                !excluded.has(ref.path) &&
                (!sourceNames.has(ref.path) || ref.path === report.recipe.source.pnpmLock.path),
        );
        const descriptors = [
            { path: "inputs.json", bytes: admitted.bytes },
            { path: "expected.json", bytes: canonicalBytes(admitted.expected) },
            { path: "archive-intake.json", bytes: canonicalBytes(intake.receipt) },
        ];
        const descriptorRefs = descriptors.map((descriptor) => ({
            path: `input-evidence/${descriptor.path}`,
            sizeBytes: descriptor.bytes.length,
            sha256: sha(descriptor.bytes),
        }));
        if (requirePresent(descriptorRefs[2]).sha256 !== intake.receiptSha256) final.fail("PAYLOAD_SOURCE_CHANGED");
        const inputReceipts = [
            ...evidence.map((ref) => ({ ...ref, path: `input-evidence/refs/${ref.path}` })),
            ...descriptorRefs,
        ].sort((a, b) => (a.path < b.path ? -1 : 1));
        assertPayloadEvidenceBudget(inputReceipts);
        const receipt: PayloadReceipt = {
            schemaVersion: 1,
            kind: "MAC_RUNTIME_PAYLOAD_CANDIDATE",
            status: "DEVELOPMENT_UNSIGNED_STATIC",
            recipeSha256: admitted.recipeSha256,
            target: report.recipe.target,
            source: report.recipe.source,
            tools: report.recipe.tools,
            inputReceipts,
            chromeLayoutSha256: report.recipe.chromeLayout.sha256,
            runtimeManifestSha256: sha(manifest),
            files: files.sort((a, b) => (a.path < b.path ? -1 : 1)),
            links: report.chromeLayout.layout.allowedLinks,
            counts: {
                files: files.length - 1,
                directories: directories.size,
                links: report.chromeLayout.layout.allowedLinks.length,
                fileBytes: files
                    .filter((file) => file.path !== "runtime-manifest.json")
                    .reduce((sum, file) => sum + file.sizeBytes, 0),
            },
            templateSha256: sha(Buffer.from(BIN_SHIM_TEMPLATE)),
        };
        const receiptBytes = canonicalBytes(receipt);
        if (receiptBytes.length > limits.json) final.fail("PAYLOAD_LIMIT");
        const evidenceDirectories = new Set<string>();
        for (const ref of inputReceipts)
            for (let parent = dirname(ref.path); parent !== "input-evidence"; parent = dirname(parent))
                evidenceDirectories.add(parent);
        // The current disk already holds the snapshot, extracted trees, and npm projection inside work,
        // so this calculates only the final independent copies and complete evidence not yet written.
        // The three roles are charged individually and cannot be deduplicated by identical digest, and
        // already occupied work bytes are not added to remaining again.
        await final.plan(
            files.reduce((sum, file) => sum + file.sizeBytes, 0) +
                inputReceipts.reduce((sum, file) => sum + file.sizeBytes, 0) +
                receiptBytes.length,
            files.length +
                directories.size +
                inputReceipts.length +
                evidenceDirectories.size +
                report.chromeLayout.layout.allowedLinks.length +
                1,
        );
        for (const directory of [...directories].sort()) await final.mkdir(`runtime/${directory}`);
        for (const copy of copies)
            await copyPayloadFile(final, copy.root, copy.source, `runtime/${copy.fact.path}`, copy.fact.mode);
        for (const file of generated)
            await final.write(`runtime/${file.fact.path}`, once(file.bytes), file.fact, file.fact.mode);
        await final.createChromeLinks(report.chromeLayout.layout);
        final.phase = "VERIFY";
        const checked = await verifyMacRuntimeManifestV2(join(final.scratch, "runtime"), {
            arch: report.recipe.target.arch,
            layout: report.chromeLayout.layout,
        });
        if (checked.manifestSha256 !== receipt.runtimeManifestSha256) final.fail("PAYLOAD_STATIC_VERIFY_FAILED");
        for (const ref of evidence) await copyPayloadFile(final, inputRoot, ref, `input-evidence/refs/${ref.path}`);
        for (let index = 0; index < descriptors.length; index++)
            await final.write(
                requirePresent(descriptorRefs[index]).path,
                once(requirePresent(descriptors[index]).bytes),
                descriptorRefs[index],
            );
        const receiptFact = await final.write("payload-receipt.json", once(receiptBytes));
        // After the temporary D3a and out-of-package receipt are written, the original input and actual
        // generated code are rechecked before crossing the publication boundary. publishRuntime must
        // genuinely re-verify the final runtime after rename internally; changing the inventory
        // object's root here to the final path must not impersonate a real measurement.
        await final.finishSources();
        await verifyRuntimePayloadInputs(admitted.bytes, admitted.expected, {
            inputRoot,
            ...(signal ? { signal } : {}),
        });
        await generation.finish();
        await final.finishSources();
        const published = await final.publishRuntime({
            arch: report.recipe.target.arch,
            layout: report.chromeLayout.layout,
            manifestSha256: receipt.runtimeManifestSha256,
        });
        workCleanup = await work.cleanup();
        return freeze({
            kind: "MAC_RUNTIME_PAYLOAD_CANDIDATE",
            candidateDirectory: final.directory,
            runtimeDirectory: join(final.directory, "runtime"),
            receiptSha256: receiptFact.sha256,
            inventory: published.inventory,
            committed: true,
            cleanup: published.cleanup === "INCOMPLETE" || workCleanup === "INCOMPLETE" ? "INCOMPLETE" : "CONFIRMED",
        });
    } catch (error) {
        // The two transactions close and clean up independently, and failure state is aggregated from
        // the most conservative actual results. An artifact that committed or still has a writer is
        // retained by its own transaction; the original disk classification and first error cannot be
        // overridden by later successful cleanup or a secondary close exception.
        const finalCleanup = await final.cleanup();
        workCleanup = await work.cleanup();
        const cleanup: Cleanup = [
            finalCleanup,
            workCleanup,
            error instanceof RuntimePayloadError ? error.cleanup : "NOT_NEEDED",
        ].includes("INCOMPLETE")
            ? "INCOMPLETE"
            : finalCleanup === "NOT_NEEDED" && workCleanup === "NOT_NEEDED"
              ? "NOT_NEEDED"
              : "CONFIRMED";
        if (!verified && error instanceof RuntimePayloadError) throw error;
        if (error instanceof RuntimePayloadError)
            throw new RuntimePayloadError(error.code, error.causeCode, cleanup, {
                phase: error.phase === "INPUTS" ? final.phase : error.phase,
                candidateDirectory: final.directory,
            });
        if (error instanceof MacRuntimeManifestError)
            throw new RuntimePayloadError("PAYLOAD_STATIC_VERIFY_FAILED", error.code, cleanup, {
                phase: final.phase,
                candidateDirectory: final.directory,
            });
        const known = controlledIoFailure(error);
        throw new RuntimePayloadError(known?.code ?? "PAYLOAD_IO", known?.causeCode ?? null, cleanup, {
            phase: final.phase,
            candidateDirectory: final.directory,
        });
    }
}

/**
 * Every resolution consumer and target must be a regular member really copied this run, and only
 * the fixed root tsx consumer has its package.json generated by stage. This completes the static
 * evidence closure, executes no target Node resolution, and does not raise a self-reported
 * GraphProof result to actual-run proof.
 */
function verifyConsumers(report: InputInspection, output: readonly OutputFact[], tx: ArchiveTransaction) {
    const files = new Map(output.map((file) => [file.path, file]));
    for (const graph of [report.nodeReceipt.npmGraph, report.trees.dependencies.receipt.graph]) {
        for (const resolution of graph.resolutionProof.resolutions)
            if (!files.has(resolution.consumer) || !files.has(resolution.resolvedFile))
                tx.fail("PAYLOAD_GRAPH_MISMATCH");
        for (const bin of graph.bins)
            if (bin.launcher === "native" && ![0o555, 0o755].includes(files.get(bin.targetPath)?.mode ?? 0))
                tx.fail("PAYLOAD_BIN_UNSUPPORTED");
    }
}

/**
 * The ZIP second consumer uses only yauzl public central metadata to apply the explicit Unix
 * original-mode policy and compares item by item with the fresh intake member set. It extracts
 * nothing, does not re-charge the same archive resource, and does not try to fabricate a descriptor
 * or complete ZIP syntax decoder to hide I's deferred-mode fallback.
 */
async function explicitZipModes(intake: IntakeResult, tx: ArchiveTransaction) {
    const archive = requirePresent(intake.receipt.archives.find((item) => item.kind === "chrome"));
    const path = join(intake.directory, archive.snapshot.path);
    let fd: number | undefined = await new Promise<number>((resolve, reject) =>
        openFd(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, (error, value) =>
            error ? reject(error) : resolve(value),
        ),
    );
    let zip: ZipFile | undefined, closure: ReturnType<typeof trackZipClosure> | undefined, primary: unknown;
    let closeError: unknown;
    const abort = () => closure?.request();
    try {
        const before = await new Promise<import("node:fs").Stats>((resolve, reject) =>
            fstat(requirePresent(fd), (error, value) => (error ? reject(error) : resolve(value))),
        );
        if (!before.isFile() || before.nlink !== 1 || before.size !== archive.snapshot.sizeBytes)
            tx.fail("PAYLOAD_SOURCE_CHANGED");
        const stream = createReadStream(path, {
            fd,
            autoClose: false,
            start: 0,
            highWaterMark: 64 * 1024,
        });
        const completion = finished(stream);
        completion.catch(() => {});
        const digest = createHash("sha256");
        let bytes = 0;
        try {
            for await (const chunk of stream) {
                tx.check();
                bytes += chunk.length;
                if (bytes > archive.snapshot.sizeBytes) tx.fail("PAYLOAD_SOURCE_CHANGED");
                digest.update(chunk);
            }
            await completion;
        } finally {
            if (!stream.readableEnded) stream.destroy();
            await completion.catch(() => {});
        }
        if (bytes !== archive.snapshot.sizeBytes || digest.digest("hex") !== archive.snapshot.sha256)
            tx.fail("PAYLOAD_SOURCE_CHANGED");
        zip = await fromFdPromise(fd, {
            autoClose: false,
            lazyEntries: true,
            strictFileNames: true,
        });
        fd = undefined;
        closure = trackZipClosure(zip, tx);
        tx.signal?.addEventListener("abort", abort, { once: true });
        const expected = new Map(archive.members.map((member) => [member.path, member]));
        let count = 0,
            metadata = 0;
        while (true) {
            tx.check();
            const entry = await zipEntry(zip);
            if (!entry) break;
            metadata += entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength;
            if (
                ++count > 40000 ||
                metadata > 4 * 1024 ** 2 ||
                entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength > 64 * 1024
            )
                tx.fail("PAYLOAD_LIMIT");
            const raw = entry.externalFileAttributes >>> 16,
                type = raw & 0o170000;
            if (
                entry.versionMadeBy >>> 8 !== 3 ||
                !raw ||
                ![0o100000, 0o040000, 0o120000].includes(type) ||
                !(raw & 0o777) ||
                raw & 0o7000
            )
                tx.fail("PAYLOAD_ARCHIVE_UNSUPPORTED");
            const kind: ArchiveMember["kind"] = type === 0o040000 ? "directory" : type === 0o120000 ? "link" : "file";
            const name =
                kind === "directory" && entry.fileName.endsWith("/") ? entry.fileName.slice(0, -1) : entry.fileName;
            const member = expected.get(name);
            if (
                !member ||
                member.kind !== kind ||
                member.mode !== (raw & 0o777) ||
                (kind === "directory") !== entry.fileName.endsWith("/")
            )
                tx.fail("PAYLOAD_ARCHIVE_UNSUPPORTED");
            expected.delete(name);
        }
        if (expected.size || closure.failure()) tx.fail("PAYLOAD_ARCHIVE_UNSUPPORTED");
    } catch (error) {
        primary = error;
        throw error;
    } finally {
        tx.signal?.removeEventListener("abort", abort);
        try {
            if (closure) await closure.settle();
            else if (fd !== undefined) await closeUntransferredZipFd(fd, tx);
        } catch (error) {
            tx.noteCloseFailure();
            if (!primary) closeError = error;
        }
    }
    if (closeError !== undefined) throw closeError;
}

/**
 * Each metadata request keeps only the current entry, end, and error listeners, and removes the
 * others immediately after any completes so an old event cannot affect the next member. A close
 * caused by cancellation is also rejected explicitly; the library pre-reads no next entry and
 * touches no yauzl private state to guess finalization facts.
 */
function zipEntry(zip: ZipFile): Promise<Entry | null> {
    return new Promise((resolve, reject) => {
        const clear = () => {
            zip.removeListener("entry", entry);
            zip.removeListener("end", end);
            zip.removeListener("error", error);
            zip.removeListener("close", close);
        };
        const entry = (value: Entry) => {
                clear();
                resolve(value);
            },
            end = () => {
                clear();
                resolve(null);
            },
            error = (value: unknown) => {
                clear();
                reject(value);
            },
            close = () => {
                clear();
                reject(new RuntimePayloadError("PAYLOAD_CANCELLED"));
            };
        zip.once("entry", entry);
        zip.once("end", end);
        zip.once("error", error);
        zip.once("close", close);
        zip.readEntry();
    });
}
