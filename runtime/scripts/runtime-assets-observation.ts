import { requirePresent } from "@veriq/contracts/required";
import { RuntimePayloadError, type Arch, type Ref, type Cleanup } from "./runtime-payload-inputs.ts";
import { canonicalBytes } from "@veriq/contracts";
import { createHash } from "node:crypto";
import { constants, open as openFd } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, basename, join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { fromFdPromise, type Entry, type ZipFile } from "yauzl";
import { InputReader, decode, fail, freeze, relative, sha, limits } from "./runtime-payload-tree.ts";
import { ArchiveTransaction, controlledIoFailure } from "./runtime-payload-transaction.ts";
import {
    ArchiveScan,
    ArchiveBudget,
    transferArchiveRejection,
    type StageOptions,
    type ArchiveMember,
} from "./runtime-payload-archive.ts";
import { scanTar } from "./runtime-payload-tar.ts";
import { scanZip, trackZipClosure, closeUntransferredZipFd } from "./runtime-payload-zip.ts";

/**
 * The fixed-version description expresses only the bounded download constraints of this development
 * observation; the Node raw digest comes from the saved HTTPS checksum text, while Chrome has only an
 * observed length. It accepts no mirror, version, or trust override, and any source change must
 * re-acquire evidence and be independently reviewed.
 */
export const OFFICIAL_ASSETS = freeze({
    checksum: {
        url: "https://nodejs.org/dist/v24.22.1/SHASUMS256.txt",
        sizeBytes: 3171,
        sha256: "fdfbffc969c0f604beff0124d409b33a43b53f5c681d6220f80023e0d6df9dc4",
    },
    x64: {
        nodeBytes: 54382566,
        nodeSha: "d132557e7ee2b85af08b0c8c34338e65c6430f2238d01f727728ef42dc83b035",
        chromeBytes: 212863194,
    },
    arm64: {
        nodeBytes: 53062778,
        nodeSha: "89c682593d76cd44233fa53b1563264e7de9cbb189cad169135c5b4fadfbc0a7",
        chromeBytes: 199683801,
    },
});
const entry = new URL(import.meta.resolve("@veriq/contracts"));
/**
 * The twenty sources locate real host bytes by actual module URL, and contracts must follow this
 * run's real resolution entry rather than a guessed workspace copy. Key names keep the repository
 * context; comparison proves only controlled-checkout consistency, not loaded machine code or
 * third-party dependency provenance.
 */
export const ASSET_SOURCES = freeze([
    ...[
        "runtime-assets-observation.ts",
        "runtime-assets-acquisition.ts",
        "observe-macos-runtime-assets.mjs",
        "acquire-macos-runtime-assets.mjs",
        ...["archive", "tar", "zip", "transaction", "inputs", "tree", "receipts", "graph"].map(
            (n) => `runtime-payload-${n}.ts`,
        ),
    ].map((n) => ({ path: `runtime/scripts/${n}`, url: new URL(n, import.meta.url).href })),
    ...["manifest-v2", "node-version"].map((n) => ({
        path: `runtime/src/distribution/${n}.ts`,
        url: new URL(`../src/distribution/${n}.ts`, import.meta.url).href,
    })),
    { path: "packages/contracts/src/index.ts", url: entry.href },
    { path: "packages/contracts/src/required.ts", url: new URL("required.ts", entry).href },
    { path: "packages/contracts/src/validators.ts", url: new URL("validators.ts", entry).href },
    {
        path: "packages/contracts/schemas/platform-v1.schema.json",
        url: new URL("../schemas/platform-v1.schema.json", entry).href,
    },
    { path: "pnpm-lock.yaml", url: new URL("../../pnpm-lock.yaml", import.meta.url).href },
    {
        path: ".github/workflows/runtime-payload-macos.yml",
        url: new URL("../../.github/workflows/runtime-payload-macos.yml", import.meta.url).href,
    },
]);
/**
 * Source observation saves the declared commit and evidence reference, and the association between the
 * commit and the real CI checkout must be corroborated by the workflow and external review. Evidence
 * must be a regular file inside the fixed input root; a JSON self-reported commit never thereby
 * becomes Git provenance certification or later execution permission.
 */
export type SourceObservation = Readonly<{ commit: string; evidence: Ref }>;
/**
 * Source facts bind this run's twenty actual host files verbatim and record CI-run and tool
 * observations; every field is required and no extra property is allowed. These values are for
 * external CI fact cross-checking; a single JSON never claims run identity or publisher authenticity
 * has been verified.
 */
export type SourceFacts = Readonly<{
    schemaVersion: 1;
    kind: "ASSET_OBSERVER_SOURCE";
    commit: string;
    runId: string;
    runAttempt: number;
    arch: Arch;
    osVersion: string;
    nodeVersion: "24.22.1";
    nodeSha256: string;
    files: readonly Ref[];
}>;
/**
 * A single redirect fact stores only the approved URL, status, explicit location, and length, and a
 * null must still appear literally to avoid omission semantics. The response header bag, credentials,
 * error bodies, and arbitrary remote messages never enter a successful acquisition record or stable
 * diagnostics.
 */
export type Hop = Readonly<{
    url: string;
    status: 200 | 301 | 302 | 303 | 307 | 308;
    location: string | null;
    contentLength: number | null;
}>;
/**
 * A body reference in an acquisition fact is always interpreted against the acquisition artifact
 * root, even if the record is later copied to the observer directory without changing its historical
 * context. The real snapshot correspondence is recorded separately and explicitly by the fixed
 * node, chrome order of observation.archives.
 */
