import { requirePresent } from "@veriq/contracts/required";
import { createHash, randomUUID } from "node:crypto";
import { finished } from "node:stream/promises";
import { constants, type BigIntStats } from "node:fs";
import {
    lstat,
    mkdir,
    open,
    readdir,
    readlink,
    rename,
    rm,
    statfs,
    symlink,
    unlink,
    type FileHandle,
} from "node:fs/promises";
import { dirname, join, resolve, posix } from "node:path";
import {
    RuntimePayloadError,
    type Cleanup,
    type InputInspection,
    type PayloadErrorCode,
    type Phase,
    type Ref,
    type NodeReceipt,
    type Bin,
    type LinkFact,
} from "./runtime-payload-inputs.ts";
import { InputReader, limits, relative, sha } from "./runtime-payload-tree.ts";
import type { ArchiveMember } from "./runtime-payload-archive.ts";
import {
    verifyMacRuntimeManifestV2,
    type MacChromeLayout,
    type MacRuntimeArch,
    type MacRuntimeStaticInventory,
} from "../src/distribution/manifest-v2.ts";

/**
 * The private transaction centralizes disk, source identity, and current candidate lifecycle in one
 * owner, and a scanner cannot choose an output root or delete a path itself. Input is still reread by
 * the fixed recipe; random names and markers serve only cleanup ownership and grant no later
 * execution ability.
 */
