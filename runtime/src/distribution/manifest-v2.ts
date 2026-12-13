import { requirePresent } from "@veriq/contracts/required";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, readlink } from "node:fs/promises";
import { dirname, isAbsolute, join, parse as parsePath, resolve } from "node:path";
import { isNode24Version } from "./node-version.ts";

/**
 * The Mac static inventory accepts only the two release architectures the caller explicitly selects, does not read the
 * host platform to guess the target for the caller, and does not produce executable capability from an architecture
 * declaration; the actual binary architecture and signature must still be proven in the subsequent native release
 * acceptance.
 */
export type MacRuntimeArch = "x64" | "arm64";
/**
 * A regular file records the original relative path, exact byte count and digest, and decimal permissions, and
 * becomes a static fact only after the real file tree is verified item by item; the fields cannot authorize execution
 * or replace the publisher signature or the actual run verification of a specific version.
 */
export type RuntimeFileV2 = Readonly<{
    path: string;
    sizeBytes: number;
    sha256: string;
    mode: number;
}>;
/**
 * Link entries keep the un-normalized relative target, and verification must match the trusted layout and the physical
 * link word for word; directory aliases only describe bounded structure and must not expand duplicate members through
 * an alias or widen the filesystem read scope.
 */
export type RuntimeLinkV2 = Readonly<{ path: string; target: string }>;
/**
 * The Chrome layout is trusted input independent of the manifest to be verified, the framework root and allowed links
 * must be explicitly given and are constrained by fixed budgets; a synthetic test layout does not represent real
 * archive evidence, and link authorization must not be bootstrapped from the manifest.
 */
export type MacChromeLayout = Readonly<{
    bundlePath: string;
    executablePath: string;
    frameworkRoots: readonly string[];
    allowedLinks: readonly RuntimeLinkV2[];
}>;
/**
 * The second-version manifest fully lists physical directories, regular files, and bounded links, and the three sets
 * are disjoint and cover all non-root members; this only describes the Mac static inventory and contains no role
 * capability, signature status, or readiness claim that can start the product.
 */
export type MacRuntimeManifestV2 = {
    schemaVersion: 2;
    platform: "darwin";
    arch: MacRuntimeArch;
    productVersion: string;
    nodeVersion: string;
    engineVersion: string;
    browser: {
        version: "158.0.8127.18";
        revision: "1254";
        bundlePath: string;
        executablePath: string;
    };
    directories: string[];
    files: RuntimeFileV2[];
    links: RuntimeLinkV2[];
};
/**
 * The result records only one integrity observation of the static staging tree, and the manifest digest binds the
 * original bytes rather than re-serialized content; deep freezing prevents the caller from accidentally modifying the
 * report, and execution authorization, release trust, and re-verification before later consumption are handled by other
 * layers.
 */
export type MacRuntimeStaticInventory = Readonly<{
    kind: "MAC_RUNTIME_STATIC_INVENTORY";
    root: string;
    platform: "darwin";
    arch: MacRuntimeArch;
    manifestSha256: string;
    manifest: Readonly<MacRuntimeManifestV2>;
    regularFileCount: number;
    directoryCount: number;
    linkCount: number;
    totalFileBytes: number;
}>;
/**
 * Fixed budgets are enforced both during parsing and during the real enumeration read, and the caller cannot pass
 * arguments to relax production boundaries; a large file declaration fails before the body is allocated, and
 * accumulated bytes are still counted by the actual read, so a manifest cannot evade resource limits by
 * self-reporting sizes.
 */
export const MAC_RUNTIME_MANIFEST_V2_LIMITS = Object.freeze({
    manifestBytes: 4 * 1024 * 1024,
    totalEntries: 20000,
    links: 256,
    frameworkRoots: 32,
    pathBytes: 1024,
    componentBytes: 255,
    depth: 64,
    linkHops: 32,
    fileBytes: 2 * 1024 * 1024 * 1024,
    totalFileBytes: 16 * 1024 * 1024 * 1024,
});
/**
 * Stable error codes distinguish input-contract, physical-inventory, and bounded-link rejection reasons, and public
 * messages do not echo manifest bodies or untrusted file content; the caller can diagnose failures by code but cannot
 * swallow an unknown exception as success or a boolean false.
 */