export type FetchFact = Readonly<{ requestedUrl: string; hops: readonly Hop[]; body: Ref }>;
/**
 * Acquisition evidence permanently retains the unreviewed-source and unsigned labels; Node matches
 * only the fixed HTTPS text and raw digest, and Chrome records only the real body digest. Neither
 * successful download nor stream verification can automatically promote these bounded observations
 * into release, layout, or Runtime trust.
 */
export type FetchEvidence = Readonly<{
    schemaVersion: 1;
    kind: "OFFICIAL_ASSET_FETCH_EVIDENCE";
    arch: Arch;
    sourceStatus: "UNREVIEWED_SOURCE";
    nodeChecksumText: FetchFact;
    node: FetchFact;
    chrome: FetchFact;
    nodeCheck: "MATCHED_PINNED_HTTPS_TEXT";
    chromeCheck: "BODY_HASH_OBSERVED_ONLY";
    publisherSignature: "NOT_VERIFIED";
}>;
/**
 * Observation input allows only fixed versions and fixed evidence paths, and both archive references
 * must subsequently match the acquisition evidence verbatim. It contains no independent Expected,
 * allowed-link policy, or Runtime recipe, so passing parsing never means the target is executable or
 * installable.
 */
export type AssetsObservationInput = Readonly<{
    schemaVersion: 1;
    kind: "MAC_RUNTIME_ASSETS_OBSERVATION_INPUT";
    arch: Arch;
    nodeVersion: "24.22.1";
    chromeVersion: "158.0.8127.18";
    playwrightVersion: "1.65.0";
    revision: "1254";
    source: SourceObservation;
    node: Ref;
    chrome: Ref;
    fetchEvidence: Ref;
}>;
/**
 * Raw ZIP permission facts preserve the unsynthesized host, external attributes, and high mode bits
 * from public metadata, and the state distinguishes only real Unix types from missing or DOS cases.
 * This classification is not a permission-safety approval; member types are still decided by the
 * existing archive scan policy.
 */
export type RawZipMode = Readonly<{
    path: string;
    host: number;
    externalFileAttributes: number;
    rawMode: number;
    state: "EXPLICIT_UNIX" | "MISSING_OR_DOS";
}>;
/**
 * The member document preserves the real archive order produced by the mature scanner, and an
 * implicit parent directory counts only as an effective entry without impersonating an original
 * member. The document contains only bounded paths, types, permissions, and content digests or link
 * targets, with no landed body or execution ability for a regular member.
 */
export type MemberFacts = Readonly<{
    schemaVersion: 1;
    kind: "ASSET_ARCHIVE_MEMBER_FACTS";
    archive: "node" | "chrome";
    members: readonly ArchiveMember[];
}>;
/**
 * The raw-mode document separately stores per-item ZIP metadata to support review of fallback cases,
 * and scanner-synthesized default permissions must not be recorded as original archive values. Every
 * metadata entry must match a real scanned member one-to-one and is bound by the same count and
 * header budgets.
 */
export type ZipModeFacts = Readonly<{
    schemaVersion: 1;
    kind: "ASSET_ZIP_MODE_FACTS";
    entries: readonly RawZipMode[];
}>;
/**
 * A single archive statistic clearly distinguishes explicit members from effective paths after parent
 * merging, and compressed stream and expanded bytes are recorded separately. CRC and ZIP ranges claim
 * only what the current mature parser actually proves and do not expand these static facts into
 * whole-syntax or link-closure approval.
 */
export type ArchiveObservation = Readonly<{
    kind: "node" | "chrome";
    snapshot: Ref;
    topDirectory: string;
    members: Ref;
    explicitEntries: number;
    effectiveEntries: number;
    fileCount: number;
    directoryCount: number;
    linkCount: number;
    expandedBytes: number;
    streamBytes: number;
    maxDepth: number;
    maxPathBytes: number;
    crc: "GZIP_STREAM" | "ZIP_EACH_ENTRY";
    zipLocalDataRanges: "CHECKED" | "NOT_APPLICABLE";
    modeEvidence: Ref | null;
}>;
/**
 * The Chrome layout lists only actually observed bundles, executables, Framework roots, and link
 * candidates, and a missing object or external link still forms a complete fact awaiting review.
 * These candidates do not enter D3a trust or generate an independent Expected, and later manual
 * layout and link review is still indispensable.
 */
export type LayoutObservation = Readonly<{
    bundlePath: string;
    executablePath: string;
    bundleDirectoryObserved: boolean;
    executableFileObserved: boolean;
    frameworkRootsObserved: readonly string[];
    allowedLinksCandidate: readonly Readonly<{ path: string; target: string }>[];
    outsideFrameworkLinks: readonly string[];
    missingOrDosModeEntries: number;
    status: "REQUIRES_LAYOUT_REVIEW";
}>;
const pending = [
    "SOURCE_REVIEW",
    "LINK_POLICY_AND_LAYOUT_REVIEW",
    "ARCHIVE_EXTRACTION",
    "NPM_CONTENT_AND_GRAPH",
    "TARGET_EXECUTION",
    "RUNTIME_STAGE",
] as const;
/**
 * The final observation aggregates the two read-only snapshots and real evidence references, with a
 * fixed order and pending list preventing the caller from misreading it as Runtime completion. Source
 * and signature labels never change because scanning succeeded; the output itself contains no
 * self-digest, and the outer Result binds the raw bytes.
 */