export class ArchiveTransaction {
    readonly nonce = randomUUID();
    readonly directory: string;
    readonly lockPath: string;
    readonly scratch: string;
    phase: Phase = "INTAKE";
    committed = false;
    private lock: FileHandle | undefined;
    private parentIdentity: BigIntStats | undefined;
    private rootIdentity: BigIntStats | undefined;
    private lockIdentity: BigIntStats | undefined;
    private readonly observations = new Map<string, BigIntStats>();
    private readonly ancestors = new Map<string, BigIntStats>();
    private readonly directories = new Set<string>();
    private readonly outputs = new Map<string, Ref>();
    private readonly directoryModes = new Map<string, number>();
    private readonly outputModes = new Map<string, number>();
    private readonly links = new Map<string, string>();
    private runtimePolicy: { arch: MacRuntimeArch; layout: MacChromeLayout; manifestSha256: string } | undefined;
    private finalInventory: MacRuntimeStaticInventory | undefined;
    private remaining = 0;
    private sinceCheck = 0;
    private writers = 0;
    private closureUnconfirmed = false;
    private scratchCreated = false;
    /**
     * Paths and signals are already fixed by the entry before the first wait, and this only derives
     * this run's random directory and exclusive lock name. The constructor performs no async write, so
     * an admission failure leaves neither a candidate missing its identity record nor transaction
     * metadata that could be mistakenly taken over.
     */
    constructor(
        readonly inputRoot: string,
        readonly outputParent: string,
        readonly candidateName: string,
        readonly signal?: AbortSignal,
        readonly profile: "intake" | "work" | "runtime" = "intake",
    ) {
        this.directory = join(outputParent, candidateName);
        this.lockPath = join(outputParent, `.veriq-${candidateName}.lock`);
        this.scratch = join(outputParent, `.veriq-${candidateName}-${this.nonce}`);
    }
    /**
     * The same cancellation check runs around every real wait and data chunk, and no new write is
     * admitted after the first signal. A directory already confirmed committed is not withdrawn
     * because of later cancellation; publish explicitly performs the last pre-publication check, and
     * phase diagnostics always keep a fixed English classification.
     */
    check() {
        if (this.signal?.aborted && !this.committed) this.fail("PAYLOAD_CANCELLED");
    }
    /**
     * Every transaction rejection uniformly carries the actual phase and final candidate path,
     * concatenating no compression-library message or raw input body. cleanup results only from
     * executed and confirmed resource closure plus ownership checks; when nothing has been cleaned up
     * yet, it must not claim deletion has already succeeded.
     */
    fail(code: PayloadErrorCode, cleanup: Cleanup = "NOT_NEEDED", causeCode: string | null = null): never {
        throw new RuntimePayloadError(code, causeCode, cleanup, {
            phase: this.phase,
            candidateDirectory: this.directory,
        });
    }
    /**
     * The root directory reuses the verified reader's step-by-step no-link and ASAR checks, and input
     * and output must be real absolute paths that do not overlap. The controlled parent is held by the
     * caller; this implementation explicitly detects only observed replacement and does not describe
     * ordinary JS rename as an atomic exclusivity primitive against a malicious same UID.
     */
    async initialize() {
        this.check();
        relative(this.candidateName);
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(this.candidateName) || this.candidateName.includes("/"))
            this.fail("PAYLOAD_PATH");
        for (const root of [this.inputRoot, this.outputParent]) {
            const reader = new InputReader(root, this.signal, []);
            await reader.initialize();
            this.check();
            await reader.finish();
            this.check();
        }
        const a = resolve(this.inputRoot),
            b = resolve(this.outputParent);
        if (a === b || a.startsWith(b + "/") || b.startsWith(a + "/")) this.fail("PAYLOAD_PATH");
        this.parentIdentity = await lstat(this.outputParent, { bigint: true });
        this.check();
        await this.absent(this.directory);
        try {
            this.lock = await open(
                this.lockPath,
                constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
                0o600,
            );
        } catch (error) {
            if (errno(error) === "EEXIST") this.fail("PAYLOAD_DESTINATION_EXISTS");
            throw error;
        }
        this.lockIdentity = await this.lock.stat({ bigint: true });
        await this.lock.writeFile(this.nonce);
        await this.lock.sync();
        this.check();
        await mkdir(this.scratch, { mode: 0o700 });
        this.scratchCreated = true;
        this.rootIdentity = await lstat(this.scratch, { bigint: true });
        this.directories.add("");
        this.directoryModes.set("", 0o700);
        this.check();
        if (this.profile === "intake") {
            await this.mkdir("snapshots");
            await this.mkdir("trees");
            await this.mkdir("trees/node");
            await this.mkdir("trees/chrome");
        } else if (this.profile === "work") {
            await this.mkdir("intakes");
            await this.mkdir("views");
            await this.mkdir("projection-evidence");
        } else {
            await this.mkdir("runtime");
            await this.mkdir("input-evidence");
        }
    }
    /**
     * The absence check treats only explicit ENOENT as an empty position; any other system error must
     * propagate and stop the transaction. The check runs both before the exclusive lock and again
     * immediately before rename, avoiding treating an existing directory or symlink as an
     * overwritable old candidate and silently deleting it.
     */
    private async absent(path: string) {
        try {
            await lstat(path);
            this.fail("PAYLOAD_DESTINATION_EXISTS");
        } catch (error) {
            if (errno(error) !== "ENOENT") throw error;
        }
        this.check();
    }
    /**
     * The fixed space model uses the real remaining writable amount and conservative metadata
     * occupancy, reserving at least sixteen MiB extra without requiring sixteen GiB free. A plan is
     * remade per phase and queried again after each new entry and every eight MiB written; a real
     * ENOSPC or quota error still fails closed.
     */
    async plan(bytes: number, entries: number) {
        if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isSafeInteger(entries) || entries < 0)
            this.fail("PAYLOAD_LIMIT");
        this.remaining = bytes + entries * 4096 + limits.json + 16384;
        await this.checkSpace();
    }
    /**
     * Free space is computed from statfs available blocks with BigInt so the device-block product keeps
     * integer precision, and the caller cannot override the reserve or budget. This check is a
     * conservative plan, not exact physical-disk measurement, so a later real write failure cannot be
     * ignored and another candidate cannot be deleted to make space.
     */
    async checkSpace() {
        this.check();
        const facts = await statfs(this.outputParent, { bigint: true });
        this.check();
        const reserve = Math.max(16 * 1024 ** 2, Math.ceil(this.remaining * 0.05));
        if (facts.bavail * facts.bsize < BigInt(Math.ceil(this.remaining + reserve)))
            this.fail("PAYLOAD_DISK_INSUFFICIENT");
        this.sinceCheck = 0;
    }
    /**
     * Directories are created level by level only from verified portable components, with fixed private
     * physical permissions not following archive permissions. A repeatedly derived parent shares the
     * same recorded identity; any foreign same-name path is rejected by exclusive mkdir, and recursive
     * mkdir cannot silently accept a symlink.
     */
    async mkdir(path: string) {
        if (!path || this.directories.has(path)) return;
        this.validatePath(path);
        const mode = this.publicPath(path) ? 0o755 : 0o700;
        await this.mkdir(dirname(path) === "." ? "" : dirname(path));
        this.check();
        await this.checkSpace();
        await mkdir(join(this.scratch, path), { mode });
        const directory = await open(join(this.scratch, path), constants.O_RDONLY | constants.O_NOFOLLOW);
        // A directory permission or flush failure must propagate as the first error to the real intake
        // and stage boundaries; close is only an independent finalization fact. Even if a real close
        // later reports an exception, only cleanup uncertainty is recorded; the original ENOSPC or
        // EDQUOT is not replaced by the later EIO.
        let failed = false;
        let closeError: unknown;
        try {
            await directory.chmod(mode);
            await directory.sync();
        } catch (error) {
            failed = true;
            throw error;
        } finally {
            try {
                await directory.close();
            } catch (error) {
                this.noteCloseFailure();
                if (!failed) closeError = error;
            }
        }
        if (closeError !== undefined) throw closeError;
        this.check();
        this.directories.add(path);
        this.directoryModes.set(path, mode);
        this.remaining = Math.max(0, this.remaining - 4096);
    }
    /**
     * Stream writing accepts only relative paths confirmed by the internal scanner, using an exclusive
     * six-hundred-permission regular file written in chunks to the full length. The writer count is
     * retained until close confirmation; any sync or close failure blocks a safe-cleanup claim, and a
     * directory that may still be written is never recursively deleted.
     */
    async write(path: string, chunks: AsyncIterable<Uint8Array>, expected?: Ref, requestedMode?: number) {
        let handle: FileHandle | undefined;
        const digest = createHash("sha256");
        let size = 0,
            primary: unknown;
        let closeError: unknown;
        let result: Ref;
        try {
            this.validatePath(path);
            const mode =
                requestedMode ??
                (this.publicPath(path) || (this.profile === "work" && path.startsWith("projection-evidence/"))
                    ? 0o644
                    : 0o600);
            if (
                this.publicPath(path)
                    ? ![0o444, 0o644, 0o555, 0o755].includes(mode)
                    : mode !== (this.profile === "work" && path.startsWith("projection-evidence/") ? 0o644 : 0o600)
            )
                this.fail("PAYLOAD_PATH");
            await this.mkdir(dirname(path) === "." ? "" : dirname(path));
            await this.checkSpace();
            this.check();
            handle = await open(
                join(this.scratch, path),
                constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
                0o600,
            );
            this.writers++;
            this.check();
            for await (const chunk of chunks) {
                this.check();
                size += chunk.byteLength;
                if (size > (expected?.sizeBytes ?? limits.file)) this.fail("PAYLOAD_LIMIT");
                digest.update(chunk);
                let offset = 0;
                while (offset < chunk.byteLength) {
                    const result = await handle.write(chunk, offset, chunk.byteLength - offset);
                    this.check();
                    if (!result.bytesWritten) this.fail("PAYLOAD_IO");
                    offset += result.bytesWritten;
                    this.remaining = Math.max(0, this.remaining - result.bytesWritten);
                    this.sinceCheck += result.bytesWritten;
                    if (this.sinceCheck >= 8 * 1024 ** 2) await this.checkSpace();
                }
            }
            const actual = { path, sizeBytes: size, sha256: digest.digest("hex") };
            if (expected && (actual.sizeBytes !== expected.sizeBytes || actual.sha256 !== expected.sha256))
                this.fail("PAYLOAD_SOURCE_CHANGED");
            await handle.chmod(mode);
            await handle.sync();
            this.check();
            this.outputs.set(path, actual);
            this.outputModes.set(path, mode);
            this.remaining = Math.max(0, this.remaining - 4096);
            result = actual;
        } catch (error) {
            primary = error;
            const known = controlledIoFailure(error);
            if (known) this.fail(known.code, "NOT_NEEDED", known.causeCode);
            throw error;
        } finally {
            if (handle) {
                try {
                    await handle.close();
                    this.writers--;
                } catch (error) {
                    this.closureUnconfirmed = true;
                    if (!primary) closeError = error;
                }
            }
        }
        if (closeError !== undefined) throw closeError;
        return result;
    }
    /**
     * I's source observation is established independently after the initial b1a succeeds, saving the
     * actually consumed files, five-tree members, and all parent-directory identities. It does not
     * inherit b1a's private early observation and does not promise to detect a same-byte inode
     * replacement between two observation boundaries; it finally re-applies b1a's fixed content
     * policy.
     */
    async observeSources(report: InputInspection) {
        const names = new Set(report.checkedEvidence.map((r) => r.path));
        for (const [kind, tree] of Object.entries(report.trees)) {
            const root = report.recipe[kind as keyof typeof report.trees].root;
            names.add(root);
            for (const path of [
                ...tree.inventory.directories,
                ...tree.inventory.files.map((f) => f.path),
                ...tree.inventory.links.map((l) => l.path),
            ])
                names.add(`${root}/${path}`);
        }
        names.add("");
        const observationBound = (names.size + 5) * 65 + this.inputRoot.split("/").length;
        for (const name of [...names]) {
            let parent = dirname(name);
            while (parent !== "." && parent !== "") {
                names.add(parent);
                parent = dirname(parent);
            }
        }
        if (!Number.isSafeInteger(observationBound) || names.size > observationBound) this.fail("PAYLOAD_LIMIT");
        await this.registerSources(names);
    }
    /**
     * The bounded asset observation entry synchronously copies strict references before starting to
     * wait, with at most eight regular files and support for private evidence permissions. Registration
     * proves only current identity and length; the digest must still be verified through the
     * snapshot's real held-FD stream, and a declaration must not be treated as trusted content.
     */
    async observeRefs(refs: readonly Ref[]): Promise<void> {
        if (!Array.isArray(refs) || refs.length > 8) this.fail("PAYLOAD_LIMIT");
        const copied = refs.map((value) => {
            if (
                !value ||
                typeof value !== "object" ||
                Object.getPrototypeOf(value) !== Object.prototype ||
                Object.getOwnPropertySymbols(value).length ||
                Object.keys(value).sort().join(",") !== "path,sha256,sizeBytes" ||
                Object.values(Object.getOwnPropertyDescriptors(value)).some((d) => !("value" in d))
            )
                this.fail("PAYLOAD_INPUT_INVALID");
            const { path, sizeBytes, sha256 } = value;
            relative(path);
            if (
                !Number.isSafeInteger(sizeBytes) ||
                sizeBytes < 0 ||
                typeof sha256 !== "string" ||
                !/^[a-f0-9]{64}$/.test(sha256)
            )
                this.fail("PAYLOAD_INPUT_INVALID");
            if (sizeBytes > limits.file) this.fail("PAYLOAD_LIMIT");
            return { path, sizeBytes, sha256 };
        });
        if (new Set(copied.map((r) => r.path)).size !== copied.length) this.fail("PAYLOAD_COLLISION");
        if (copied.reduce((n, r) => n + r.sizeBytes, 0) > 4 * 1024 ** 3 + limits.evidence) this.fail("PAYLOAD_LIMIT");
        const names = new Set([""]);
        for (const ref of copied) {
            names.add(ref.path);
            for (let parent = dirname(ref.path); parent !== "."; parent = dirname(parent)) names.add(parent);
        }
        await this.registerSources(names, new Map(copied.map((r) => [r.path, r])));
    }
    /**
     * The legacy five-tree entry and the new bounded-reference path share the same identity registration
     * point, and a repeated observation never overwrites earlier facts. The legacy entry still saves
     * all links and tree members; only the new entry additionally restricts regular-file permissions
     * and parents, and ancestor identity finalization still uses the original comparison policy.
     */
    private async registerSources(names: ReadonlySet<string>, refs?: ReadonlyMap<string, Ref>) {
        let hostParent = dirname(this.inputRoot);
        while (true) {
            const info = await lstat(hostParent, { bigint: true });
            this.check();
            if (!info.isDirectory() || info.isSymbolicLink()) this.fail("PAYLOAD_PATH");
            const prior = this.ancestors.get(hostParent);
            if (prior && !sameNode(prior, info)) this.fail("PAYLOAD_SOURCE_CHANGED");
            this.ancestors.set(hostParent, info);
            const next = dirname(hostParent);
            if (next === hostParent) break;
            hostParent = next;
        }
        for (const name of names) {
            this.check();
            const full = join(this.inputRoot, name),
                info = await lstat(full, { bigint: true });
            this.check();
            const ref = refs?.get(name);
            if (refs) {
                if (ref) {
                    if (
                        !info.isFile() ||
                        info.nlink !== 1n ||
                        info.size !== BigInt(ref.sizeBytes) ||
                        ![0o400, 0o600, 0o444, 0o644].includes(Number(info.mode & 0o7777n))
                    )
                        this.fail("PAYLOAD_PATH");
                } else if (!info.isDirectory() || ![0o700, 0o755, 0o555].includes(Number(info.mode & 0o7777n)))
                    this.fail("PAYLOAD_PATH");
            }
            const prior = this.observations.get(full);
            if (prior && !sameIdentity(prior, info)) this.fail("PAYLOAD_SOURCE_CHANGED");
            this.observations.set(full, info);
            if (info.isSymbolicLink()) await readlink(full);
        }
    }
    /**
     * Finalization re-observes the same source identity set, with nanosecond time, length, permissions,
     * and inode all required to match; logical links are not dereferenced. The fact is accepted only
     * after all archive copying and both parse passes complete, and on a change it never retries until
     * some accidental successful version.
     */
    async finishSources() {
        for (const [path, before] of this.ancestors) {
            this.check();
            const now = await lstat(path, { bigint: true });
            this.check();
            if (!sameNode(before, now)) this.fail("PAYLOAD_SOURCE_CHANGED");
        }
        for (const [path, before] of this.observations) {
            this.check();
            const now = await lstat(path, { bigint: true });
            this.check();
            if (!sameIdentity(before, now)) this.fail("PAYLOAD_SOURCE_CHANGED");
        }
    }
    /**
     * The original archive is copied into an independent snapshot from a re-observed single-link regular
     * file descriptor, with the same identity and complete raw digest checked before opening, after
     * opening, and at finalization. Copying never uses a hardlink or re-extracts by external path;
     * later scanning consumes only this transaction's snapshot.
     */
    async snapshot(ref: Ref, destination: string) {
        this.check();
        const path = join(this.inputRoot, ref.path),
            before = this.observations.get(path);
        if (!before?.isFile() || before.nlink !== 1n || before.size !== BigInt(ref.sizeBytes))
            this.fail("PAYLOAD_SOURCE_CHANGED");
        const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        let primary: unknown;
        let closeError: unknown;
        try {
            if (
                !sameIdentity(before, await handle.stat({ bigint: true })) ||
                !sameIdentity(before, await lstat(path, { bigint: true }))
            )
                this.fail("PAYLOAD_SOURCE_CHANGED");
            this.check();
            const stream = handle.createReadStream({
                autoClose: false,
                highWaterMark: 64 * 1024,
                signal: this.signal,
            });
            const closed = finished(stream);
            closed.catch(() => {});
            try {
                await this.write(destination, stream, ref);
                await closed;
            } finally {
                if (!stream.readableEnded) stream.destroy();
                await closed.catch(() => {});
            }
            if (
                !sameIdentity(before, await handle.stat({ bigint: true })) ||
                !sameIdentity(before, await lstat(path, { bigint: true }))
            )
                this.fail("PAYLOAD_SOURCE_CHANGED");
        } catch (error) {
            primary = error;
            throw error;
        } finally {
            try {
                await handle.close();
            } catch (error) {
                this.noteCloseFailure();
                if (!primary) closeError = error;
            }
        }
        if (closeError !== undefined) throw closeError;
    }
    /**
     * A secondary close failure must enter the transaction's observable cleanup state and cannot be
     * overridden into false success by an earlier path or content error. The scanner keeps the original
     * official error while using this record to block deletion of scratch whose resource boundary is
     * not yet confirmed; the CLI still has an independent five-second deadline for a close that cannot
     * return.
     */
    noteCloseFailure() {
        this.closureUnconfirmed = true;
    }
    /**
     * The fixed container is outside the release member depth and length budgets, and after removing
     * the single internal prefix the complete logical path is still checked component by component.
     * An absolute path, dot component, or escape is not allowed because of the container exemption,
     * and the default intake keeps the existing path policy for later separate remediation.
     */
    private validatePath(path: string) {
        if (this.profile === "runtime" && path.startsWith("runtime/")) relative(path.slice(8));
        else if (this.profile === "work" && path.startsWith("views/")) relative(path.slice(6));
        else relative(path);
    }
    /**
     * Only the two fixed trees, final runtime and temporary views, use distributable permissions; other
     * evidence and transaction directories remain private. Permissions are derived jointly from the
     * internal profile and path, exposing no arbitrary caller chmod or filesystem hook that could
     * bypass audit.
     */
    private publicPath(path: string) {
        return (
            (this.profile === "runtime" && (path === "runtime" || path.startsWith("runtime/"))) ||
            (this.profile === "work" && (path === "views" || path.startsWith("views/")))
        );
    }
    /**
     * Chrome links accept only Framework members explicitly listed in the independently verified layout,
     * and the real regular tree is written completely before the exact original target lands. The
     * registered set is read back item by item by audit; no other link path can use this method to gain
     * general filesystem write permission.
     */
    async createChromeLinks(layout: MacChromeLayout) {
        if (this.profile !== "runtime") this.fail("PAYLOAD_PATH");
        for (const link of layout.allowedLinks) {
            if (!layout.frameworkRoots.some((root) => link.path.startsWith(root + "/")))
                this.fail("PAYLOAD_ARCHIVE_LINK");
            relative(link.target, true);
            await this.trackedLink(`runtime/${link.path}`, link.target);
        }
    }
    /**
     * A temporary npm alias is created only when the original receipt declares it explicitly and every
     * original link hop matches this intake exactly, and the endpoint must be a real regular file equal
     * to the bin target. Links serve only physical content verification and are normalized to
     * projection-internal targets; the final Runtime does not copy them.
     */
    async createProjectionBinAliases(node: NodeReceipt, members: readonly ArchiveMember[]) {
        if (this.profile !== "work") this.fail("PAYLOAD_PATH");
        const byPath = new Map(members.map((member) => [member.path, member]));
        const declared = new Map(node.inputLinks.map((link) => [link.path, link.target]));
        for (const bin of node.npmGraph.bins) {
            if (bin.sourceAlias === null) continue;
            if (bin.sourceAlias !== bin.aliasPath || !bin.sourceAlias.startsWith("npm/"))
                this.fail("PAYLOAD_BIN_UNSUPPORTED");
            let current = `${node.npmRoot}/${bin.sourceAlias.slice(4)}`;
            const original = byPath.get(current);
            if (original?.kind === "file") {
                if (this.outputs.get(`views/${bin.sourceAlias}`)?.sha256 !== original.sha256)
                    this.fail("PAYLOAD_SOURCE_CHANGED");
                continue;
            }
            const seen = new Set<string>();
            while (byPath.get(current)?.kind === "link") {
                const member = requirePresent(byPath.get(current));
                if (
                    member.kind !== "link" ||
                    declared.get(current) !== member.target ||
                    seen.has(current) ||
                    seen.size >= 32
                )
                    this.fail("PAYLOAD_ARCHIVE_LINK");
                seen.add(current);
                current = posix.normalize(posix.join(posix.dirname(current), member.target));
                if (!current.startsWith(node.npmRoot + "/")) this.fail("PAYLOAD_ARCHIVE_LINK");
            }
            const terminal = byPath.get(current);
            if (
                !seen.size ||
                terminal?.kind !== "file" ||
                current !== `${node.npmRoot}/${bin.targetPath.slice(4)}` ||
                terminal.sha256 !== bin.targetSha256
            )
                this.fail("PAYLOAD_BIN_UNSUPPORTED");
            const target = posix.relative(posix.dirname(bin.aliasPath), bin.targetPath);
            const actual = this.outputs.get(`views/${bin.targetPath}`);
            if (!actual || actual.sha256 !== terminal.sha256) this.fail("PAYLOAD_SOURCE_CHANGED");
            await this.trackedLink(`views/${bin.aliasPath}`, target);
        }
    }
    /**
     * The dependency producer may rebuild only the original alias links precisely declared by the
     * existing bin plan, and the target must be a regular member already written by the same
     * transaction with a matching digest. This entry cannot establish general link capability for a
     * package directory, arbitrary source, or path outside the graph.
     * The legality of the public winner and reserved private namespace is still verified by the
     * complete graph; the transaction here only owns exact targets and controlled-view ownership.
     */
    async createDependencyInputLinks(bins: readonly Bin[], links: readonly LinkFact[]) {
        if (this.profile !== "work") this.fail("PAYLOAD_PATH");
        if (links.length > limits.links || new Set(links.map((link) => link.path)).size !== links.length)
            this.fail("PAYLOAD_BIN_UNSUPPORTED");
        for (const link of links) {
            const matches = bins.filter((bin) => bin.sourceAlias === link.path && bin.aliasPath === link.path);
            if (matches.length !== 1) this.fail("PAYLOAD_BIN_UNSUPPORTED");
            const bin = requirePresent(matches[0]);
            relative(link.path);
            relative(link.target, true);
            if (
                posix.normalize(posix.join(posix.dirname(link.path), link.target)) !== bin.targetPath ||
                this.outputs.get(`views/dependencies/${bin.targetPath}`)?.sha256 !== bin.targetSha256
            )
                this.fail("PAYLOAD_BIN_UNSUPPORTED");
            await this.trackedLink(`views/dependencies/${link.path}`, link.target);
        }
    }
    /**
     * Bounded consumers enter the same private link-write point only after completing their own policy
     * checks, and each parent directory must be a real directory registered by this transaction. Link
     * and file-directory sets are mutually exclusive; the original target is read back verbatim in
     * audit and never recursively followed as a directory.
     */
    private async trackedLink(path: string, target: string) {
        this.validatePath(path);
        relative(target, true);
        if (this.links.has(path) || this.outputs.has(path) || this.directories.has(path))
            this.fail("PAYLOAD_COLLISION");
        await this.mkdir(dirname(path));
        for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) {
            const info = await lstat(join(this.scratch, parent));
            if (!this.directories.has(parent) || !info.isDirectory() || info.isSymbolicLink())
                this.fail("PAYLOAD_SOURCE_CHANGED");
        }
        await this.checkSpace();
        await symlink(target, join(this.scratch, path));
        this.links.set(path, target);
        this.check();
    }
    /**
     * Every snapshot and regular output is fully stream-hashed again through a held FD, while a
     * directory precisely enumerates its owned set and rejects extra or missing paths. Final-path
     * re-verification is not affected by cancellation after commit; when content cannot be confirmed,
     * the publication fact is retained and a commit-uncertain error is returned.
     */
    async audit(root = this.scratch) {
        const expected = new Set([...this.directories, ...this.outputs.keys(), ...this.links.keys()]);
        const walk = async (path: string): Promise<void> => {
            this.check();
            const full = join(root, path),
                before = await lstat(full, { bigint: true });
            this.check();
            if (!expected.delete(path)) this.fail("PAYLOAD_SOURCE_CHANGED");
            if (this.links.has(path)) {
                if (!before.isSymbolicLink() || (await readlink(full)) !== this.links.get(path))
                    this.fail("PAYLOAD_SOURCE_CHANGED");
            } else if (this.directories.has(path)) {
                if (!before.isDirectory() || Number(before.mode & 0o7777n) !== this.directoryModes.get(path))
                    this.fail("PAYLOAD_SOURCE_CHANGED");
                for (const name of await readdir(full)) await walk(path ? `${path}/${name}` : name);
            } else {
                const fact = requirePresent(this.outputs.get(path));
                if (
                    !before.isFile() ||
                    before.nlink !== 1n ||
                    Number(before.mode & 0o7777n) !== this.outputModes.get(path)
                )
                    this.fail("PAYLOAD_SOURCE_CHANGED");
                const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
                let closeError: unknown;
                try {
                    if (!sameIdentity(before, await handle.stat({ bigint: true }))) this.fail("PAYLOAD_SOURCE_CHANGED");
                    const hash = createHash("sha256");
                    let size = 0;
                    for await (const chunk of handle.createReadStream({
                        autoClose: false,
                        highWaterMark: 64 * 1024,
                    })) {
                        this.check();
                        size += chunk.length;
                        if (size > fact.sizeBytes) this.fail("PAYLOAD_SOURCE_CHANGED");
                        hash.update(chunk);
                    }
                    if (
                        size !== fact.sizeBytes ||
                        hash.digest("hex") !== fact.sha256 ||
                        !sameIdentity(before, await handle.stat({ bigint: true })) ||
                        !sameIdentity(before, await lstat(full, { bigint: true }))
                    )
                        this.fail("PAYLOAD_SOURCE_CHANGED");
                } finally {
                    try {
                        await handle.close();
                    } catch (error) {
                        this.noteCloseFailure();
                        closeError = error;
                    }
                }
                if (closeError !== undefined) throw closeError;
            }
        };
        await walk("");
        if (expected.size) this.fail("PAYLOAD_SOURCE_CHANGED");
    }
    /**
     * Before publication all private directories are flushed and the owned root and lock rechecked, then
     * absence and cancellation are checked immediately before rename. Once rename starts it enters an
     * uncertain boundary; any failure or final re-verification failure never impersonates a rollback and
     * never recursively deletes a directory that may already be published.
     */
    async publish(): Promise<Cleanup> {
        if (this.profile !== "intake" && !this.runtimePolicy) this.fail("PAYLOAD_PATH");
        this.phase = "PUBLISH";
        await this.audit();
        for (const path of [...this.directories].sort((a, b) => b.length - a.length)) {
            const handle = await open(join(this.scratch, path), constants.O_RDONLY | constants.O_NOFOLLOW);
            let closeError: unknown;
            try {
                await handle.sync();
            } finally {
                try {
                    await handle.close();
                } catch (error) {
                    this.noteCloseFailure();
                    closeError = error;
                }
            }
            if (closeError !== undefined) throw closeError;
            this.check();
        }
        await this.owned();
        await this.absent(this.directory);
        this.check();
        try {
            await rename(this.scratch, this.directory);
            this.committed = true;
        } catch {
            this.closureUnconfirmed = true;
            this.fail("PAYLOAD_COMMIT_UNCONFIRMED", "INCOMPLETE");
        }
        try {
            const final = await lstat(this.directory, { bigint: true });
            if (!this.rootIdentity || !sameNode(this.rootIdentity, final))
                this.fail("PAYLOAD_COMMIT_UNCONFIRMED", "INCOMPLETE");
            await this.audit(this.directory);
            if (this.runtimePolicy) {
                const inventory = await verifyMacRuntimeManifestV2(join(this.directory, "runtime"), {
                    arch: this.runtimePolicy.arch,
                    layout: this.runtimePolicy.layout,
                });
                if (inventory.manifestSha256 !== this.runtimePolicy.manifestSha256)
                    this.fail("PAYLOAD_COMMIT_UNCONFIRMED", "INCOMPLETE");
                this.finalInventory = inventory;
            }
            const parent = await open(this.outputParent, constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
                await parent.sync();
            } finally {
                await parent.close();
            }
        } catch {
            this.closureUnconfirmed = true;
            this.fail("PAYLOAD_COMMIT_UNCONFIRMED", "INCOMPLETE");
        }
        return this.cleanup();
    }
    /**
     * Runtime publication reuses the original exclusive lock and rename boundary, but before lock
     * finalization it must also run the complete D3a in the real final directory and match the same
     * manifest digest. When verification is impossible after commit, the candidate is retained and
     * uncertainty reported; replacing an old temporary root field must never impersonate the final
     * physical observation.
     */
    async publishRuntime(policy: {
        arch: MacRuntimeArch;
        layout: MacChromeLayout;
        manifestSha256: string;
    }): Promise<{ cleanup: Cleanup; inventory: MacRuntimeStaticInventory }> {
        if (this.profile !== "runtime" || this.runtimePolicy) this.fail("PAYLOAD_PATH");
        this.runtimePolicy = Object.freeze({
            arch: policy.arch,
            layout: structuredClone(policy.layout),
            manifestSha256: policy.manifestSha256,
        });
        const cleanup = await this.publish();
        if (!this.finalInventory) this.fail("PAYLOAD_COMMIT_UNCONFIRMED", "INCOMPLETE");
        return { cleanup, inventory: this.finalInventory };
    }
    /**
     * Cleanup ownership is confirmed jointly by the real parent directory, random root inode, exclusive
     * lock inode, and nonce bytes; the marker alone does not authorize taking over an old directory.
     * Deletion is refused when a replacement is observed or a writer remains, and after a successful
     * commit only the lock is finalized while the final content is always retained.
     */
    private async owned() {
        if (!this.parentIdentity || !sameNode(this.parentIdentity, await lstat(this.outputParent, { bigint: true })))
            this.fail("PAYLOAD_SOURCE_CHANGED", "INCOMPLETE");
        if (
            this.rootIdentity &&
            !sameNode(this.rootIdentity, await lstat(this.committed ? this.directory : this.scratch, { bigint: true }))
        )
            this.fail("PAYLOAD_SOURCE_CHANGED", "INCOMPLETE");
        if (this.lockIdentity) {
            const current = await lstat(this.lockPath, { bigint: true });
            if (
                !sameNode(this.lockIdentity, current) ||
                sha(await readSmall(this.lockPath)) !== sha(Buffer.from(this.nonce))
            )
                this.fail("PAYLOAD_SOURCE_CHANGED", "INCOMPLETE");
        }
    }
    /**
     * Only directories and locks held by the current transaction may enter deletion, and closing all
     * write handles plus confirming the original identity are preconditions. A cleanup failure returns
     * only INCOMPLETE without overriding the original rejection classification; existing candidates,
     * inputs, and other random directories are never scanned and reclaimed by name pattern.
     */
    async cleanup(): Promise<Cleanup> {
        if (!this.lock && !this.rootIdentity && !this.scratchCreated) return "NOT_NEEDED";
        if ((this.lock && !this.lockIdentity) || (this.scratchCreated && !this.rootIdentity))
            this.closureUnconfirmed = true;
        if (this.writers || this.closureUnconfirmed) {
            if (this.lock) {
                try {
                    await this.lock.close();
                    this.lock = undefined;
                } catch {
                    this.closureUnconfirmed = true;
                }
            }
            return "INCOMPLETE";
        }
        try {
            await this.owned();
            if (!this.committed && this.rootIdentity) {
                await rm(this.scratch, { recursive: true });
                this.rootIdentity = undefined;
            }
            if (this.lock) {
                await this.lock.close();
                this.lock = undefined;
            }
            if (this.lockIdentity) {
                await unlink(this.lockPath);
                this.lockIdentity = undefined;
            }
            return "CONFIRMED";
        } catch {
            if (this.lock) {
                try {
                    await this.lock.close();
                    this.lock = undefined;
                } catch {
                    this.closureUnconfirmed = true;
                }
            }
            return "INCOMPLETE";
        }
    }
}