export type MacRuntimeManifestErrorCode =
    | "MAC_MANIFEST_INVALID"
    | "MAC_MANIFEST_LIMIT"
    | "MAC_MANIFEST_PATH"
    | "MAC_MANIFEST_COLLISION"
    | "MAC_MANIFEST_LAYOUT"
    | "MAC_INVENTORY_ROOT"
    | "MAC_INVENTORY_MISSING"
    | "MAC_INVENTORY_UNLISTED"
    | "MAC_INVENTORY_TYPE"
    | "MAC_INVENTORY_HARDLINK"
    | "MAC_INVENTORY_MODE"
    | "MAC_INVENTORY_HASH"
    | "MAC_INVENTORY_CHANGED"
    | "MAC_LINK_FORBIDDEN"
    | "MAC_LINK_TARGET"
    | "MAC_LINK_CYCLE"
    | "MAC_LINK_LIMIT"
    | "MAC_INVENTORY_IO";
/**
 * Manifest errors keep a stable read-only classification and use fixed English messages, and later controlled
 * diagnostics should contain only filtered system error classifications; in particular, a raw JSON parse exception must
 * not be attached, because its text may contain secrets or an entire input fragment.
 */
export class MacRuntimeManifestError extends Error {
    /**
     * An error instance fixes its classification property at construction, preventing the caller from later rewriting
     * code and breaking the consistency of diagnostic branches; a controlled cause is provided by the internal I/O
     * mapping, and the parse entry does not keep engine exceptions that may contain the manifest body.
     */
    constructor(
        public readonly code: MacRuntimeManifestErrorCode,
        options?: ErrorOptions,
    ) {
        super(code, options);
        this.name = "MacRuntimeManifestError";
        Object.defineProperty(this, "code", { writable: false, configurable: false });
    }
}

type Expected = { arch: MacRuntimeArch; layout: MacChromeLayout };
type Policy = Readonly<Expected>;
const L = MAC_RUNTIME_MANIFEST_V2_LIMITS;
const manifestName = "runtime-manifest.json";
const fileModes = new Set([0o444, 0o644, 0o555, 0o755]);
const executableModes = new Set([0o555, 0o755]);

/**
 * All rejections construct the error through a fixed classification and do not concatenate untrusted paths, manifest
 * bodies, or exception text; this makes parse and physical failures stably diagnosable while preventing the JSON engine
 * from exposing raw input fragments in messages.
 */
function fail(code: MacRuntimeManifestErrorCode): never {
    throw new MacRuntimeManifestError(code);
}

/**
 * The exact object structure allows only non-array objects and explicitly listed own fields, and a missing required
 * field is also rejected immediately; only already validated primitive values are then copied, and an unchecked
 * arbitrary object is not deep-copied nor a caller's mutable reference retained.
 */
function object(
    value: unknown,
    keys: readonly string[],
    code: MacRuntimeManifestErrorCode = "MAC_MANIFEST_INVALID",
): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) fail(code);
    const record = value as Record<string, unknown>;
    const names = Object.keys(record);
    if (names.length !== keys.length || keys.some((key) => !Object.hasOwn(record, key))) fail(code);
    return record;
}

/**
 * Components accept only printable ASCII and keep the original spelling, and case collisions are handled separately by
 * the cumulative path registrar; device names, ASAR, and platform-dangerous characters are rejected at parse time, and
 * the NFC check cannot be treated as silent-normalization permission.
 */
function component(value: string, code: MacRuntimeManifestErrorCode) {
    if (Buffer.byteLength(value) > L.componentBytes) fail("MAC_MANIFEST_LIMIT");
    if (
        !value ||
        value.normalize("NFC") !== value ||
        /[^\x20-\x7e]/.test(value) ||
        /[\\:<>"|?*]/.test(value) ||
        /[. ]$/.test(value) ||
        value === "." ||
        value === ".." ||
        /\.asar$/i.test(value) ||
        /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])$/i.test(requirePresent(value.split(".")[0]).trimEnd())
    )
        fail(code);
}

/**
 * The path budget first checks the raw bytes and component count, then applies conservative portability rules per
 * component; a link target additionally allows only bounded dot components, the raw target is never pre-normalized, and
 * later resolution still must validate the same framework-root boundary step by step.
 */