export type AssetsObservation = Readonly<{
    schemaVersion: 1;
    kind: "MAC_RUNTIME_ASSETS_OBSERVATION";
    inputSha256: string;
    arch: Arch;
    nodeVersion: "24.22.1";
    chromeVersion: "158.0.8127.18";
    playwrightVersion: "1.65.0";
    revision: "1254";
    source: SourceObservation;
    sourceStatus: "UNREVIEWED_SOURCE";
    publisherSignature: "NOT_VERIFIED";
    fetchEvidence: Ref;
    archives: readonly [ArchiveObservation, ArchiveObservation];
    chromeLayout: LayoutObservation;
    pending: typeof pending;
}>;
/**
 * An observation result reports committed only after the real final-path audit, while cleanup state
 * still independently retains lock and handle-finalization uncertainty. The return type explicitly
 * marks source unreviewed and layout pending and never uses stronger semantics such as ready,
 * installation success, or Runtime acceptance.
 */
export type AssetsObservationResult = Readonly<{
    kind: "MAC_RUNTIME_ASSETS_OBSERVATION_RESULT";
    directory: string;
    observation: Ref;
    status: "UNREVIEWED_SOURCE_REQUIRES_LAYOUT_REVIEW";
    committed: true;
    cleanup: Cleanup;
}>;
/**
 * The acquisition result binds only the really written input JSON and the final candidate directory,
 * and cleanup cannot be hidden by the committed field. The six acquired files remain unreviewed
 * source evidence; later observation, layout review, real target execution, and Runtime assembly are
 * not completed by this.
 */
export type AssetsAcquisitionResult = Readonly<{
    kind: "MAC_RUNTIME_ASSETS_ACQUISITION_RESULT";
    directory: string;
    input: Ref;
    status: "UNREVIEWED_SOURCE";
    committed: true;
    cleanup: Cleanup;
}>;

/**
 * Strict object checking rejects accessors, inherited properties, symbols, and all unknown fields,
 * and a caller's mutable object may be copied only after validation. This small combinator accepts no
 * validator injection; every layer of a fixed DTO has its fields and semantic limits listed
 * explicitly by this module.
 */
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
    if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.getPrototypeOf(value) !== Object.prototype ||
        Object.getOwnPropertySymbols(value).length
    )
        fail("PAYLOAD_INPUT_INVALID");
    const record = value as Record<string, unknown>;
    if (
        Object.keys(record).sort().join(",") !== [...keys].sort().join(",") ||
        Object.values(Object.getOwnPropertyDescriptors(record)).some((d) => !("value" in d))
    )
        fail("PAYLOAD_INPUT_INVALID");
    return record;
}
/**
 * Exact scalar comparison performs no implicit conversion between string and number, so versions,
 * labels, and paths cannot be accepted through approximate spelling. Failure returns only a fixed
 * English error code and never leaks the original JSON or underlying library diagnostics into logs
 * or error bodies.
 */
function equal(a: unknown, b: unknown) {
    if (a !== b) fail("PAYLOAD_INPUT_INVALID");
}
/**
 * The non-negative safe-integer check applies to both lengths and run numbers, while a positive
 * integer is separately constrained by its use site, preventing a huge declaration from overflowing
 * the cumulative budget. Every real file size must still be re-proven by the held FD and stream
 * length; declaration validation does not replace actual content verification.
 */
function integer(value: unknown): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) fail("PAYLOAD_INPUT_INVALID");
    return value;
}
/**
 * A bounded marker first checks type and full-match syntax, accepting neither a trailing newline nor
 * implicit case normalization, and a digest may use only lowercase hexadecimal. The expression serves
 * only fixed small scalars; paths, file identity, and compression syntax are still delegated to
 * existing mature logic.
 */
function pattern(value: unknown, regex: RegExp): string {
    if (typeof value !== "string" || value.length > 1024 || !regex.test(value) || /[\r\n]/.test(value))
        fail("PAYLOAD_INPUT_INVALID");
    return value;
}
/**
 * A strict Ref copies only three basic fields and follows the existing portable-path policy, and the
 * fixed per-file budget is enforced before the first wait. Path, length, and digest then participate
 * together in comparison with the real raw bytes; checking only the hash while ignoring the declared
 * file role is not allowed.
 */
export function assetRef(value: unknown): Ref {
    const r = object(value, ["path", "sizeBytes", "sha256"]),
        sizeBytes = integer(r.sizeBytes);
    if (sizeBytes > limits.file) fail("PAYLOAD_LIMIT");
    return freeze({
        path: relative(r.path),
        sizeBytes,
        sha256: pattern(r.sha256, /^[a-f0-9]{64}$/),
    });
}
/**
 * The source outer layer always uses the fixed evidence path and complete commit string, and the
 * actual evidence size is additionally capped at one MiB to protect early source verification. This
 * parse creates a deeply frozen new object; the caller cannot rewrite source or reference
 * declarations after the first async wait.
 */
export function parseSourceObservation(value: unknown): SourceObservation {
    const r = object(value, ["commit", "evidence"]),
        evidence = assetRef(r.evidence);
    equal(evidence.path, "evidence/source.json");
    if (evidence.sizeBytes > 1024 ** 2) fail("PAYLOAD_LIMIT");
    return freeze({ commit: pattern(r.commit, /^[a-f0-9]{40}$/), evidence });
}
/**
 * Core options accept only three fixed path scalars and an optional cancellation signal, and unknown
 * fields cannot become transport or trust overrides. Roots must be absolute and mutually
 * non-overlapping; candidate names are checked for portable spelling before the first wait, and real
 * ancestor directories are re-observed by the reader and transaction.
 */
