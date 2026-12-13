import { requirePresent } from "@veriq/contracts/required";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, readlink } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import type {
    Ref,
    TreeInventory,
    BoundTree,
    TreeKind,
    PayloadErrorCode,
    Cleanup,
    Phase,
} from "./runtime-payload-inputs.ts";

/**
 * Verification exceptions carry only a fixed English classification and controlled system error code
 * and do not retain an original exception that might contain input bodies. No input stage creates a
 * candidate directory, and cancellation timeout may only explicitly report that handle closure is
 * not yet confirmed.
 */
export class RuntimePayloadError extends Error {
    readonly phase: Phase;
    readonly candidateDirectory: string | null;
    /**
     * Error construction keeps only the fixed classification, phase, and controlled causeCode, and the
     * instance is then frozen to prevent a caller from rewriting diagnostic branches. There is no raw
     * cause or arbitrary message; trailing context copies the phase and candidate-directory scalar,
     * and legacy calls keep the input phase and empty directory without confusing the real
     * transaction's cleanup facts.
     */
    constructor(
        public readonly code: PayloadErrorCode,
        public readonly causeCode: string | null = null,
        public readonly cleanup: Cleanup = "NOT_NEEDED",
        context?: Readonly<{ phase: Phase; candidateDirectory: string | null }>,
    ) {
        super(code);
        this.name = "RuntimePayloadError";
        this.phase = context?.phase ?? "INPUTS";
        this.candidateDirectory = context?.candidateDirectory ?? null;
        Object.freeze(this);
    }
}
/**
 * Fixed input budgets are enforced separately during declaration parsing and real reading and cannot
 * be relaxed by the caller through options. The five trees share cumulative member and content
 * counts, while a single JSON and a single package body are additionally protected by smaller
 * caps.
 */
export const limits = Object.freeze({
    json: 4 * 1024 ** 2,
    package: 1024 ** 2,
    javascript: 16 * 1024 ** 2,
    javascriptTotal: 64 * 1024 ** 2,
    file: 2 * 1024 ** 3,
    entries: 40000,
    links: 1024,
    total: 16 * 1024 ** 3,
    evidence: 64 * 1024 ** 2,
    instances: 4000,
    edges: 20000,
    bins: 2000,
});
/**
 * Known source and tree members select the smaller content category by semantic filename, with
 * package.json taking precedence over ordinary JSON, while a regular binary keeps two GiB. Archive
 * references do not go through this classification, preventing an arbitrary archive filename from
 * being mistaken for a JSON document limit.
 * The same classification function serves both declaration precheck and the first actual stream
 * read; the limit cannot be added only later during package or engine decoding.
 */
export function contentLimit(path: string): number {
    return path.split("/").at(-1) === "package.json"
        ? limits.package
        : path.endsWith(".json")
          ? limits.json
          : limits.file;
}
/**
 * A set of known source or complete tree inventory first checks category declarations uniformly,
 * then starts reading any member body, preventing a later over-limit member from being masked by an
 * earlier file-size error. The actual stream still uses the same category cap and accumulates real
 * bytes separately; declaration checking does not replace content verification.
 */
export function admitContent(files: readonly Ref[]) {
    for (const file of files) if (file.sizeBytes > contentLimit(file.path)) fail("PAYLOAD_LIMIT");
}
/**
 * The internal failure entry constructs only the official fixed classification and concatenates no
 * input path, body, or underlying exception message. All modules share this entry, preventing a
 * graph-verification branch from accidentally leaking untrusted JSON or system error strings.
 */
export function fail(code: PayloadErrorCode): never {
    throw new RuntimePayloadError(code);
}
/**
 * System-error mapping allows only explicitly enumerated errno classifications, and an unknown
 * exception also becomes a fixed IO rejection. Cancellation and official contract errors pass
 * through as-is, but an arbitrary object's message or stack is never attached to the public error.
 */