function pathValue(value: unknown, target = false): string {
    const error = target ? "MAC_LINK_TARGET" : "MAC_MANIFEST_PATH";
    if (typeof value !== "string") fail("MAC_MANIFEST_INVALID");
    if (!value) fail(error);
    if (Buffer.byteLength(value) > L.pathBytes) fail("MAC_MANIFEST_LIMIT");
    const parts = value.split("/");
    if (parts.length > L.depth) fail("MAC_MANIFEST_LIMIT");
    for (const part of parts) if (!(target && (part === "." || part === ".."))) component(part, error);
    return value;
}

/**
 * The collision record includes every cumulative parent component rather than only comparing full file names, and the
 * fixed root manifest is also pre-registered; therefore A/x and a/y, cross-set duplicates, and case-folded manifest
 * aliases are all rejected, while an identical shared physical parent directory is allowed.
 */
function collisionRegistry() {
    const prefixes = new Map<string, string>();
    const entries = new Set<string>();
    return (path: string) => {
        if (entries.has(path)) fail("MAC_MANIFEST_COLLISION");
        entries.add(path);
        let prefix = "";
        for (const part of path.split("/")) {
            prefix = prefix ? prefix + "/" + part : part;
            const key = prefix.toLowerCase();
            const prior = prefixes.get(key);
            if (prior !== undefined && prior !== prefix) fail("MAC_MANIFEST_COLLISION");
            prefixes.set(key, prefix);
        }
    };
}

/**
 * Policy validation must complete before verify's first await, and all arrays and link entries are newly created and
 * frozen; the fixed Chrome main entry is derived from the architecture, and the framework name must be a
 * single-component explicit root that does not allow an Electron framework or another architecture to mix in.
 */
function policySnapshot(expected: Expected): Policy {
    const input = object(expected, ["arch", "layout"], "MAC_MANIFEST_LAYOUT");
    if (input.arch !== "x64" && input.arch !== "arm64") fail("MAC_MANIFEST_LAYOUT");
    const source = object(
        input.layout,
        ["bundlePath", "executablePath", "frameworkRoots", "allowedLinks"],
        "MAC_MANIFEST_LAYOUT",
    );
    const bundlePath = `browser/chrome-mac-${input.arch}/Google Chrome for Testing.app`;
    const executablePath = `${bundlePath}/Contents/MacOS/Google Chrome for Testing`;
    if (source.bundlePath !== bundlePath || source.executablePath !== executablePath) fail("MAC_MANIFEST_LAYOUT");
    if (!Array.isArray(source.frameworkRoots) || !Array.isArray(source.allowedLinks)) fail("MAC_MANIFEST_LAYOUT");
    if (source.frameworkRoots.length > L.frameworkRoots || source.allowedLinks.length > L.links)
        fail("MAC_MANIFEST_LIMIT");
    const roots: string[] = [];
    const prefix = `${bundlePath}/Contents/Frameworks/`;
    for (const value of source.frameworkRoots) {
        const root = pathValue(value);
        const name = root.slice(prefix.length);
        if (
            !root.startsWith(prefix) ||
            name.includes("/") ||
            !/^.+\.framework$/.test(name) ||
            roots.some(
                (prior) =>
                    prior.toLowerCase() === root.toLowerCase() ||
                    root.startsWith(prior + "/") ||
                    prior.startsWith(root + "/"),
            )
        )
            fail("MAC_MANIFEST_LAYOUT");
        roots.push(root);
    }
    const seen = collisionRegistry();
    const links: RuntimeLinkV2[] = [];
    for (const value of source.allowedLinks) {
        const link = linkRecord(value);
        seen(link.path);
        if (!roots.some((root) => link.path.startsWith(root + "/"))) fail("MAC_LINK_FORBIDDEN");
        links.push(Object.freeze(link));
    }
    return Object.freeze({
        arch: input.arch,
        layout: Object.freeze({
            bundlePath,
            executablePath,
            frameworkRoots: Object.freeze(roots),
            allowedLinks: Object.freeze(links),
        }),
    });
}

/**
 * A link record first validates the exact fields and raw path syntax, and the target must not be normalized before
 * comparing with the trusted layout; the path budget matches regular members, and the bounded meaning of dot components
 * is interpreted only during the per-component resolution stage inside the framework.
 */
function linkRecord(value: unknown): RuntimeLinkV2 {
    const item = object(value, ["path", "target"]);
    return { path: pathValue(item.path), target: pathValue(item.target, true) };
}

/**
 * The regular version keeps the existing three-part number and optional pre-release semantics, but the whole-string end
 * condition rejects a trailing newline and limits length; the standalone Node still reuses the dedicated stable
 * twenty-four version predicate and cannot be replaced by an Electron embedded version or a major version number.
 */