export function assetOptions(value: StageOptions): StageOptions {
    const keys = [
        "inputRoot",
        "outputParent",
        "candidateName",
        ...(value && Object.hasOwn(value, "signal") ? ["signal"] : []),
    ];
    const r = object(value, keys);
    if (
        typeof r.inputRoot !== "string" ||
        !isAbsolute(r.inputRoot) ||
        typeof r.outputParent !== "string" ||
        !isAbsolute(r.outputParent) ||
        typeof r.candidateName !== "string" ||
        (r.signal !== undefined && !(r.signal instanceof AbortSignal))
    )
        fail("PAYLOAD_INPUT_INVALID");
    relative(r.candidateName);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(r.candidateName)) fail("PAYLOAD_PATH");
    return Object.freeze({
        inputRoot: r.inputRoot,
        outputParent: r.outputParent,
        candidateName: r.candidateName,
        ...(r.signal ? { signal: r.signal as AbortSignal } : {}),
    });
}
/**
 * Input parsing synchronously copies raw bytes and rejects unknown fields at every layer, and official
 * fixed identity is not relaxed for internal miniature-helper tests. Archive digests and versions
 * are checked against frozen constraints here, while real files and acquisition records continue
 * independent verification at the async observation entry.
 */
export function parseAssetsObservationInput(bytes: Uint8Array): AssetsObservationInput {
    const r = object(decode(Buffer.from(bytes)), [
        "schemaVersion",
        "kind",
        "arch",
        "nodeVersion",
        "chromeVersion",
        "playwrightVersion",
        "revision",
        "source",
        "node",
        "chrome",
        "fetchEvidence",
    ]);
    equal(r.schemaVersion, 1);
    equal(r.kind, "MAC_RUNTIME_ASSETS_OBSERVATION_INPUT");
    const arch = assetArch(r.arch);
    equal(r.nodeVersion, "24.22.1");
    equal(r.chromeVersion, "158.0.8127.18");
    equal(r.playwrightVersion, "1.65.0");
    equal(r.revision, "1254");
    const node = assetRef(r.node),
        chrome = assetRef(r.chrome),
        fetchEvidence = assetRef(r.fetchEvidence);
    equal(node.path, "archives/node.tar.gz");
    equal(chrome.path, "archives/chrome.zip");
    equal(fetchEvidence.path, "evidence/fetch.json");
    if (
        node.sizeBytes !== OFFICIAL_ASSETS[arch].nodeBytes ||
        node.sha256 !== OFFICIAL_ASSETS[arch].nodeSha ||
        chrome.sizeBytes !== OFFICIAL_ASSETS[arch].chromeBytes
    )
        fail("PAYLOAD_ARCHIVE_HASH");
    if (fetchEvidence.sizeBytes > limits.json) fail("PAYLOAD_LIMIT");
    return freeze({
        schemaVersion: 1,
        kind: "MAC_RUNTIME_ASSETS_OBSERVATION_INPUT",
        arch,
        nodeVersion: "24.22.1",
        chromeVersion: "158.0.8127.18",
        playwrightVersion: "1.65.0",
        revision: "1254",
        source: parseSourceObservation(r.source),
        node,
        chrome,
        fetchEvidence,
    });
}
/**
 * Architecture accepts only the two frozen native Mac targets, and any other platform or alias
 * cannot quietly switch to a substitute archive. This synchronous check serves both acquisition and
 * observation entries, keeping identity admission before the first wait identical with no
 * environment-default behavior.
 */
export function assetArch(value: unknown): Arch {
    if (value !== "x64" && value !== "arm64") fail("PAYLOAD_INPUT_INVALID");
    return value;
}
/**
 * Metadata reading uses the existing held-FD input that supports six-hundred permissions, then
 * independently compares the raw-byte digest and length and must not call the narrower-permission
 * ref. The owner keeps the reader until final identity re-verification, so the first observation is
 * not overwritten by a later successful read.
 */
export async function readAssetMetadata(reader: InputReader, ref: Ref, maximum: number): Promise<Buffer> {
    if (ref.sizeBytes > maximum) fail("PAYLOAD_LIMIT");
    const bytes = await reader.input(ref.path);
    if (bytes.length > maximum) fail("PAYLOAD_LIMIT");
    if (bytes.length !== ref.sizeBytes || sha(bytes) !== ref.sha256) fail("PAYLOAD_SOURCE_CHANGED");
    return bytes;
}
/**
 * The fixed source record first verifies all metadata, the twenty-key set, and the commit and
 * architecture relations, then reads real host bytes one by one. The returned finalization action
 * keeps the first reader's identity facts and rechecks before any request and before final
 * publication, never retrying until an accidental match.
 */
