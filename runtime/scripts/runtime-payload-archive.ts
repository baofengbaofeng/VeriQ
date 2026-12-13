import { requirePresent } from "@veriq/contracts/required";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { canonicalBytes } from "@veriq/contracts";
import {
    RuntimePayloadError,
    admitRuntimePayloadInputs,
    verifyRuntimePayloadInputs,
    type ExpectedPayloadInputs,
    type Ref,
    type Cleanup,
    type InputInspection,
} from "./runtime-payload-inputs.ts";
import { freeze, limits, relative } from "./runtime-payload-tree.ts";
import { ArchiveTransaction, controlledIoFailure } from "./runtime-payload-transaction.ts";
import { scanTar } from "./runtime-payload-tar.ts";
import { scanZip } from "./runtime-payload-zip.ts";

/**
 * Rejection facts describe only the finite fields the current mature parser has already read and
 * offer no extra parser or configurable admission capability. The type limits the original twelve
 * rejection points, and ordinary bodies and arbitrary exception messages are outside this internal
 * observation contract.
 */
export type ArchiveRejectionFacts = Readonly<{
    archive: "node" | "chrome";
    stage: "TAR_FRAME" | "TAR_METADATA" | "TAR_ENTRY" | "ZIP_ENTRY";
    reason:
        | "TAR_META_EMPTY"
        | "TAR_ENTRY_TYPE"
        | "TAR_HEADER_MODE"
        | "TAR_PAX_TEXT"
        | "TAR_PAX_RECORD"
        | "TAR_PAX_VALUE"
        | "TAR_PAX_ROUNDTRIP"
        | "TAR_GNU_TEXT"
        | "ZIP_METHOD_FLAGS"
        | "ZIP_HOST_TYPE"
        | "ZIP_DIRECTORY_MODE"
        | "ENTRY_MODE_SIZE";
    headerIndex?: number | null;
    memberIndex?: number | null;
    path?: string | Buffer | undefined;
    size?: number;
    rawMode?: number | undefined;
    effectiveMode?: number;
    type?: string | number | undefined;
    effectiveType?: string;
    header?: Buffer;
    metadata?: Buffer | undefined;
    details?: Readonly<Record<string, string | number | boolean | null | undefined>> | undefined;
}>;

/**
 * The private weak table stores only serialized self-owned strings; a frozen exception needs no new
 * field and does not hold a caller's mutable buffer. The first error identity corresponds one-to-one
 * with the first captured event, and another scan cannot pollute this normalization result.
 */
const rejectionLines = new WeakMap<RuntimePayloadError, string>();
const rejectionLineLimit = 96 * 1024;
const rejectionContexts = new WeakMap<ArchiveScan, Omit<ArchiveRejectionFacts, "reason">>();

/**
 * Each scan object's raw-header context lives only in this private weak table, and the adapter writes
 * observed fields before delivering the current member. It never becomes a constructor argument or
 * public result, no current entry is shared across scans, and a capture failure cannot interrupt
 * normal parsing.
 */
export function setArchiveRejectionContext(scan: ArchiveScan, context: Omit<ArchiveRejectionFacts, "reason">): void {
    try {
        rejectionContexts.set(scan, context);
    } catch {
        rejectionContexts.delete(scan);
    }
}

/**
 * Numeric observation distinguishes absence, non-finite values, and finite values beyond safe
 * integers, preventing JSON from silently encoding NaN or Infinity as an ordinary null. The original
 * number is preserved when safe; the classification only locates the rejection reason and does not
 * participate in admission.
 */
function observedNumber(value: number | undefined) {
    return {
        value: value !== undefined && Number.isFinite(value) ? value : null,
        kind:
            value === undefined
                ? "UNDEFINED"
                : Number.isNaN(value)
                  ? "NAN"
                  : value === Infinity
                    ? "POSITIVE_INFINITY"
                    : value === -Infinity
                      ? "NEGATIVE_INFINITY"
                      : Number.isSafeInteger(value)
                        ? "SAFE_INTEGER"
                        : "FINITE_NON_SAFE_INTEGER",
    };
}