function version(value: unknown): string {
    if (typeof value !== "string" || value.length > 128 || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?![\s\S])/.test(value))
        fail("MAC_MANIFEST_INVALID");
    return value;
}

/**
 * Pure parsing accesses only the given bytes and the already snapshotted policy, and the budget and the complete
 * parent-directory closure are completed before any real tree read; the returned object is rebuilt from verified values
 * and frozen layer by layer, and unknown fields or array pseudo-objects cannot enter the static report.
 */
function parseWithPolicy(bytes: Uint8Array, policy: Policy): Readonly<MacRuntimeManifestV2> {
    if (!(bytes instanceof Uint8Array)) fail("MAC_MANIFEST_INVALID");
    if (bytes.byteLength > L.manifestBytes) fail("MAC_MANIFEST_LIMIT");
    let decoded: unknown;
    try {
        decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    } catch {
        fail("MAC_MANIFEST_INVALID");
    }
    const item = object(decoded, [
        "schemaVersion",
        "platform",
        "arch",
        "productVersion",
        "nodeVersion",
        "engineVersion",
        "browser",
        "directories",
        "files",
        "links",
    ]);
    if (
        item.schemaVersion !== 2 ||
        item.platform !== "darwin" ||
        item.arch !== policy.arch ||
        !isNode24Version(item.nodeVersion)
    )
        fail("MAC_MANIFEST_INVALID");
    const productVersion = version(item.productVersion);
    const engineVersion = version(item.engineVersion);
    const browser = object(item.browser, ["version", "revision", "bundlePath", "executablePath"]);
    if (browser.version !== "158.0.8127.18" || browser.revision !== "1254") fail("MAC_MANIFEST_INVALID");
    if (browser.bundlePath !== policy.layout.bundlePath || browser.executablePath !== policy.layout.executablePath)
        fail("MAC_MANIFEST_LAYOUT");
    if (!Array.isArray(item.files) || !Array.isArray(item.directories) || !Array.isArray(item.links))
        fail("MAC_MANIFEST_INVALID");
    if (item.files.length + item.directories.length + item.links.length > L.totalEntries || item.links.length > L.links)
        fail("MAC_MANIFEST_LIMIT");
    const register = collisionRegistry();
    register(manifestName);
    const directories = item.directories.map((value) => {
        const path = pathValue(value);
        register(path);
        return path;
    });
    let total = 0;
    const files: RuntimeFileV2[] = item.files.map((value) => {
        const file = object(value, ["path", "sizeBytes", "sha256", "mode"]);
        const path = pathValue(file.path);
        register(path);
        if (typeof file.sizeBytes !== "number" || file.sizeBytes < 0 || !Number.isInteger(file.sizeBytes))
            fail("MAC_MANIFEST_INVALID");
        if (!Number.isSafeInteger(file.sizeBytes) || file.sizeBytes > L.fileBytes) fail("MAC_MANIFEST_LIMIT");
        total += file.sizeBytes;
        if (total > L.totalFileBytes) fail("MAC_MANIFEST_LIMIT");
        if (
            typeof file.sha256 !== "string" ||
            !/^[0-9a-f]{64}(?![\s\S])/.test(file.sha256) ||
            typeof file.mode !== "number" ||
            !fileModes.has(file.mode)
        )
            fail("MAC_MANIFEST_INVALID");
        return Object.freeze({
            path,
            sizeBytes: file.sizeBytes,
            sha256: file.sha256,
            mode: file.mode,
        });
    });
    const links = item.links.map((value) => {
        const link = linkRecord(value);
        register(link.path);
        return Object.freeze(link);
    });
    const directorySet = new Set(directories);
    for (const path of [...directories, ...files.map((f) => f.path), ...links.map((l) => l.path)]) {
        const parent = dirname(path);
        if (parent !== "." && !directorySet.has(parent)) fail("MAC_MANIFEST_INVALID");
    }
    for (const root of policy.layout.frameworkRoots) if (!directorySet.has(root)) fail("MAC_MANIFEST_LAYOUT");
    const allowed = new Map(policy.layout.allowedLinks.map((link) => [link.path, link.target]));
    for (const link of links) {
        if (!policy.layout.frameworkRoots.some((root) => link.path.startsWith(root + "/"))) fail("MAC_LINK_FORBIDDEN");
        if (allowed.get(link.path) !== link.target) fail("MAC_MANIFEST_LAYOUT");
    }
    if (links.length !== allowed.size) fail("MAC_MANIFEST_LAYOUT");
    const byPath = new Map(files.map((file) => [file.path, file]));
    const executable = [
        "roles/agent/veriq_agent",
        "roles/cli/veriq_cli",
        "roles/runner/veriq_runner",
        "native/vault/veriq_agent",
        policy.layout.executablePath,
    ];
    const required = [
        "entry/agent.js",
        "entry/cli.js",
        "npm/bin/npm-cli.js",
        "node_modules/tsx/dist/loader.mjs",
        `engines/${engineVersion}/inventory.json`,
        "native/veriq_private_files.node",
        ...[
            "worker",
            "provider",
            "compile-entry",
            "archive",
            "controlled-command",
            "controlled-child",
            "controlled-child-protocol",
            "controlled-child-preload",
        ].map((name) => `execution/${name}.mjs`),
    ];
    for (const path of required) if (!byPath.has(path)) fail("MAC_MANIFEST_INVALID");
    for (const path of executable) if (!executableModes.has(byPath.get(path)?.mode ?? 0)) fail("MAC_MANIFEST_INVALID");
    return Object.freeze({
        schemaVersion: 2,
        platform: "darwin",
        arch: policy.arch,
        productVersion,
        nodeVersion: item.nodeVersion,
        engineVersion,
        browser: Object.freeze({
            version: "158.0.8127.18",
            revision: "1254",
            bundlePath: policy.layout.bundlePath,
            executablePath: policy.layout.executablePath,
        }),
        directories: Object.freeze(directories) as unknown as string[],
        files: Object.freeze(files) as unknown as RuntimeFileV2[],
        links: Object.freeze(links) as unknown as RuntimeLinkV2[],
    });
}