export async function bindAssetSources(
    reader: InputReader,
    source: SourceObservation,
    arch: Arch,
): Promise<Readonly<{ finish: () => Promise<void> }>> {
    const r = object(decode(await readAssetMetadata(reader, source.evidence, 1024 ** 2)), [
        "schemaVersion",
        "kind",
        "commit",
        "runId",
        "runAttempt",
        "arch",
        "osVersion",
        "nodeVersion",
        "nodeSha256",
        "files",
    ]);
    equal(r.schemaVersion, 1);
    equal(r.kind, "ASSET_OBSERVER_SOURCE");
    pattern(r.commit, /^[a-f0-9]{40}$/);
    pattern(r.runId, /^[0-9]+$/);
    pattern(r.osVersion, /^15\.[0-9]+(?:\.[0-9]+)?$/);
    pattern(r.nodeSha256, /^[a-f0-9]{64}$/);
    if (!integer(r.runAttempt)) fail("PAYLOAD_INPUT_INVALID");
    equal(r.nodeVersion, "24.22.1");
    if (r.commit !== source.commit || r.arch !== arch) fail("PAYLOAD_RECEIPT_MISMATCH");
    if (!Array.isArray(r.files) || r.files.length !== ASSET_SOURCES.length) fail("PAYLOAD_RECEIPT_MISMATCH");
    const refs = r.files.map(assetRef);
    if (
        new Set(refs.map((f) => f.path)).size !== ASSET_SOURCES.length ||
        ASSET_SOURCES.some((s) => !refs.some((f) => f.path === s.path))
    )
        fail("PAYLOAD_RECEIPT_MISMATCH");
    const hosts: { reader: InputReader; ref: Ref }[] = [];
    for (const host of ASSET_SOURCES) {
        const full = fileURLToPath(host.url),
            ref = { ...requirePresent(refs.find((f) => f.path === host.path)), path: basename(full) };
        const input = new InputReader(dirname(full), reader.signal, []);
        await input.initialize();
        await readAssetMetadata(input, ref, limits.json);
        hosts.push({ reader: input, ref });
    }
    const finish = async () => {
        await reader.finish();
        for (const host of hosts) {
            await host.reader.finish();
            await readAssetMetadata(host.reader, host.ref, limits.json);
            await host.reader.finish();
        }
    };
    await finish();
    return Object.freeze({ finish });
}
/**
 * The approved URL is built only from the frozen architecture and version, and the CDN's single
 * redirect target is listed explicitly here. The caller cannot supply a different port, credential,
 * query, or fragment; record parsing and real HTTPS acquisition share the same source graph to avoid
 * two policies of different strictness.
 */
export function assetUrls(arch: Arch) {
    return freeze({
        node: `https://nodejs.org/dist/v24.22.1/node-v24.22.1-darwin-${arch}.tar.gz`,
        chrome: `https://cdn.playwright.dev/builds/cft/158.0.8127.18/mac-${arch}/chrome-mac-${arch}.zip`,
        chromeRedirect:
            `https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.18/mac-${arch}` +
            `/chrome-mac-${arch}.zip`,
    });
}
/**
 * The acquisition record's redirect graph, fixed length, and body reference are verified field by
 * field, and the original checksum text must match the frozen raw bytes. A copied historical body
 * still keeps the acquisition-root context; observation binds the two snapshots separately and does
 * not reopen the wrong location by these Refs.
 */
function parseFetch(bytes: Uint8Array, input: AssetsObservationInput): FetchEvidence {
    const r = object(decode(bytes), [
        "schemaVersion",
        "kind",
        "arch",
        "sourceStatus",
        "nodeChecksumText",
        "node",
        "chrome",
        "nodeCheck",
        "chromeCheck",
        "publisherSignature",
    ]);
    equal(r.schemaVersion, 1);
    equal(r.kind, "OFFICIAL_ASSET_FETCH_EVIDENCE");
    equal(r.arch, input.arch);
    equal(r.sourceStatus, "UNREVIEWED_SOURCE");
    equal(r.nodeCheck, "MATCHED_PINNED_HTTPS_TEXT");
    equal(r.chromeCheck, "BODY_HASH_OBSERVED_ONLY");
    equal(r.publisherSignature, "NOT_VERIFIED");
    const urls = assetUrls(input.arch);
    const check = (value: unknown, url: string, expected: Ref, redirect: string | null): FetchFact => {
        const f = object(value, ["requestedUrl", "hops", "body"]);
        equal(f.requestedUrl, url);
        const body = assetRef(f.body);
        if (body.path !== expected.path || body.sizeBytes !== expected.sizeBytes || body.sha256 !== expected.sha256)
            fail("PAYLOAD_ARCHIVE_HASH");
        if (!Array.isArray(f.hops) || !f.hops.length || f.hops.length > (redirect ? 2 : 1))
            fail("PAYLOAD_INPUT_INVALID");
        const hopsInput = f.hops;
        const hops = hopsInput.map((value, index): Hop => {
            const h = object(value, ["url", "status", "location", "contentLength"]),
                final = index === hopsInput.length - 1;
            equal(h.url, index ? redirect : url);
            if (h.contentLength !== null) integer(h.contentLength);
            if (final) {
                equal(h.status, 200);
                equal(h.location, null);
                equal(h.contentLength, body.sizeBytes);
            } else {
                if (![301, 302, 303, 307, 308].includes(Number(h.status))) fail("PAYLOAD_INPUT_INVALID");
                equal(h.location, redirect);
            }
            return {
                url: h.url as string,
                status: h.status as Hop["status"],
                location: h.location as string | null,
                contentLength: h.contentLength as number | null,
            };
        });
        return { requestedUrl: url, hops, body };
    };
    const checksum = {
        path: "evidence/SHASUMS256.txt",
        sizeBytes: OFFICIAL_ASSETS.checksum.sizeBytes,
        sha256: OFFICIAL_ASSETS.checksum.sha256,
    };
    return freeze({
        schemaVersion: 1,
        kind: "OFFICIAL_ASSET_FETCH_EVIDENCE",
        arch: input.arch,
        sourceStatus: "UNREVIEWED_SOURCE",
        nodeChecksumText: check(r.nodeChecksumText, OFFICIAL_ASSETS.checksum.url, checksum, null),
        node: check(r.node, urls.node, input.node, null),
        chrome: check(r.chrome, urls.chrome, input.chrome, urls.chromeRedirect),
        nodeCheck: "MATCHED_PINNED_HTTPS_TEXT",
        chromeCheck: "BODY_HASH_OBSERVED_ONLY",
        publisherSignature: "NOT_VERIFIED",
    });
}
/**
 * The checksum text must be strict UTF8 raw bytes with a fixed digest, and both Darwin target records
 * must appear exactly once and match verbatim. The implementation selects no other version or new
 * digest from the text, and HTTPS text agreement is not interpreted as GPG or publisher signature
 * verification.
 */