/**
 * The capture entry checks each input's hard bound before copying and hashing, then charges the
 * complete JSON plus newline by real UTF8 bytes. A capture failure discards only diagnostics and
 * always preserves the caller's original exception; a truncated sample must never impersonate
 * complete member metadata.
 */
export function attachArchiveRejection(error: unknown, facts: ArchiveRejectionFacts): void {
    try {
        if (
            !(error instanceof RuntimePayloadError) ||
            error.code !== "PAYLOAD_ARCHIVE_UNSUPPORTED" ||
            rejectionLines.has(error)
        )
            return;
        const sample = (bytes: Buffer | undefined, limit: number) => {
            if (bytes === undefined) return null;
            if (bytes.length > limit) throw new Error("DIAGNOSTIC_LIMIT");
            const copy = Buffer.from(bytes);
            return {
                sizeBytes: copy.length,
                sha256: createHash("sha256").update(copy).digest("hex"),
                base64: copy.toString("base64"),
            };
        };
        let path = null;
        if (facts.path !== undefined) {
            if (facts.path.length > 65536 || (typeof facts.path === "string" && Buffer.byteLength(facts.path) > 65536))
                return;
            const bytes = Buffer.from(facts.path);
            if (bytes.length > 65536) return;
            path = {
                sha256: createHash("sha256").update(bytes).digest("hex"),
                sizeBytes: bytes.length,
                encoding: typeof facts.path === "string" ? "UTF8" : "ZIP_RAW_BYTES",
            };
        }
        const details: Record<string, string | number | boolean | null> = {};
        const entries = Object.entries(facts.details ?? {});
        if (entries.length > 32) return;
        for (const [key, value] of entries) {
            if (!/^[A-Za-z][A-Za-z0-9]{0,39}$/.test(key) || (typeof value === "string" && value.length > 128)) return;
            details[key] = value === undefined || (typeof value === "number" && !Number.isFinite(value)) ? null : value;
        }
        if (
            (typeof facts.type === "string" && facts.type.length > 128) ||
            (facts.effectiveType !== undefined && facts.effectiveType.length > 128)
        )
            return;
        const line =
            JSON.stringify({
                kind: "ASSET_ARCHIVE_REJECTION",
                schemaVersion: 1,
                archive: facts.archive,
                stage: facts.stage,
                reason: facts.reason,
                headerIndex: facts.headerIndex ?? null,
                memberIndex: facts.memberIndex ?? null,
                path,
                declaredSize: observedNumber(facts.size),
                rawMode: observedNumber(facts.rawMode),
                effectiveMode: observedNumber(facts.effectiveMode),
                type: facts.type ?? null,
                effectiveType: facts.effectiveType ?? null,
                header: sample(facts.header, 512),
                metadata: sample(facts.metadata, 65536),
                details,
            }) + "\n";
        if (Buffer.byteLength(line) <= rejectionLineLimit) rejectionLines.set(error, line);
    } catch {
        // Capture itself owns no file or stream, so a hash, allocation, or serialization failure only
        // abandons this optional fact. The call site still throws the already selected original
        // exception, and a diagnostic failure never changes its classification, phase, cleanup state,
        // or first-error order.
    }
}

/**
 * Archive rejection diagnostic reading locates private facts only by real exception identity and
 * changes no field or public classification of the frozen exception. It returns null when nothing
 * was actually captured, and the caller must not infer a missing record as scan success or observed
 * members.
 */
export function archiveRejectionLine(error: unknown): string | null {
    return error instanceof RuntimePayloadError ? (rejectionLines.get(error) ?? null) : null;
}

/**
 * Exception normalization after transaction cleanup completes migrates only the private string of
 * the selected first error and does not overwrite the target's existing event or copy other
 * exception facts. The returned object is still the official error just constructed by the caller,
 * with public fields identical to the original constructor arguments.
 */