/**
 * Identity comparison distinguishes time fields that change with normal directory writes from fixed
 * ownership fields, and roots and parents compare only the latter. A regular source file uses
 * complete nanosecond facts, preventing a same-length rewrite or permission change from being treated
 * as unchanged after re-hashing identical content.
 */
function sameNode(a: BigIntStats, b: BigIntStats) {
    return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid;
}
/**
 * Full source comparison additionally retains link count, length, and nanosecond modification state,
 * and reading does not change the atime participating in comparison. These fields form bounded
 * observation evidence and provide no atomic whole-tree snapshot guarantee that does not exist under
 * adversarial same-UID directory replacement.
 */
function sameIdentity(a: BigIntStats, b: BigIntStats) {
    return (
        sameNode(a, b) && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
    );
}
/**
 * Error-code extraction accepts only a string system classification on the object, and public error
 * mapping separately uses an allowlist. This neither reads nor propagates an underlying message,
 * preventing a compression library or filesystem from splicing untrusted archive paths and input
 * bodies into English diagnostics.
 */
export function errno(error: unknown): string | null {
    return error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : null;
}
/**
 * Controlled filesystem errors are classified at the real write boundary first, avoiding being
 * mistaken for format errors after passing a compression adapter. Only the fixed errno allowlist can
 * produce IO or insufficient-space; a compression-library or unknown error returns null and keeps the
 * original interpretation path, with the first classification and secondary close uncertainty
 * recorded separately.
 */
export function controlledIoFailure(error: unknown): Readonly<{ code: PayloadErrorCode; causeCode: string }> | null {
    const code = errno(error);
    if (
        !code ||
        ![
            "ENOENT",
            "ENOTDIR",
            "ELOOP",
            "EACCES",
            "EPERM",
            "EIO",
            "EMFILE",
            "ENFILE",
            "EBADF",
            "EINVAL",
            "ENOSPC",
            "EDQUOT",
        ].includes(code)
    )
        return null;
    return {
        code: code === "ENOSPC" || code === "EDQUOT" ? "PAYLOAD_DISK_INSUFFICIENT" : "PAYLOAD_IO",
        causeCode: code,
    };
}
/**
 * The exclusive-lock identifier is read bounded through the same link-free held FD and accepts only
 * the short nonce length of the current transaction. It combines with directory and lock inode checks
 * and never interprets an arbitrary same-name JSON or user-writable marker as permission to clean up
 * another directory.
 */
async function readSmall(path: string) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        if ((await handle.stat()).size > 128) throw new Error("LOCK_INVALID");
        return await handle.readFile();
    } finally {
        await handle.close();
    }
}