export function checkNodeChecksum(bytes: Uint8Array) {
    if (bytes.length !== OFFICIAL_ASSETS.checksum.sizeBytes || sha(bytes) !== OFFICIAL_ASSETS.checksum.sha256)
        fail("PAYLOAD_ARCHIVE_HASH");
    let text: string;
    try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        fail("PAYLOAD_INPUT_INVALID");
    }
    for (const arch of ["x64", "arm64"] as const) {
        const name = `node-v24.22.1-darwin-${arch}.tar.gz`,
            lines = text.split("\n").filter((l) => l.endsWith(`  ${name}`));
        if (lines.length !== 1 || lines[0] !== `${OFFICIAL_ASSETS[arch].nodeSha}  ${name}`)
            fail("PAYLOAD_ARCHIVE_HASH");
    }
}
/**
 * The single-block generator routes all small evidence through real transaction writing, digesting,
 * and audit, with no filesystem write path bypassing output registration. The caller should
 * serialize the body with bounds first; huge archives always go through snapshot or download
 * streams, and a large cached copy must not be introduced here.
 */
export async function* assetBytes(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
    yield bytes;
}
/**
 * A canonical document is checked against the four MiB actual-byte cap before being handed to the
 * transaction, and all member and mode evidence is still charged item by item by the original scan
 * budget. The returned Ref binds really written bytes rather than a guessed object re-encoding, and
 * the complete digest can be independently recomputed after publication.
 */
export async function writeAssetJson(tx: ArchiveTransaction, path: string, value: unknown): Promise<Ref> {
    const bytes = canonicalBytes(value);
    if (bytes.length > limits.json) tx.fail("PAYLOAD_LIMIT");
    return tx.write(path, assetBytes(bytes));
}
/**
 * The ZIP second pass uses only public lazyEntries metadata and no longer extracts, first checking
 * the snapshot held-FD digest and then comparing item by item with the original scanned members. Every
 * wait listens for cancellation and close; an unconfirmed handle close marks the transaction for
 * retention, and raw mode never uses the existing scanner's permission fallback.
 * ack。
 */