export function transferArchiveRejection(source: unknown, target: RuntimePayloadError): RuntimePayloadError {
    try {
        const line = archiveRejectionLine(source);
        if (line && target.code === "PAYLOAD_ARCHIVE_UNSUPPORTED" && !rejectionLines.has(target))
            rejectionLines.set(target, line);
    } catch {
        // Migration is an auxiliary operation of exception reporting and holds no resource; a
        // weak-table read or write failure leaves the target exception as-is. A migration exception
        // must never override the actual scan's first error, nor borrow a seemingly complete event
        // from another scan.
    }
    return target;
}

/**
 * The CLI calls this bounded output entry after real cleanup returns, setting the original exit code
 * first and then writing the original public classification and at most one private diagnostic. An
 * output-pipe failure does not change the business first error; the asynchronous error listener
 * belongs only to the CLI reporting stage and never enters the scan lifecycle.
 */
export function emitArchiveFailure(error: RuntimePayloadError, exitCode: number): void {
    process.exitCode = exitCode;
    try {
        process.stderr.on("error", () => {});
        process.stderr.write(`${error.code} phase=${error.phase} cleanup=${error.cleanup}\n`);
        const line = archiveRejectionLine(error);
        if (line) process.stderr.write(line);
    } catch {
        // Diagnostic output is only a reporting attempt for an already completed failure; a closed pipe
        // or synchronous write exception neither restarts the scan nor should escalate into a different
        // business error. The original exit code is already set, stdout stays empty, and no successful
        // result is forged.
    }
}

/**
 * An archive entry keeps the real original path, permissions, and file digest or original link
 * target, and a derived parent directory never impersonates an original archive member. Every nested
 * field is a read-only fact, a logical link gains no physical creation or execution ability from it,
 * and later assembly must re-verify the raw source.
 */
export type ArchiveMember =
    | Readonly<{ path: string; kind: "file"; sizeBytes: number; sha256: string; mode: number }>
    | Readonly<{ path: string; kind: "directory"; mode: number }>
    | Readonly<{ path: string; kind: "link"; target: string; mode: number }>;
/**
 * The intake receipt clearly distinguishes the gzip complete-stream CRC from per-member ZIP CRCs and
 * declares only the local header and data ranges the public API can prove. Expanded bytes include
 * logical targets; streamBytes means the real decompressed stream for tar and the complete original
 * snapshot length for ZIP.
 */
export type IntakeReceipt = Readonly<{
    schemaVersion: 1;
    kind: "RUNTIME_ARCHIVE_INTAKE";
    recipeSha256: string;
    archives: readonly Readonly<{
        kind: "node" | "chrome";
        snapshot: Ref;
        members: readonly ArchiveMember[];
        expandedBytes: number;
        streamBytes: number;
        checks: Readonly<{
            crc: "ZIP_EACH_ENTRY" | "GZIP_STREAM";
            zipLocalDataRanges: "CHECKED" | "NOT_APPLICABLE";
        }>;
    }>[];
}>;
/**
 * A success result only means the archive regular-file tree committed and was rechecked; it is not a
 * Runtime candidate or execution permission. When lock and transaction metadata finalization is
 * incomplete, committed is still reported honestly while cleanup is explicitly INCOMPLETE, and the
 * final directory must not be deleted to fake a rollback.
 */
export type IntakeResult = Readonly<{
    directory: string;
    receiptSha256: string;
    receipt: IntakeReceipt;
    committed: true;
    cleanup: Cleanup;
}>;
/**
 * Stage options accept only an explicit real input root, a controlled output parent, and a single
 * portable candidate name, and no resource budget can be relaxed through options. The cancellation
 * signal is held by fixed reference; the library entry registers no global process event and accepts
 * no caller filesystem or extraction callback.
 */
export type StageOptions = Readonly<{
    inputRoot: string;
    outputParent: string;
    candidateName: string;
    signal?: AbortSignal;
}>;

/**
 * The fixed shared budget accumulates the effective physical paths, links, and content of the five
 * verified trees and two archives together, counting an implicit parent directory once. Declaration
 * admission rejects an impossible plan before reading a huge body, and actual per-chunk length must
 * still equal the same declaration exactly; the caller cannot override the cap.
 */