/**
 * The public pure parse interface does not access the operating system, and the caller must explicitly provide the
 * architecture and trusted layout and cannot derive policy from the manifest; the byte contract and the real-tree
 * contract share the same bounded validation logic, and the return value contains no execution path capability or
 * signature authentication conclusion.
 */
export function parseMacRuntimeManifestV2(bytes: Uint8Array, expected: Expected): Readonly<MacRuntimeManifestV2> {
    return parseWithPolicy(bytes, policySnapshot(expected));
}

/**
 * Only the controlled errno classification is kept as the diagnostic cause, avoiding system exception text containing
 * paths or business content; expected absence and post-read change are distinguished by the call site, and an unknown
 * system error cannot be passed through directly as an unstable or leaking public exception.
 */
function ioError(error: unknown, missing: MacRuntimeManifestErrorCode = "MAC_INVENTORY_MISSING"): never {
    if (error instanceof MacRuntimeManifestError) throw error;
    const raw = error && typeof error === "object" && "code" in error ? error.code : undefined;
    const errno = typeof raw === "string" && /^(?:E[A-Z0-9]+)$/.test(raw) ? raw : "UNKNOWN";
    throw new MacRuntimeManifestError(errno === "ENOENT" || errno === "ENOTDIR" ? missing : "MAC_INVENTORY_IO", {
        cause: Object.freeze({ code: errno }),
    });
}

/**
 * The identity snapshot compares device, inode, type permissions, link count, size, and nanosecond modification time
 * simultaneously, and cannot assume the bytes are unchanged just because the path still exists; these checks detect
 * observed changes but do not claim to provide an atomic snapshot of the whole tree or resistance to malicious
 * parent-directory concurrent replacement.
 */