export function io(error: unknown): never {
    if (error instanceof RuntimePayloadError) throw error;
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    const allowed = new Set([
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
    ]);
    throw new RuntimePayloadError("PAYLOAD_IO", typeof code === "string" && allowed.has(code) ? code : null);
}
/**
 * Raw-byte digests are uniformly delegated to Node crypto, avoiding a homemade cryptographic
 * implementation or evidence identity changing through JSON re-encoding. Canonical entries require
 * the caller to explicitly apply the existing canonicalBytes first; implicit conversion must not
 * happen here.
 */
export const sha = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
/**
 * Deep freezing traverses only data that has completed structural validation, freezing all subarrays
 * and objects to prevent policy modification during async work. The function accepts no cyclic host
 * object, and AbortSignal is always snapshotted separately as a fixed reference.
 */
export function freeze<T>(value: T): T {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
    }
    return value;
}
/**
 * JSON decoding checks the fixed byte cap first, then uses strict UTF8, accepting neither
 * replacement-character repair nor implicit BOM leniency. A parse exception returns only a fixed
 * input error, preventing engine diagnostics from echoing untrusted body fragments to the user.
 */
export function decode(value: Uint8Array): unknown {
    if (value.byteLength > limits.json) fail("PAYLOAD_LIMIT");
    try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value));
    } catch {
        fail("PAYLOAD_INPUT_INVALID");
    }
}
/**
 * Paths must keep the raw portable ASCII spelling and reject dot components, device names, ASAR, and
 * platform-dangerous symbols. A link target permits dot components only in its separate context; a
 * path is never normalized first and then treated as a safe member despite being out of bounds.
 */
export function relative(value: unknown, link = false): string {
    if (typeof value !== "string") fail("PAYLOAD_INPUT_INVALID");
    if (!value) fail("PAYLOAD_PATH");
    const parts = value.split("/");
    if (Buffer.byteLength(value) > 1024 || parts.length > 64) fail("PAYLOAD_LIMIT");
    for (const part of parts) {
        if (link && (part === "." || part === "..")) continue;
        if (Buffer.byteLength(part) > 255) fail("PAYLOAD_LIMIT");
        if (
            !part ||
            part.normalize("NFC") !== part ||
            /[^\x20-\x7e]/.test(part) ||
            /[\\:<>"|?*]/.test(part) ||
            /[. ]$/.test(part) ||
            part === "." ||
            part === ".." ||
            /\.asar$/i.test(part) ||
            /^(con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])$/i.test(requirePresent(part.split(".")[0]).trimEnd())
        )
            fail("PAYLOAD_PATH");
    }
    return value;
}
/**
 * The path set also registers cumulative parent-component case identity, catching the hidden conflict
 * between A/x and a/y. Complete members may not repeat; a physical parent directory may be shared by
 * several children but must appear explicitly in the inventory directory set.
 */
export function paths(values: readonly string[], directories?: readonly string[]) {
    const seen = new Set<string>(),
        prefixes = new Map<string, string>();
    for (const path of values) {
        relative(path);
        if (seen.has(path)) fail("PAYLOAD_COLLISION");
        seen.add(path);
        let prefix = "";
        for (const part of path.split("/")) {
            prefix = prefix ? `${prefix}/${part}` : part;
            const key = prefix.toLowerCase(),
                prior = prefixes.get(key);
            if (prior !== undefined && prior !== prefix) fail("PAYLOAD_COLLISION");
            prefixes.set(key, prefix);
        }
        if (directories) {
            let parent = dirname(path);
            while (parent !== ".") {
                if (!directories.includes(parent)) fail("PAYLOAD_TREE_MISMATCH");
                parent = dirname(parent);
            }
        }
    }
}
/**
 * Identity comparison includes inode, device, permissions, link count, exact length, and nanosecond
 * modification time, and path existence does not substitute for the same source. This detects
 * observed replacement and change; pure JavaScript makes no promise against malicious same-UID
 * concurrent replacement of a parent path.
 */
function same(a: BigIntStats, b: BigIntStats) {
    return (
        a.dev === b.dev &&
        a.ino === b.ino &&
        a.mode === b.mode &&
        a.nlink === b.nlink &&
        a.size === b.size &&
        a.mtimeNs === b.mtimeNs &&
        a.ctimeNs === b.ctimeNs
    );
}