export class ArchiveBudget {
    private entries = 0;
    private links = 0;
    private bytes = 0;
    private receiptBytes = 0;
    /**
     * The budget seed comes from this run's real verify report; an old report is not accepted as
     * intake capability. The tree's fileBytes still represents only regular files, and logical link
     * target UTF8 bytes are added separately here, avoiding omission or double charging that would
     * change the field's original meaning.
     */
    constructor(report?: InputInspection) {
        if (report)
            for (const tree of Object.values(report.trees))
                this.add(
                    tree.fileCount + tree.directoryCount + tree.linkCount,
                    tree.linkCount,
                    tree.fileBytes + tree.inventory.links.reduce((n, l) => n + Buffer.byteLength(l.target), 0),
                );
    }
    /**
     * Every effective path and actual declared body enters the same cumulative counter, and the
     * allowance is not reset between the two archives. Integers and negative values are also rejected;
     * tests can verify cross-boundary relations with small declarations without allocating multi-GiB
     * files or exposing a production budget knob.
     */
    add(entries: number, links: number, bytes: number) {
        if (
            ![entries, links, bytes].every((n) => Number.isSafeInteger(n) && n >= 0) ||
            this.entries + entries > limits.entries ||
            this.links + links > limits.links ||
            this.bytes + bytes > limits.total
        )
            throw new RuntimePayloadError("PAYLOAD_LIMIT");
        this.entries += entries;
        this.links += links;
        this.bytes += bytes;
    }
    /**
     * Receipt members consume an independent four MiB cap by actual serialized bytes, so an overlong
     * fact set is rejected before any body is extracted. This counts only the member portion; the
     * final complete canonical receipt still checks its total length separately, and temporary
     * serialization always contains only a single small entry bounded by path and target caps.
     */
    member(value: ArchiveMember) {
        this.receiptBytes += Buffer.byteLength(JSON.stringify(value)) + 1;
        if (this.receiptBytes > limits.json) throw new RuntimePayloadError("PAYLOAD_LIMIT");
    }
}

/**
 * An internal scan entry contains only the effective path and real type already interpreted by the
 * mature parser and claims no content digest before the body is read. Both mature archive adapters
 * use the same collector to consume the bounded stream; the caller cannot inject a custom extraction
 * function or choose an arbitrary output path.
 */
export type ScanEntry = Readonly<{
    path: string;
    kind: "file" | "directory" | "link";
    mode: number;
    size: number;
    target?: string;
}>;
/**
 * A single scan table merges actual members with derived parent directories, first scanning
 * completely and then extracting against the same snapshot. Member order, raw mode, type, length,
 * digest, and original target must all match item by item; the second pass never secretly replaces
 * first-pass facts by rescanning an external source.
 */