function same(a: BigIntStats, b: BigIntStats): boolean {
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
 * The filesystem must provide inspectable POSIX metadata and a real single-link regular file, and special files are
 * rejected before opening; the manifest itself allows only read-only or owner-writable modes, while a regular member
 * must exactly match the already verified decimal permission field.
 */
function regular(info: BigIntStats, mode?: number) {
    if (!info.isFile()) fail("MAC_INVENTORY_TYPE");
    if (info.nlink !== 1n || info.ino === 0n) fail("MAC_INVENTORY_HARDLINK");
    const actual = Number(info.mode & 0o7777n);
    if (mode === undefined ? actual !== 0o444 && actual !== 0o644 : actual !== mode) fail("MAC_INVENTORY_MODE");
}

/**
 * The root directory must be an absolute real directory, and lstat at every level prevents ancestor symbolic links and
 * ASAR virtual paths from being hidden by resolve; the host root component allows non-ASCII characters and spaces, only
 * members use the ASCII rule, and when POSIX metadata cannot be proven it fails closed explicitly.
 */
async function checkRoot(input: string): Promise<{ root: string; info: BigIntStats }> {
    if (
        typeof input !== "string" ||
        !isAbsolute(input) ||
        input.includes("\0") ||
        input.split(/[\\/]/).some((part) => part === "." || part === ".." || /\.asar$/i.test(part)) ||
        !constants.O_NOFOLLOW ||
        !constants.O_NONBLOCK
    )
        fail("MAC_INVENTORY_ROOT");
    const root = resolve(input);
    const anchor = parsePath(root).root;
    let current = anchor;
    let info: BigIntStats;
    try {
        info = await lstat(anchor, { bigint: true });
        for (const part of root.slice(anchor.length).split("/").filter(Boolean)) {
            current = join(current, part);
            info = await lstat(current, { bigint: true });
            if (!info.isDirectory() || info.isSymbolicLink()) fail("MAC_INVENTORY_ROOT");
        }
    } catch (error) {
        ioError(error, "MAC_INVENTORY_ROOT");
    }
    if (!info.isDirectory() || info.ino === 0n) fail("MAC_INVENTORY_ROOT");
    if (![0o700, 0o555, 0o755].includes(Number(info.mode & 0o7777n))) fail("MAC_INVENTORY_MODE");
    return { root, info };
}

type Observed = { info: BigIntStats; target?: string };

/**
 * The handle stream always reads in fixed small blocks, and the manifest also verifies the size before accumulating
 * within a limit rather than calling an unbounded readFile; identity is compared after opening, at stream end, and at
 * path re-check, and the actual read bytes and whole-tree accumulated budget are enforced independently of manifest
 * declarations.
 */
async function readRegular(
    path: string,
    before: BigIntStats,
    options: { manifest: boolean; file?: RuntimeFileV2; addBytes?: (count: number) => void },
): Promise<{ sha256: string; bytes: Buffer | undefined }> {
    regular(before, options.file?.mode);
    const limit = options.manifest ? L.manifestBytes : L.fileBytes;
    if (before.size > BigInt(limit) || before.size < 0n) fail("MAC_MANIFEST_LIMIT");
    if (options.file && before.size !== BigInt(options.file.sizeBytes)) fail("MAC_INVENTORY_HASH");
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
        if (error && (error.code === "ELOOP" || error.code === "ENOENT" || error.code === "ENOTDIR"))
            fail("MAC_INVENTORY_CHANGED");
        ioError(error);
    });
    try {
        if (!same(before, await handle.stat({ bigint: true }))) fail("MAC_INVENTORY_CHANGED");
        let count = 0;
        const hash = createHash("sha256");
        const chunks: Buffer[] = [];
        for await (const value of handle.createReadStream({
            autoClose: false,
            highWaterMark: 64 * 1024,
        })) {
            const chunk = value as Buffer;
            count += chunk.byteLength;
            if (count > limit) fail("MAC_MANIFEST_LIMIT");
            options.addBytes?.(chunk.byteLength);
            hash.update(chunk);
            if (options.manifest) chunks.push(chunk);
        }
        if (
            !same(before, await handle.stat({ bigint: true })) ||
            !same(
                before,
                await lstat(path, { bigint: true }).catch((error) => ioError(error, "MAC_INVENTORY_CHANGED")),
            ) ||
            BigInt(count) !== before.size
        )
            fail("MAC_INVENTORY_CHANGED");
        const sha256 = hash.digest("hex");
        if (options.file && sha256 !== options.file.sha256) fail("MAC_INVENTORY_HASH");
        return { sha256, bytes: options.manifest ? Buffer.concat(chunks, count) : undefined };
    } finally {
        await handle.close();
    }
}

/**
 * The call site has already observed a symlink with lstat, so a subsequent real readlink disappearing or a type
 * replacement must be classified as a change; permission and other system failures still go through the controlled
 * errno mapping, and a loss after one observation is not misreported as an initial inventory missing member.
 */
async function observedReadlink(path: string): Promise<string> {
    return readlink(path).catch((error) => {
        if (["ENOENT", "ENOTDIR", "ELOOP", "EINVAL"].includes(error?.code)) fail("MAC_INVENTORY_CHANGED");
        ioError(error);
    });
}