async function zipModes(
    tx: ArchiveTransaction,
    snapshot: Ref,
    members: readonly ArchiveMember[],
): Promise<RawZipMode[]> {
    const handle = await open(
        join(tx.scratch, snapshot.path),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let zip: ZipFile | undefined,
        closure: ReturnType<typeof trackZipClosure> | undefined,
        primary: unknown,
        fd: number | undefined;
    let handleClosed = false;
    let closeError: unknown;
    let result: RawZipMode[];
    const abort = () => closure?.request();
    try {
        const hash = createHash("sha256");
        let size = 0;
        for await (const chunk of handle.createReadStream({
            autoClose: false,
            highWaterMark: 65536,
        })) {
            tx.check();
            size += chunk.length;
            if (size > snapshot.sizeBytes) tx.fail("PAYLOAD_SOURCE_CHANGED");
            hash.update(chunk);
        }
        if (size !== snapshot.sizeBytes || hash.digest("hex") !== snapshot.sha256) tx.fail("PAYLOAD_SOURCE_CHANGED");
        await handle.close();
        handleClosed = true;
        fd = await new Promise<number>((resolve, reject) =>
            openFd(
                join(tx.scratch, snapshot.path),
                constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
                (error, value) => (error ? reject(error) : resolve(value)),
            ),
        );
        zip = await fromFdPromise(fd, {
            autoClose: false,
            lazyEntries: true,
            strictFileNames: true,
            validateEntrySizes: true,
        });
        fd = undefined;
        closure = trackZipClosure(zip, tx);
        tx.signal?.addEventListener("abort", abort, { once: true });
        const modes: RawZipMode[] = [];
        let metadata = 0;
        while (true) {
            tx.check();
            const next = await new Promise<Entry | null>((resolve, reject) => {
                const clear = () => {
                    requirePresent(zip).off("entry", entry);
                    requirePresent(zip).off("end", end);
                    requirePresent(zip).off("error", error);
                    requirePresent(zip).off("close", close);
                };
                const entry = (value: Entry) => {
                        clear();
                        resolve(value);
                    },
                    end = () => {
                        clear();
                        resolve(null);
                    },
                    error = () => {
                        clear();
                        reject(new RuntimePayloadError("PAYLOAD_ARCHIVE_FORMAT"));
                    },
                    close = () => {
                        clear();
                        reject(
                            new RuntimePayloadError(
                                tx.signal?.aborted ? "PAYLOAD_CANCELLED" : "PAYLOAD_ARCHIVE_FORMAT",
                            ),
                        );
                    };
                requirePresent(zip).once("entry", entry).once("end", end).once("error", error).once("close", close);
                requirePresent(zip).readEntry();
            });
            if (!next) break;
            tx.check();
            metadata += next.fileNameLength + next.extraFieldLength + next.fileCommentLength;
            if (
                modes.length >= 40000 ||
                next.fileNameLength + next.extraFieldLength + next.fileCommentLength > 65536 ||
                metadata > limits.json
            )
                tx.fail("PAYLOAD_LIMIT");
            const path = next.fileName.endsWith("/") ? next.fileName.slice(0, -1) : next.fileName;
            if (members[modes.length]?.path !== path) tx.fail("PAYLOAD_SOURCE_CHANGED");
            const host = next.versionMadeBy >>> 8,
                rawMode = next.externalFileAttributes >>> 16,
                type = rawMode & 0o170000;
            modes.push({
                path,
                host,
                externalFileAttributes: next.externalFileAttributes,
                rawMode,
                state:
                    host === 3 && rawMode !== 0 && [0o100000, 0o040000, 0o120000].includes(type)
                        ? "EXPLICIT_UNIX"
                        : "MISSING_OR_DOS",
            });
        }
        if (closure.failure() || modes.length !== members.length) tx.fail("PAYLOAD_ARCHIVE_FORMAT");
        result = modes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    } catch (error) {
        primary = error;
        if (error instanceof RuntimePayloadError) throw error;
        return tx.fail("PAYLOAD_ARCHIVE_FORMAT");
    } finally {
        tx.signal?.removeEventListener("abort", abort);
        try {
            if (closure) await closure.settle();
            if (!handleClosed) await handle.close();
            if (fd !== undefined) await closeUntransferredZipFd(fd, tx);
        } catch (error) {
            tx.noteCloseFailure();
            if (!primary) closeError = error;
        }
    }
    if (closeError !== undefined) throw closeError;
    return result;
}
/**
 * The top-level observation actually calls this scan segment, and internal tests provide only
 * miniature owned snapshots already written by a real transaction with verified digests. A single
 * shared empty-budget scan examines original members and does not extract, close link policy, read
 * sources, or publish, so it cannot serve as a substitute admission interface for official identity.
 */
export async function scanObservedSnapshots(
    tx: ArchiveTransaction,
    arch: Arch,
    snapshots: readonly [Ref, Ref],
): Promise<{
    archives: [ArchiveObservation, ArchiveObservation];
    chromeLayout: LayoutObservation;
}> {
    assetArch(arch);
    equal(snapshots[0].path, "snapshots/node.tar.gz");
    equal(snapshots[1].path, "snapshots/chrome.zip");
    await tx.audit();
    const budget = new ArchiveBudget(),
        scans = [
            new ArchiveScan("node", `node-v24.22.1-darwin-${arch}`, tx, budget),
            new ArchiveScan("chrome", `chrome-mac-${arch}`, tx, budget),
        ] as const;
    const streamBytes = await scanTar(join(tx.scratch, snapshots[0].path), scans[0]);
    await scanZip(join(tx.scratch, snapshots[1].path), scans[1], snapshots[1].sizeBytes);
    const modes = await zipModes(tx, snapshots[1], scans[1].members);
    const modeEvidence = await writeAssetJson(tx, "evidence/zip-modes.json", {
        schemaVersion: 1,
        kind: "ASSET_ZIP_MODE_FACTS",
        entries: modes,
    });
    const archives: ArchiveObservation[] = [];
    for (const [index, scan] of scans.entries()) {
        const members = await writeAssetJson(tx, `members/${scan.kind}.json`, {
            schemaVersion: 1,
            kind: "ASSET_ARCHIVE_MEMBER_FACTS",
            archive: scan.kind,
            members: scan.members,
        });
        const effective = [...scan.effective];
        archives.push({
            kind: scan.kind,
            snapshot: requirePresent(snapshots[index]),
            topDirectory: scan.top,
            members,
            explicitEntries: scan.members.length,
            effectiveEntries: effective.length,
            fileCount: effective.filter(([, m]) => m.kind === "file").length,
            directoryCount: effective.filter(([, m]) => m.kind === "directory").length,
            linkCount: effective.filter(([, m]) => m.kind === "link").length,
            expandedBytes: scan.expandedBytes,
            streamBytes: index ? snapshots[1].sizeBytes : streamBytes,
            maxDepth: Math.max(...effective.map(([p]) => p.split("/").length)),
            maxPathBytes: Math.max(...effective.map(([p]) => Buffer.byteLength(p))),
            crc: index ? "ZIP_EACH_ENTRY" : "GZIP_STREAM",
            zipLocalDataRanges: index ? "CHECKED" : "NOT_APPLICABLE",
            modeEvidence: index ? modeEvidence : null,
        });
    }
    const chrome = scans[1],
        bundle = `${chrome.top}/Google Chrome for Testing.app`,
        executable = `${bundle}/Contents/MacOS/Google Chrome for Testing`,
        prefix = `${bundle}/Contents/Frameworks/`;
    const roots = [...chrome.effective]
        .filter(
            ([p, m]) =>
                m.kind === "directory" &&
                p.startsWith(prefix) &&
                /^.+\.framework$/.test(p.slice(prefix.length)) &&
                !p.slice(prefix.length).includes("/"),
        )
        .map(([p]) => p)
        .sort();
    const links = chrome.members.filter((m): m is Extract<ArchiveMember, { kind: "link" }> => m.kind === "link");
    return freeze({
        archives: archives as [ArchiveObservation, ArchiveObservation],
        chromeLayout: {
            bundlePath: `browser/${bundle}`,
            executablePath: `browser/${executable}`,
            bundleDirectoryObserved: chrome.effective.get(bundle)?.kind === "directory",
            executableFileObserved: chrome.effective.get(executable)?.kind === "file",
            frameworkRootsObserved: roots.map((p) => `browser/${p}`),
            allowedLinksCandidate: links
                .filter((l) => roots.some((r) => l.path.startsWith(r + "/")))
                .map((l) => ({ path: `browser/${l.path}`, target: l.target }))
                .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
            outsideFrameworkLinks: links
                .filter((l) => !roots.some((r) => l.path.startsWith(r + "/")))
                .map((l) => `browser/${l.path}`)
                .sort(),
            missingOrDosModeEntries: modes.filter((m) => m.state === "MISSING_OR_DOS").length,
            status: "REQUIRES_LAYOUT_REVIEW",
        },
    });
}
/**
 * The failure exit preserves the first official classification and combines it with the real
 * transaction cleanup state, never misreporting a later system exception or unknown close as a safe
 * rollback. Input stages that have not created a transaction keep the original INPUTS semantics,
 * while download, scan, and publication failures bind this run's candidate and actual phase.
 */
export async function assetFailure(tx: ArchiveTransaction, error: unknown): Promise<never> {
    const cleanup = await tx.cleanup(),
        known = controlledIoFailure(error);
    if (error instanceof RuntimePayloadError)
        throw transferArchiveRejection(
            error,
            new RuntimePayloadError(error.code, error.causeCode, cleanup === "NOT_NEEDED" ? error.cleanup : cleanup, {
                phase: tx.phase,
                candidateDirectory: tx.directory,
            }),
        );
    tx.fail(known?.code ?? "PAYLOAD_IO", cleanup, known?.causeCode ?? null);
}
/**
 * The real observation entry first fixes all declarations synchronously, then uses the original
 * reader to read small evidence and real host sources, with huge archives verified only through
 * transaction snapshot streams. The shared scan segment writes members and raw modes and then
 * completes source, output, and final-path re-verification, permanently retaining every
 * unreviewed and downstream-pending label.
 */
export async function observeMacRuntimeAssets(
    bytes: Uint8Array,
    options: StageOptions,
): Promise<AssetsObservationResult> {
    const copy = Buffer.from(bytes),
        input = parseAssetsObservationInput(copy),
        o = assetOptions(options);
    const tx = new ArchiveTransaction(o.inputRoot, o.outputParent, o.candidateName, o.signal);
    tx.phase = "INPUTS";
    const reader = new InputReader(o.inputRoot, o.signal, []);
    try {
        await reader.initialize();
        const source = await bindAssetSources(reader, input.source, input.arch);
        const fetch = parseFetch(await readAssetMetadata(reader, input.fetchEvidence, limits.json), input);
        const checksum = fetch.nodeChecksumText.body;
        checkNodeChecksum(await readAssetMetadata(reader, checksum, 65536));
        await tx.initialize();
        tx.phase = "INTAKE";
        const refs = [input.node, input.chrome, input.source.evidence, input.fetchEvidence, checksum];
        await tx.observeRefs(refs);
        await reader.finish();
        await tx.plan(refs.reduce((n, r) => n + r.sizeBytes, 0) + 12 * 1024 ** 2, 12);
        await tx.snapshot(input.node, "snapshots/node.tar.gz");
        await tx.snapshot(input.chrome, "snapshots/chrome.zip");
        for (const ref of refs.slice(2)) await tx.snapshot(ref, ref.path);
        const scanned = await scanObservedSnapshots(tx, input.arch, [
            { ...input.node, path: "snapshots/node.tar.gz" },
            { ...input.chrome, path: "snapshots/chrome.zip" },
        ]);
        await reader.finish();
        await source.finish();
        await tx.finishSources();
        await tx.audit();
        const observation: AssetsObservation = {
            schemaVersion: 1,
            kind: "MAC_RUNTIME_ASSETS_OBSERVATION",
            inputSha256: sha(copy),
            arch: input.arch,
            nodeVersion: input.nodeVersion,
            chromeVersion: input.chromeVersion,
            playwrightVersion: input.playwrightVersion,
            revision: input.revision,
            source: input.source,
            sourceStatus: "UNREVIEWED_SOURCE",
            publisherSignature: "NOT_VERIFIED",
            fetchEvidence: input.fetchEvidence,
            archives: scanned.archives,
            chromeLayout: scanned.chromeLayout,
            pending,
        };
        const ref = await writeAssetJson(tx, "observation.json", observation);
        await reader.finish();
        await source.finish();
        await tx.finishSources();
        tx.phase = "PUBLISH";
        const cleanup = await tx.publish();
        return freeze({
            kind: "MAC_RUNTIME_ASSETS_OBSERVATION_RESULT",
            directory: tx.directory,
            observation: ref,
            status: "UNREVIEWED_SOURCE_REQUIRES_LAYOUT_REVIEW",
            committed: true,
            cleanup,
        });
    } catch (error) {
        return assetFailure(tx, error);
    }
}