export class ArchiveScan {
    readonly members: ArchiveMember[] = [];
    readonly effective = new Map<string, { kind: ArchiveMember["kind"]; explicit: boolean }>();
    expandedBytes = 0;
    private cursor = 0;
    private rejectionIndex = 0;
    private readonly cases = new Map<string, string>();
    /**
     * Scan and extraction share the fixed top-level directory and current transaction, and only the
     * second pass obtains the scanned member list. The first pass writes no regular body, the second
     * pass does not re-charge the shared logical budget, but it still compares actual stream length
     * and original digest to detect damage or replacement.
     */
    constructor(
        readonly kind: "node" | "chrome",
        readonly top: string,
        readonly tx: ArchiveTransaction,
        private readonly budget: ArchiveBudget,
        private readonly previous?: ArchiveScan,
    ) {}
    /**
     * Every path first checks its raw portable spelling, then registers case and type identity across
     * all parent components. One explicit directory may fill in a previously derived parent; a
     * duplicate explicit entry, a real child under a link, or a directory-file collision is rejected
     * before any body write.
     */
    private register(path: string, kind: ArchiveMember["kind"], explicit: boolean) {
        relative(path);
        if (path !== this.top && !path.startsWith(this.top + "/")) this.tx.fail("PAYLOAD_PATH");
        let prefix = "";
        const components = path.split("/");
        for (let index = 0; index < components.length; index++) {
            prefix = prefix ? `${prefix}/${components[index]}` : requirePresent(components[index]);
            const leaf = index === components.length - 1,
                requested = leaf ? kind : "directory";
            const prior = this.cases.get(prefix.toLowerCase());
            if (prior !== undefined && prior !== prefix) this.tx.fail("PAYLOAD_COLLISION");
            this.cases.set(prefix.toLowerCase(), prefix);
            const old = this.effective.get(prefix);
            if (old) {
                if (old.kind !== requested || (leaf && explicit && old.explicit)) this.tx.fail("PAYLOAD_COLLISION");
                if (leaf && explicit) old.explicit = true;
            } else {
                this.effective.set(prefix, { kind: requested, explicit: leaf && explicit });
                this.budget.add(1, requested === "link" ? 1 : 0, 0);
            }
        }
    }
    /**
     * Body consumption enforces fixed limits of two GiB per file, zero bytes for a directory, and one
     * thousand twenty-four ASCII bytes for a link. The first pass stores only small link bodies and
     * digests; the second pass writes directly with backpressure into a private regular file, and any
     * stream exceeding the declaration, special permission bit, or digest difference terminates the
     * whole transaction.
     */
    async entry(entry: ScanEntry, chunks: AsyncIterable<Uint8Array>) {
        this.tx.check();
        this.rejectionIndex++;
        if (
            !Number.isSafeInteger(entry.mode) ||
            entry.mode < 0 ||
            entry.mode > 0o777 ||
            !Number.isSafeInteger(entry.size) ||
            entry.size < 0 ||
            entry.size > limits.file
        ) {
            try {
                this.tx.fail(entry.size > limits.file ? "PAYLOAD_LIMIT" : "PAYLOAD_ARCHIVE_UNSUPPORTED");
            } catch (error) {
                const context = rejectionContexts.get(this);
                attachArchiveRejection(error, {
                    ...context,
                    archive: this.kind,
                    stage: this.kind === "node" ? "TAR_ENTRY" : "ZIP_ENTRY",
                    reason: "ENTRY_MODE_SIZE",
                    memberIndex: this.rejectionIndex,
                    path: entry.path,
                    size: entry.size,
                    effectiveMode: entry.mode,
                    type: context?.type,
                    effectiveType: entry.kind,
                    details: {
                        ...context?.details,
                        modeNotInteger: !Number.isSafeInteger(entry.mode),
                        modeNegative: entry.mode < 0,
                        modeHigh: entry.mode > 0o777,
                        sizeNotInteger: !Number.isSafeInteger(entry.size),
                        sizeNegative: entry.size < 0,
                    },
                });
                throw error;
            }
        }
        const path = entry.kind === "directory" && entry.path.endsWith("/") ? entry.path.slice(0, -1) : entry.path;
        if (entry.kind === "directory" && entry.size !== 0) this.tx.fail("PAYLOAD_ARCHIVE_FORMAT");
        if (entry.kind === "link" && entry.size > 1024) this.tx.fail("PAYLOAD_LIMIT");
        if (!this.previous) {
            this.register(path, entry.kind, true);
            if (entry.kind === "file") this.budget.add(0, 0, entry.size);
        }
        const expected = this.previous?.members[this.cursor++];
        if (
            this.previous &&
            (!expected ||
                expected.path !== path ||
                expected.kind !== entry.kind ||
                expected.mode !== entry.mode ||
                (expected.kind === "file" && expected.sizeBytes !== entry.size))
        )
            this.tx.fail("PAYLOAD_SOURCE_CHANGED");
        const digest = createHash("sha256"),
            small: Buffer[] = [];
        let size = 0;
        const consume = async function* (scan: ArchiveScan) {
            for await (const value of chunks) {
                scan.tx.check();
                const chunk = Buffer.from(value);
                size += chunk.length;
                if (size > entry.size || (entry.kind === "link" && size > 1024)) scan.tx.fail("PAYLOAD_LIMIT");
                digest.update(chunk);
                if (entry.kind === "link") small.push(chunk);
                yield chunk;
            }
            if (size !== entry.size) scan.tx.fail("PAYLOAD_ARCHIVE_FORMAT");
        };
        if (this.previous && entry.kind === "file" && expected?.kind === "file")
            await this.tx.write(`trees/${this.kind}/${path}`, consume(this), expected);
        else
            for await (const _chunk of consume(this)) {
                /*
                 * The scan stage only consumes and digests the current chunk; the body is not
                 * accumulated in memory or a temporary file, and only a bounded link target is retained
                 * for the logical-verification stage to compare the original target exactly, avoiding
                 * accidentally caching a huge regular file and bypassing the streaming memory
                 * boundary.
                 */
            }
        let member: ArchiveMember;
        if (entry.kind === "file")
            member = {
                path,
                kind: "file",
                sizeBytes: size,
                sha256: digest.digest("hex"),
                mode: entry.mode,
            };
        else if (entry.kind === "directory") member = { path, kind: "directory", mode: entry.mode };
        else {
            const target = entry.target ?? Buffer.concat(small).toString("utf8");
            relative(target, true);
            if (Buffer.byteLength(target) > 1024 || /[^\x20-\x7e]/.test(target)) this.tx.fail("PAYLOAD_PATH");
            member = { path, kind: "link", target, mode: entry.mode };
            if (!this.previous) this.budget.add(0, 0, Buffer.byteLength(target));
        }
        if (expected && JSON.stringify(member) !== JSON.stringify(expected)) this.tx.fail("PAYLOAD_SOURCE_CHANGED");
        if (!this.previous) this.budget.member(member);
        this.members.push(member);
        this.expandedBytes +=
            member.kind === "file" ? member.sizeBytes : member.kind === "link" ? Buffer.byteLength(member.target) : 0;
        this.tx.check();
    }
    /**
     * After the complete stream ends, the second pass confirms no entry is missing, then derived
     * directories are created for zero-body directories and logical resolution. The explicit member
     * list still contains only actual archive entries; landing needs must not invent an original
     * directory mode or write an unscanned member into the receipt.
     */
    async finish() {
        if (!this.members.length || (this.previous && this.cursor !== this.previous.members.length))
            this.tx.fail("PAYLOAD_ARCHIVE_FORMAT");
        if (this.previous)
            for (const [path, value] of this.previous.effective)
                if (value.kind === "directory") await this.tx.mkdir(`trees/${this.kind}/${path}`);
    }
    /**
     * Links are first resolved component by component inside an explicit root, and each alias
     * following consumes a fixed hop and must end at an existing member. Physical directory edges and
     * directory-alias edges form a bounded graph before iterative cycle checking; a legal repeated
     * alias shares an endpoint without expanding a potentially infinite virtual directory tree.
     */
    links(allowed: readonly Readonly<{ path: string; target: string }>[], frameworkRoots: readonly string[] = []) {
        const links = this.members.filter((m): m is Extract<ArchiveMember, { kind: "link" }> => m.kind === "link");
        const declarations = new Map(
            allowed.map((l) => [this.kind === "chrome" ? l.path.slice("browser/".length) : l.path, l.target]),
        );
        if (declarations.size !== links.length || links.some((l) => declarations.get(l.path) !== l.target))
            this.tx.fail("PAYLOAD_ARCHIVE_LINK");
        const aliases = new Map(links.map((l) => [l.path, l.target])),
            graph = new Map<string, string[]>();
        for (const [path, value] of this.effective) if (value.kind === "directory") graph.set(path, []);
        for (const path of graph.keys()) graph.get(dirname(path))?.push(path);
        for (const link of links) {
            const root =
                this.kind === "node"
                    ? this.top
                    : frameworkRoots
                          .find((r) => link.path.startsWith(r.slice("browser/".length) + "/"))
                          ?.slice("browser/".length);
            if (!root || !graph.has(root) || root.split("/").at(-1) === ".framework")
                this.tx.fail("PAYLOAD_ARCHIVE_LINK");
            let stack = link.path.split("/").slice(0, -1),
                pending = link.target.split("/"),
                hops = 0;
            const floor = root.split("/").length;
            while (pending.length) {
                const component = requirePresent(pending.shift());
                if (component === ".") continue;
                if (component === "..") {
                    if (stack.length <= floor) this.tx.fail("PAYLOAD_ARCHIVE_LINK");
                    stack.pop();
                    continue;
                }
                stack.push(component);
                const path = stack.join("/"),
                    item = this.effective.get(path);
                if (!item) this.tx.fail("PAYLOAD_ARCHIVE_LINK");
                const target = aliases.get(path);
                if (target !== undefined) {
                    if (++hops > 32) this.tx.fail("PAYLOAD_ARCHIVE_LINK");
                    stack.pop();
                    pending = [...target.split("/"), ...pending];
                } else if (pending.length && item.kind !== "directory") this.tx.fail("PAYLOAD_ARCHIVE_LINK");
            }
            const terminal = stack.join("/");
            if ((terminal !== root && !terminal.startsWith(root + "/")) || !this.effective.has(terminal))
                this.tx.fail("PAYLOAD_ARCHIVE_LINK");
            if (graph.has(terminal)) requirePresent(graph.get(dirname(link.path))).push(terminal);
        }
        const marks = new Map<string, number>();
        for (const node of graph.keys()) {
            if (marks.has(node)) continue;
            const work: { path: string; index: number }[] = [{ path: node, index: 0 }];
            marks.set(node, 1);
            while (work.length) {
                const head = requirePresent(work.at(-1)),
                    edges = requirePresent(graph.get(head.path));
                if (head.index === edges.length) {
                    marks.set(head.path, 2);
                    work.pop();
                    continue;
                }
                const next = requirePresent(edges[head.index++]);
                if (marks.get(next) === 1) this.tx.fail("PAYLOAD_ARCHIVE_LINK");
                if (!marks.has(next)) {
                    marks.set(next, 1);
                    work.push({ path: next, index: 0 });
                }
            }
        }
    }
}