/**
 * Evidence-role admission and successful read-back reporting are maintained separately, and the
 * fixed sixty-four MiB cumulative budget cannot be overwritten by the caller. This internal component
 * is consumed by the real Ref reader; declaration-level tests can directly check large-length
 * relations without creating equally sized disk files.
 */
export class EvidenceBudget {
    private readonly admitted = new Map<string, Ref>();
    private bytes = 0;
    /**
     * Evidence declarations for the same path must keep the same length and digest, and a repeated
     * reference must not be charged twice or regain budget by substituting a digest. This admission
     * records declarations only; facts actually read are still registered separately by reader.checked
     * after a successful read.
     */
    admit(ref: Ref, budgeted: boolean) {
        if (!budgeted) return;
        const previous = this.admitted.get(ref.path);
        if (previous && (previous.sizeBytes !== ref.sizeBytes || previous.sha256 !== ref.sha256))
            fail("PAYLOAD_RECEIPT_MISMATCH");
        if (previous) return;
        const next = this.bytes + ref.sizeBytes;
        if (next > limits.evidence) fail("PAYLOAD_LIMIT");
        this.admitted.set(ref.path, { ...ref });
        this.bytes = next;
    }
}
/**
 * Each verification owns an exclusive read-only context with its own identity snapshot and stream
 * handles, registers no process-level listener, and creates no scratch directory. External
 * references and tree members are admitted separately, avoiding a receipt self-hash cycle or read
 * scope expansion through link dereference.
 */