/**
 * A bounded link consumes the raw target component by component, and every expansion re-holds the same explicit
 * framework root and counts hops; intermediate nodes must be physical directories, and a final realpath prefix must not
 * mask a transient escape, dangling target, or non-directory intermediate member.
 */
function resolveLinks(manifest: Readonly<MacRuntimeManifestV2>, policy: Policy) {
    const directories = new Set(manifest.directories);
    const files = new Set(manifest.files.map((file) => file.path));
    const links = new Map(manifest.links.map((link) => [link.path, link.target]));
    const graph = new Map<string, string[]>([
        [".", []],
        ...manifest.directories.map((path): [string, string[]] => [path, []]),
    ]);
    for (const path of manifest.directories) requirePresent(graph.get(dirname(path))).push(path);
    for (const link of manifest.links) {
        const root = requirePresent(policy.layout.frameworkRoots.find((root) => link.path.startsWith(root + "/")));
        const rootDepth = root.split("/").length;
        const current = dirname(link.path).split("/");
        let pending: (string | { leave: string })[] = [...link.target.split("/"), { leave: link.path }];
        let hops = 1;
        const active = new Set([link.path]);
        while (pending.length) {
            const part = requirePresent(pending.shift());
            if (typeof part !== "string") {
                active.delete(part.leave);
                continue;
            }
            if (!directories.has(current.join("/"))) fail("MAC_LINK_TARGET");
            if (part === ".") continue;
            if (part === "..") {
                if (current.length <= rootDepth) fail("MAC_LINK_TARGET");
                current.pop();
                continue;
            }
            const candidate = [...current, part].join("/");
            const target = links.get(candidate);
            if (target !== undefined) {
                /**
                 * The expansion-end marker precisely tracks the currently active link, and a recursive target is
                 * immediately identified as a cycle even if it keeps growing a suffix; accessing the same alias after
                 * leaving expansion is still legitimate, and the whole-run visited set must not wrongly reject a
                 * bounded repeated directory hop.
                 */
                if (active.has(candidate)) fail("MAC_LINK_CYCLE");
                active.add(candidate);
                if (++hops > L.linkHops) fail("MAC_LINK_LIMIT");
                pending = [...target.split("/"), { leave: candidate }, ...pending];
            } else {
                if (!files.has(candidate) && !directories.has(candidate)) fail("MAC_LINK_TARGET");
                current.push(part);
            }
        }
        const endpoint = current.join("/");
        if (directories.has(endpoint)) requirePresent(graph.get(dirname(link.path))).push(endpoint);
        else if (!files.has(endpoint)) fail("MAC_LINK_TARGET");
    }
    /**
     * Even without a link-to-link resolution cycle, a directory alias can return an ancestor to form an infinite
     * virtual tree, so the joint graph of physical directory edges and directory alias edges is validated separately;
     * topology elimination is not recursive, and the graph size is constrained by the total entry and link budgets.
     */
    const indegree = new Map([...graph.keys()].map((path) => [path, 0]));
    for (const edges of graph.values())
        for (const path of edges) indegree.set(path, requirePresent(indegree.get(path)) + 1);
    const queue = [...indegree].filter(([, degree]) => degree === 0).map(([path]) => path);
    let visited = 0;
    for (let i = 0; i < queue.length; i++) {
        const path = requirePresent(queue[i]);
        visited++;
        for (const child of requirePresent(graph.get(path))) {
            const next = requirePresent(indegree.get(child)) - 1;
            indegree.set(child, next);
            if (!next) queue.push(child);
        }
    }
    if (visited !== graph.size) fail("MAC_LINK_CYCLE");
}

/**
 * Public verification first synchronously snapshots the policy, then reads only the fixed root manifest and the fully
 * enumerated physical members; directory links are never expanded during enumeration, and the result is only a deeply
 * frozen static inventory observation that cannot grant execution capability to an old loader, native plugin, or
 * process.
 */