/**
 * The single intake entry synchronously obtains private recipe bytes, independent policy, and option
 * scalars before starting real verification, and runs the second private regular extraction only
 * after fully scanning both independent snapshots. There is no install, input execution, signing,
 * or Runtime role promotion; success delivers only re-verifiable archive-seal facts.
 */
export async function intakeRuntimeArchives(
    bytes: Uint8Array,
    expected: ExpectedPayloadInputs,
    options: StageOptions,
): Promise<IntakeResult> {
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
    const tx = new ArchiveTransaction(inputRoot, outputParent, candidateName, signal);
    let verified = false;
    try {
        const report = await verifyRuntimePayloadInputs(admitted.bytes, admitted.expected, {
            inputRoot,
            ...(signal ? { signal } : {}),
        });
        verified = true;
        tx.check();
        await tx.initialize();
        await tx.observeSources(report);
        const budget = new ArchiveBudget(report);
        await tx.plan(report.recipe.node.file.sizeBytes + report.recipe.chrome.file.sizeBytes, 2);
        await tx.snapshot(report.recipe.node.file, "snapshots/node.tar.gz");
        await tx.snapshot(report.recipe.chrome.file, "snapshots/chrome.zip");
        const scans = [
            new ArchiveScan("node", report.recipe.node.topDirectory, tx, budget),
            new ArchiveScan("chrome", report.recipe.chrome.topDirectory, tx, budget),
        ] as const;
        const nodeStreamBytes = await scanTar(join(tx.scratch, "snapshots/node.tar.gz"), scans[0]);
        await scanZip(join(tx.scratch, "snapshots/chrome.zip"), scans[1], report.recipe.chrome.file.sizeBytes);
        scans[0].links(report.nodeReceipt.inputLinks);
        /**
         * Each declared Framework root first checks the independent layout's explicit prefix and
         * non-empty name, and admission cannot depend on whether that root happens to contain a link.
         * Per-hop physical root and directory graph checks are still performed by the original link
         * flow; an empty link set no longer bypasses the naming policy added here.
         */
        const frameworkPrefix = `${report.chromeLayout.layout.bundlePath}/Contents/Frameworks/`;
        for (const root of report.chromeLayout.layout.frameworkRoots) {
            const name = root.slice(frameworkPrefix.length);
            if (!root.startsWith(frameworkPrefix) || name.includes("/") || !/^.+\.framework$/.test(name))
                tx.fail("PAYLOAD_ARCHIVE_LINK");
        }
        scans[1].links(report.chromeLayout.layout.allowedLinks, report.chromeLayout.layout.frameworkRoots);
        if (
            scans[0].effective.get(report.nodeReceipt.nodeMember)?.kind !== "file" ||
            scans[0].effective.get(report.nodeReceipt.npmRoot)?.kind !== "directory" ||
            scans[1].effective.get(report.chromeLayout.layout.executablePath.slice("browser/".length))?.kind !== "file"
        )
            tx.fail("PAYLOAD_ARCHIVE_LINK");
        const entries = scans.reduce((n, scan) => n + scan.effective.size, 0);
        await tx.plan(
            scans.reduce(
                (n, scan) => n + scan.members.reduce((sum, m) => sum + (m.kind === "file" ? m.sizeBytes : 0), 0),
                0,
            ),
            entries,
        );
        await scanTar(
            join(tx.scratch, "snapshots/node.tar.gz"),
            new ArchiveScan("node", scans[0].top, tx, budget, scans[0]),
        );
        await scanZip(
            join(tx.scratch, "snapshots/chrome.zip"),
            new ArchiveScan("chrome", scans[1].top, tx, budget, scans[1]),
            report.recipe.chrome.file.sizeBytes,
        );
        await tx.finishSources();
        await verifyRuntimePayloadInputs(admitted.bytes, admitted.expected, {
            inputRoot,
            ...(signal ? { signal } : {}),
        });
        tx.check();
        await tx.finishSources();
        await tx.audit();
        const receipt: IntakeReceipt = freeze({
            schemaVersion: 1,
            kind: "RUNTIME_ARCHIVE_INTAKE",
            recipeSha256: admitted.recipeSha256,
            archives: scans.map((scan) => ({
                kind: scan.kind,
                snapshot: {
                    ...report.recipe[scan.kind].file,
                    path: scan.kind === "node" ? "snapshots/node.tar.gz" : "snapshots/chrome.zip",
                },
                members: scan.members,
                expandedBytes: scan.expandedBytes,
                streamBytes: scan.kind === "node" ? nodeStreamBytes : report.recipe.chrome.file.sizeBytes,
                checks: {
                    crc: scan.kind === "node" ? "GZIP_STREAM" : "ZIP_EACH_ENTRY",
                    zipLocalDataRanges: scan.kind === "node" ? "NOT_APPLICABLE" : "CHECKED",
                },
            })),
        });
        const content = canonicalBytes(receipt);
        if (content.length > limits.json) tx.fail("PAYLOAD_LIMIT");
        const fact = await tx.write("archive-intake.json", once(content));
        const cleanup = await tx.publish();
        return freeze({
            directory: tx.directory,
            receiptSha256: fact.sha256,
            receipt,
            committed: true,
            cleanup,
        });
    } catch (error) {
        const cleanup = await tx.cleanup();
        if (!verified && error instanceof RuntimePayloadError) throw error;
        if (error instanceof RuntimePayloadError)
            throw new RuntimePayloadError(
                error.code,
                error.causeCode,
                cleanup === "NOT_NEEDED" ? error.cleanup : cleanup,
                {
                    phase: error.phase === "INPUTS" && error.candidateDirectory === null ? tx.phase : error.phase,
                    candidateDirectory: tx.directory,
                },
            );
        const known = controlledIoFailure(error);
        return tx.fail(
            signal?.aborted ? "PAYLOAD_CANCELLED" : (known?.code ?? "PAYLOAD_IO"),
            cleanup,
            known?.causeCode ?? null,
        );
    }
}
/**
 * Small canonical receipts use the same streaming write and fsync path rather than an extra lenient
 * file-write shortcut. A single-block source is already bounded by four MiB and is not used to cache
 * archive bodies; all regular files are still bound by transaction-exclusive permission and final
 * re-verification.
 */
async function* once(bytes: Uint8Array) {
    yield bytes;
}