export class InputReader {
    readonly checked = new Map<string, Ref>();
    private readonly observations = new Map<string, BigIntStats>();
    private readonly identities = new Set<string>();
    private readonly scripts = new Map<string, number>();
    private scriptBytes = 0;
    private entries = 0;
    private links = 0;
    private fileBytes = 0;
    private readonly evidenceBudget = new EvidenceBudget();
    /**
     * The context fixes a single absolute input root and the same cancellation signal, and the tree
     * root list only blocks evidence from entering the inventory interior. All mutable counters and
     * identity snapshots are exclusive to this verification; fixed budgets cannot be relaxed through
     * external options or inherited from a previous report.
     */
    constructor(
        readonly root: string,
        readonly signal: AbortSignal | undefined,
        private readonly trees: readonly string[],
    ) {}
    /**
     * Cancellation checks run around every await and every read chunk, and new file admission stops
     * after the first abort. The library does not control process exit; the CLI uses the same signal
     * and an independent deadline to report a not-yet-confirmed close state.
     */
    abort() {
        if (this.signal?.aborted) fail("PAYLOAD_CANCELLED");
    }
    /**
     * The input root permits Chinese characters and spaces, but every ancestor level must be an
     * actual directory and must not pass through a symlink or ASAR. Member-root safe permissions are
     * checked separately; host system-root permissions do not follow inventory subdirectory
     * permission rules.
     */
    async initialize() {
        this.abort();
        if (
            typeof this.root !== "string" ||
            !isAbsolute(this.root) ||
            this.root.includes("\0") ||
            this.root.split(/[\\/]/).some((p) => p === "." || p === ".." || /\.asar$/i.test(p)) ||
            !constants.O_NOFOLLOW ||
            !constants.O_NONBLOCK
        )
            fail("PAYLOAD_PATH");
        let current = parse(this.root).root;
        for (const part of resolve(this.root).slice(current.length).split("/").filter(Boolean)) {
            current = join(current, part);
            const info = await this.stat(current);
            if (!info.isDirectory() || info.isSymbolicLink()) fail("PAYLOAD_PATH");
        }
        const rootInfo = await this.stat(this.root);
        if (!rootInfo.isDirectory() || ![0o700, 0o755, 0o555].includes(Number(rootInfo.mode & 0o7777n)))
            fail("PAYLOAD_PATH");
        this.observe(this.root, rootInfo);
    }
    /**
     * Path observation may only keep the same identity; repeated reading is not a retry-repair
     * mechanism, and any before/after inconsistency is rejected. Thus when several Refs share a
     * parent directory, a later snapshot cannot overwrite the earlier change evidence either.
     */
    private observe(path: string, info: BigIntStats) {
        const prior = this.observations.get(path);
        if (prior && !same(prior, info)) fail("PAYLOAD_SOURCE_CHANGED");
        this.observations.set(path, info);
    }
    /**
     * The lstat wrapper checks cancellation immediately after await returns, then maps unknown system
     * exceptions to controlled errors. It never follows a final symbolic link and never treats a
     * missing file as acceptable optional content automatically.
     */
    private async stat(path: string) {
        this.abort();
        try {
            const result = await lstat(path, { bigint: true });
            this.abort();
            return result;
        } catch (error) {
            io(error);
        }
    }
    /**
     * Every file admission re-confirms all parent directories below the input root, rejecting evidence
     * or source paths that pass through a link. Parent snapshots are compared again at finalization;
     * checking only the last file descriptor while ignoring observed parent-path changes is not
     * allowed.
     */
    private async parents(path: string) {
        let current = this.root;
        const rootInfo = await this.stat(current);
        this.observe(current, rootInfo);
        for (const part of path.split("/").slice(0, -1)) {
            current = join(current, part);
            const info = await this.stat(current);
            if (!info.isDirectory() || ![0o700, 0o755, 0o555].includes(Number(info.mode & 0o7777n)))
                fail("PAYLOAD_PATH");
            this.observe(current, info);
        }
    }
    /**
     * A Ref may lie only outside the five input trees and bind a single-link regular file, and a
     * repeated path must keep the same digest and length. Only deduplicated Refs actually read enter
     * checkedEvidence; a declared but unread blob is never recorded.
     */
    async ref(
        ref: Ref,
        collect = false,
        limit = collect ? limits.json : limits.evidence,
        budgeted = limit !== limits.file,
    ): Promise<Buffer> {
        relative(ref.path);
        if (this.trees.some((root) => ref.path === root || ref.path.startsWith(root + "/"))) fail("PAYLOAD_PATH");
        const prior = this.checked.get(ref.path);
        if (prior && (prior.sha256 !== ref.sha256 || prior.sizeBytes !== ref.sizeBytes))
            fail("PAYLOAD_RECEIPT_MISMATCH");
        this.evidenceBudget.admit(ref, budgeted);
        const content = await this.read(ref.path, ref, limit, collect);
        this.checked.set(ref.path, {
            path: ref.path,
            sizeBytes: ref.sizeBytes,
            sha256: ref.sha256,
        });
        return content;
    }
    /**
     * Member reading uses fixed sixty-four KiB chunks and rejects an over-declaration or category
     * budget before opening, while actual counting is still separately bounded. A digest is accepted
     * only when before/after held-FD fstat and path lstat all match; finally closes this handle.
     */
    private async read(
        path: string,
        ref: Ref,
        limit: number,
        collect: boolean,
        mode?: number,
        raw = false,
        captureLimit = limit,
    ): Promise<Buffer> {
        this.abort();
        relative(path);
        if (ref.sizeBytes > limit) fail("PAYLOAD_LIMIT");
        await this.parents(path);
        const full = join(this.root, path),
            before = await this.stat(full);
        if (
            !before.isFile() ||
            before.nlink !== 1n ||
            before.ino === 0n ||
            !(mode === undefined ? (raw ? [0o400, 0o600, 0o444, 0o644] : [0o444, 0o644]) : [mode]).includes(
                Number(before.mode & 0o7777n),
            )
        )
            fail("PAYLOAD_TREE_MISMATCH");
        if (before.size > BigInt(limit)) fail("PAYLOAD_LIMIT");
        if (before.size !== BigInt(ref.sizeBytes)) fail("PAYLOAD_TREE_MISMATCH");
        this.observe(full, before);
        let handle: import("node:fs/promises").FileHandle | undefined;
        try {
            handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            this.abort();
            if (!same(before, await handle.stat({ bigint: true }))) fail("PAYLOAD_SOURCE_CHANGED");
            this.abort();
            const digest = createHash("sha256"),
                chunks: Buffer[] = [];
            let size = 0;
            for await (const value of handle.createReadStream({
                autoClose: false,
                highWaterMark: 64 * 1024,
                signal: this.signal,
            })) {
                this.abort();
                const chunk = value as Buffer;
                size += chunk.length;
                if (size > limit || size > ref.sizeBytes) fail("PAYLOAD_LIMIT");
                digest.update(chunk);
                if (collect && size - chunk.length < captureLimit)
                    chunks.push(chunk.subarray(0, Math.min(chunk.length, captureLimit - (size - chunk.length))));
            }
            this.abort();
            if (!same(before, await handle.stat({ bigint: true }))) fail("PAYLOAD_SOURCE_CHANGED");
            this.abort();
            if (!same(before, await this.stat(full))) fail("PAYLOAD_SOURCE_CHANGED");
            if (size !== ref.sizeBytes || (!raw && digest.digest("hex") !== ref.sha256)) fail("PAYLOAD_TREE_MISMATCH");
            return collect ? Buffer.concat(chunks, Math.min(size, captureLimit)) : Buffer.alloc(0);
        } catch (error) {
            this.abort();
            return io(error);
        } finally {
            if (handle)
                try {
                    await handle.close();
                } catch (error) {
                    io(error);
                }
        }
    }
    /**
     * The CLI outer JSON has no digest declaration yet, so it can only be read in a real-size-bounded
     * way with before/after identity checked, and the core entry then matches the independent recipe
     * hash. This internal method produces no checkedEvidence and does not let a caller disguise an
     * unbound file as a verified Ref.
     */
    async input(path: string) {
        relative(path);
        await this.parents(path);
        const info = await this.stat(join(this.root, path));
        if (info.size < 0n || info.size > BigInt(limits.json)) fail("PAYLOAD_LIMIT");
        return this.read(path, { path, sizeBytes: Number(info.size), sha256: "" }, limits.json, true, undefined, true);
    }
    /**
     * When a verified tree member needs a JSON or JavaScript body, the same identity is reread under
     * the smaller cap; content is never obtained implicitly from an unbounded cache. Repeated reading
     * does not re-accumulate tree size, since the initial complete enumeration already verified every
     * file independently.
     */
    member(tree: BoundTree, ref: Ref, limit = limits.json) {
        return this.read(
            `${tree.root}/${ref.path}`,
            ref,
            Math.min(limit, contentLimit(ref.path)),
            true,
            (ref as { mode?: number }).mode ?? 0o644,
        );
    }
    /**
     * Required AST files first have their declarations checked centrally under a sixteen MiB per-file
     * and sixty-four MiB total budget before any tree body read. The plan stores only path and length,
     * keeps no AST, and rereading the same source cannot expand the frozen declaration length.
     * This is called after all inventory reads, so a later tree exceeding the total can still be
     * rejected before reading.
     */
    planScripts(tree: BoundTree, files: readonly Ref[]) {
        for (const file of files) {
            const path = `${tree.root}/${file.path}`;
            if (file.sizeBytes > limits.javascript) fail("PAYLOAD_LIMIT");
            const prior = this.scripts.get(path);
            if (prior !== undefined && prior !== file.sizeBytes) fail("PAYLOAD_SOURCE_CHANGED");
            if (prior === undefined) {
                this.scripts.set(path, file.sizeBytes);
                this.scriptBytes += file.sizeBytes;
                if (this.scriptBytes > limits.javascriptTotal) fail("PAYLOAD_LIMIT");
            }
        }
    }
    /**
     * An AST-requiring body may be read only in verified declaration order, and the per-file cap is
     * independent of the four MiB JSON budget. The upper layer releases the previous syntax tree as
     * soon as each parse ends, never accumulating the entire entry and execution code set
     * concurrently.
     */
    script(tree: BoundTree, ref: Ref) {
        this.planScripts(tree, [ref]);
        return this.read(
            `${tree.root}/${ref.path}`,
            ref,
            limits.javascript,
            true,
            (ref as { mode?: number }).mode ?? 0o644,
        );
    }
    /**
     * A bin shebang needs only bounded first-line information and must not collect the whole large JS
     * body into memory or misuse the AST cap. The full-file digest and identity are still rechecked
     * byte by byte, keeping only the first two hundred fifty-six bytes for the fixed interpreter
     * check.
     */
    header(tree: BoundTree, ref: Ref) {
        return this.read(
            `${tree.root}/${ref.path}`,
            ref,
            limits.file,
            true,
            (ref as { mode?: number }).mode ?? 0o644,
            false,
            256,
        );
    }
    /**
     * Complete tree enumeration compares explicit inventory item by item, with directory, file, and
     * bounded logical-link sets mutually exclusive. The five trees share budgets and the inode set; a
     * missing member, extra empty directory, hardlink, special file, or unsafe permission blocks
     * immediately.
     */
    async tree(tree: BoundTree, inventory: TreeInventory, kind: TreeKind) {
        admitContent(inventory.files);
        const all = [
            ...inventory.directories,
            ...inventory.files.map((f) => f.path),
            ...inventory.links.map((l) => l.path),
        ];
        paths(all, inventory.directories);
        if (kind !== "dependencies" && inventory.links.length) fail("PAYLOAD_TREE_MISMATCH");
        this.entries += all.length;
        this.links += inventory.links.length;
        for (const file of inventory.files) {
            this.fileBytes += file.sizeBytes;
            if (file.sizeBytes > limits.file) fail("PAYLOAD_LIMIT");
        }
        if (this.entries > limits.entries || this.links > limits.links || this.fileBytes > limits.total)
            fail("PAYLOAD_LIMIT");
        const files = new Map(inventory.files.map((f) => [f.path, f])),
            links = new Map(inventory.links.map((l) => [l.path, l]));
        const expected = new Set(all);
        const seen = new Set<string>();
        const walk = async (path: string) => {
            this.abort();
            const full = join(this.root, tree.root, path),
                info = await this.stat(full);
            if (!info.isDirectory() || ![0o555, 0o755].includes(Number(info.mode & 0o7777n)))
                fail("PAYLOAD_TREE_MISMATCH");
            this.observe(full, info);
            for await (const entry of await opendir(full)) {
                this.abort();
                const name = entry.name;
                relative(name);
                const member = path ? `${path}/${name}` : name;
                if (!expected.has(member)) fail("PAYLOAD_TREE_MISMATCH");
                seen.add(member);
                const child = await this.stat(join(full, name));
                if (child.isDirectory()) {
                    if (!inventory.directories.includes(member)) fail("PAYLOAD_TREE_MISMATCH");
                    await walk(member);
                } else if (child.isSymbolicLink()) {
                    const link = links.get(member);
                    if (!link) fail("PAYLOAD_TREE_MISMATCH");
                    relative(link.target, true);
                    const target = await readlink(join(full, name));
                    this.abort();
                    if (target !== link.target) fail("PAYLOAD_TREE_MISMATCH");
                    this.observe(join(full, name), child);
                } else {
                    const file = files.get(member);
                    if (!file || !child.isFile() || child.nlink !== 1n) fail("PAYLOAD_TREE_MISMATCH");
                    const key = `${child.dev}:${child.ino}`;
                    if (this.identities.has(key)) fail("PAYLOAD_TREE_MISMATCH");
                    this.identities.add(key);
                    await this.read(`${tree.root}/${member}`, file, contentLimit(file.path), false, file.mode);
                }
            }
        };
        await this.parents(`${tree.root}/placeholder`);
        await walk("");
        if (seen.size !== expected.size) fail("PAYLOAD_TREE_MISMATCH");
        return {
            fileCount: inventory.files.length,
            directoryCount: inventory.directories.length,
            linkCount: inventory.links.length,
            fileBytes: inventory.files.reduce((n, f) => n + f.sizeBytes, 0),
        };
    }
    /**
     * Before returning the report, all source and directory identities are re-observed, and directory
     * mtime and ctime changes can catch additions missed during finalization. Verification does not
     * retry until success on a change, nor package this static observation as long-term executable
     * capability.
     */
    async finish() {
        for (const [path, before] of this.observations) {
            const after = await this.stat(path);
            if (!same(before, after)) fail("PAYLOAD_SOURCE_CHANGED");
        }
        this.abort();
    }
}