export async function verifyMacRuntimeManifestV2(
    rootInput: string,
    expected: Expected,
): Promise<MacRuntimeStaticInventory> {
    const policy = policySnapshot(expected);
    try {
        const { root, info: rootInfo } = await checkRoot(rootInput);
        const manifestPath = join(root, manifestName);
        const manifestInfo = await lstat(manifestPath, { bigint: true });
        const raw = await readRegular(manifestPath, manifestInfo, { manifest: true });
        const manifest = parseWithPolicy(requirePresent(raw.bytes), policy);
        const files = new Map(manifest.files.map((file) => [file.path, file]));
        const directories = new Set(manifest.directories);
        const links = new Map(manifest.links.map((link) => [link.path, link.target]));
        const observed = new Map<string, Observed>([
            [".", { info: rootInfo }],
            [manifestName, { info: manifestInfo }],
        ]);
        const identities = new Set([`${manifestInfo.dev}:${manifestInfo.ino}`]);
        const register = collisionRegistry();
        register(manifestName);
        let entries = 0;
        let actualTotal = 0;
        let declaredTotal = 0;
        const stack = [""];
        while (stack.length) {
            const prefix = requirePresent(stack.pop());
            const directory = await opendir(join(root, prefix)).catch((error) =>
                ioError(error, "MAC_INVENTORY_CHANGED"),
            );
            for await (const entry of directory) {
                if (!prefix && entry.name === manifestName) continue;
                if (++entries > L.totalEntries) fail("MAC_MANIFEST_LIMIT");
                const path = pathValue(prefix ? `${prefix}/${entry.name}` : entry.name);
                register(path);
                const fullPath = join(root, path);
                const info = await lstat(fullPath, { bigint: true }).catch((error) =>
                    ioError(error, "MAC_INVENTORY_CHANGED"),
                );
                if (info.isDirectory()) {
                    if (!directories.has(path)) {
                        if (files.has(path) || links.has(path)) fail("MAC_INVENTORY_TYPE");
                        fail("MAC_INVENTORY_UNLISTED");
                    }
                    if (![0o555, 0o755].includes(Number(info.mode & 0o7777n))) fail("MAC_INVENTORY_MODE");
                    observed.set(path, { info });
                    stack.push(path);
                } else if (info.isSymbolicLink()) {
                    const target = links.get(path);
                    if (target === undefined) {
                        if (files.has(path) || directories.has(path)) fail("MAC_INVENTORY_TYPE");
                        fail("MAC_INVENTORY_UNLISTED");
                    }
                    if ((await observedReadlink(fullPath)) !== target) fail("MAC_LINK_TARGET");
                    observed.set(path, { info, target });
                } else if (info.isFile()) {
                    const file = files.get(path);
                    if (!file) {
                        if (directories.has(path) || links.has(path)) fail("MAC_INVENTORY_TYPE");
                        fail("MAC_INVENTORY_UNLISTED");
                    }
                    regular(info, file.mode);
                    const identity = `${info.dev}:${info.ino}`;
                    if (identities.has(identity)) fail("MAC_INVENTORY_HARDLINK");
                    identities.add(identity);
                    if (info.size > BigInt(L.fileBytes)) fail("MAC_MANIFEST_LIMIT");
                    declaredTotal += Number(info.size);
                    if (declaredTotal > L.totalFileBytes) fail("MAC_MANIFEST_LIMIT");
                    await readRegular(fullPath, info, {
                        manifest: false,
                        file,
                        addBytes: (count) => {
                            actualTotal += count;
                            if (actualTotal > L.totalFileBytes) fail("MAC_MANIFEST_LIMIT");
                        },
                    });
                    observed.set(path, { info });
                } else fail("MAC_INVENTORY_TYPE");
            }
        }
        for (const path of [...directories, ...files.keys(), ...links.keys()])
            if (!observed.has(path)) fail("MAC_INVENTORY_MISSING");
        resolveLinks(manifest, policy);
        for (const [path, value] of observed) {
            const fullPath = path === "." ? root : join(root, path);
            const after = await lstat(fullPath, { bigint: true }).catch((error) =>
                ioError(error, "MAC_INVENTORY_CHANGED"),
            );
            if (
                !same(value.info, after) ||
                (value.target !== undefined && (await observedReadlink(fullPath)) !== value.target)
            )
                fail("MAC_INVENTORY_CHANGED");
        }
        return Object.freeze({
            kind: "MAC_RUNTIME_STATIC_INVENTORY",
            root,
            platform: "darwin",
            arch: policy.arch,
            manifestSha256: raw.sha256,
            manifest,
            regularFileCount: files.size,
            directoryCount: directories.size,
            linkCount: links.size,
            totalFileBytes: actualTotal,
        });
    } catch (error) {
        ioError(error);
    }
}
