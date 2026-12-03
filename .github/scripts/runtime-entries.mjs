import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
    lstat,
    mkdir,
    open,
    readFile,
    readdir,
    realpath,
    rm,
    statfs,
    writeFile,
    appendFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { release } from "node:os";
import { pathToFileURL, fileURLToPath } from "node:url";
import { runBoundedAssetCli } from "../../runtime/scripts/runtime-assets-ci-process.mjs";

const JSON_LIMIT = 4 * 1024 ** 2,
    ARTIFACT_LIMIT = 2 * 1024 ** 2;
// Delivered build and install scripts keep only their Git object identity and do not participate in entry sourcing or
// execution; selection and the final complete inventory share the frozen exact ordered set, and newly added nearby
// hooks are still rejected, so this policy cannot expand automatically from directory scans or current executable bits.
const EXECUTABLE_EXCLUSIONS = Object.freeze([
    "build.sh",
    "deploy/desktop/linux/before-install.sh",
    "deploy/desktop/linux/before-remove.sh",
    "deploy/desktop/macos/scripts/preinstall",
    "deploy/install.sh",
    "deploy/start.sh",
]);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const refFor = (path, bytes) => ({ path, sizeBytes: bytes.length, sha256: hash(bytes) });
const now = () => new Date().toISOString();
const fail = (code) => {
    throw new Error(code);
};
const equal = (a, b) => {
    try {
        assert.deepEqual(a, b);
        return true;
    } catch {
        return false;
    }
};
const commandPass = (v) =>
    v?.admitted === true &&
    v.closeConfirmed === true &&
    v.exit === 0 &&
    v.signal === null &&
    v.error === null &&
    v.timedOut === false &&
    v.truncated === false;
const same = (a, b) =>
    ["dev", "ino", "mode", "nlink", "size", "mtimeNs", "ctimeNs"].every((k) => a[k] === b[k]);
const contained = (a, b) => b === a || b.startsWith(a + sep);

// Paths share limited portability rules across the three boundaries of Git, source, and retained copy, while per-level
// case collisions are checked separately by the inventory; normalizing dot components first is forbidden, or an illegal
// raw path could be erased and quietly assume the identity of a legitimate file.
function portable(path, code) {
    if (
        typeof path !== "string" ||
        !path ||
        Buffer.byteLength(path) > 1024 ||
        path.split("/").length > 64 ||
        path
            .split("/")
            .some(
                (v) =>
                    !v ||
                    v === "." ||
                    v === ".." ||
                    v.length > 255 ||
                    /[^\x20-\x7e]|[\\:<>"|?*]|[. ]$/.test(v) ||
                    /\.asar$/i.test(v) ||
                    /^(con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])$/i.test(v.split(".")[0]),
            )
    )
        fail(code);
    return path;
}

/**
 * Native admission binds the manual purpose, the complete reviewed commit, the real Darwin kernel, and the current
 * process architecture together, and a declared target cannot override host facts; Linux unit tests call only explicit
 * fact samples, while the production entry point always re-acquires these fields from the system and CI environment.
 */
export function admitEntryRun(value) {
    if (
        value.event !== "workflow_dispatch" ||
        value.purpose !== "entry-inputs" ||
        !/^[a-f0-9]{40}$/.test(value.source ?? "") ||
        value.source !== value.commit ||
        value.platform !== "darwin" ||
        !["x64", "arm64"].includes(value.arch) ||
        value.arch !== value.expectedArch ||
        !/^24\.\d+\.\d+$/.test(value.release ?? "") ||
        value.nodeVersion !== "v24.22.1"
    )
        fail("ENTRY_ADMISSION");
    return Object.freeze({ ...value });
}

/**
 * Source selection is based on the raw Git mode of the complete commit tree rather than the current executable bit,
 * excluding only the six approved scripts; it retains each object's identity and exclusion reason, and rejects all
 * links, submodules, newly executable files, duplicate paths, and parent-directory case collisions.
 */
export function selectGitInventory(raw) {
    if (!Buffer.isBuffer(raw) || raw.length > JSON_LIMIT || !raw.length || raw.at(-1) !== 0)
        fail("ENTRY_GIT");
    const rows = new TextDecoder("utf-8", { fatal: true }).decode(raw).split("\0").slice(0, -1);
    if (rows.length > 40000) fail("ENTRY_GIT");
    const selected = [],
        excluded = [],
        seen = new Set(),
        prefixes = new Map();
    for (const row of rows) {
        const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(row);
        if (!match) fail("ENTRY_GIT");
        const [, mode, gitBlob, path] = match;
        portable(path, "ENTRY_GIT");
        if (seen.has(path)) fail("ENTRY_GIT");
        seen.add(path);
        let prefix = "";
        for (const part of path.split("/")) {
            prefix = prefix ? `${prefix}/${part}` : part;
            const old = prefixes.get(prefix.toLowerCase());
            if (old && old !== prefix) fail("ENTRY_GIT");
            prefixes.set(prefix.toLowerCase(), prefix);
        }
        if (mode === "100644") selected.push({ path, mode, gitBlob });
        else {
            if (!EXECUTABLE_EXCLUSIONS.includes(path)) fail("ENTRY_GIT");
            excluded.push({ path, mode, gitBlob, reason: "TRACKED_EXECUTABLE" });
        }
    }
    return {
        selected: selected.sort((a, b) => a.path.localeCompare(b.path)),
        excluded: excluded.sort((a, b) => a.path.localeCompare(b.path)),
    };
}

// Records plain directory identities level by level from the real root down to the file's parent, allowing only
// platform plain paths above the root; ancestors are rechecked before and after reading the file, rejecting observed
// replacement, but it does not claim that a same-UID adversary cannot conduct an invisible race between observations.
async function ancestors(root, path, code) {
    if (!isAbsolute(root) || resolve(root) !== root || (await realpath(root)) !== root) fail(code);
    const observations = [];
    for (let parent = dirname(join(root, path)); ; parent = dirname(parent)) {
        const info = await lstat(parent, { bigint: true });
        if (
            !info.isDirectory() ||
            (Number(info.mode & 0o22n) !== 0 && parent !== "/tmp" && parent !== "/dev/shm")
        )
            fail(code);
        observations.push([parent, info]);
        if (parent === dirname(parent)) break;
    }
    return async () => {
        for (const [path, before] of observations)
            if (!same(before, await lstat(path, { bigint: true }))) fail(code);
    };
}

/**
 * Every source file must be physically single-linked with permissions of exactly 444 or 644, and the commit mode cannot
 * substitute for the actual attributes; the held descriptor compares identity and expected bytes before and after
 * reading, and it never chmods, rewrites, or packages a private copy as a qualified source.
 */
export async function readSourceFile(root, ref) {
    portable(ref.path, "ENTRY_SOURCE");
    const finish = await ancestors(root, ref.path, "ENTRY_SOURCE"),
        path = join(root, ref.path),
        before = await lstat(path, { bigint: true });
    if (
        !before.isFile() ||
        before.nlink !== 1n ||
        ![0o444, 0o644].includes(Number(before.mode & 0o7777n)) ||
        before.size > BigInt(ref.path.endsWith(".json") ? JSON_LIMIT : 16 * 1024 ** 2)
    )
        fail("ENTRY_SOURCE");
    const handle = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
        if (!same(before, await handle.stat({ bigint: true }))) fail("ENTRY_SOURCE");
        const bytes = await handle.readFile();
        if (
            !same(before, await handle.stat({ bigint: true })) ||
            !same(before, await lstat(path, { bigint: true })) ||
            bytes.length !== ref.sizeBytes ||
            hash(bytes) !== ref.sha256
        )
            fail("ENTRY_SOURCE");
        await finish();
        return bytes;
    } finally {
        await handle.close();
    }
}

/**
 * Default environment files may not enter the build even when tracked by Git, while package and configuration
 * candidates must have a same-path source binding; the check covers every source ancestor and ancestors outside the
 * repository, absence accepts only ENOENT, and permission or link errors cannot masquerade as non-existence.
 */
export async function qualifyAmbientInputs(root, refs) {
    const bound = new Set(refs.map((v) => v.path)),
        absent = [],
        present = [];
    const check = async (path, allowed) => {
        try {
            const info = await lstat(path);
            if (!allowed || !info.isFile() || info.isSymbolicLink()) fail("ENTRY_AMBIENT");
            present.push(relative(root, path));
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
            absent.push(relative(root, path));
        }
    };
    for (const name of [".env", ".env.local", ".env.production", ".env.production.local"])
        await check(join(root, name), false);
    const dirs = new Set([""]);
    for (const ref of refs)
        for (let parent = dirname(ref.path); parent !== "."; parent = dirname(parent))
            dirs.add(parent);
    if (dirs.size > 40000) fail("ENTRY_AMBIENT");
    for (const dir of [...dirs].sort())
        for (const name of ["package.json", "tsconfig.json", "jsconfig.json"]) {
            const path = dir ? `${dir}/${name}` : name;
            await check(join(root, path), bound.has(path));
        }
    for (let dir = dirname(root), count = 0; ; dir = dirname(dir)) {
        if (++count > 64) fail("ENTRY_AMBIENT");
        for (const name of ["package.json", "tsconfig.json", "jsconfig.json"])
            await check(join(dir, name), false);
        if (dir === dirname(dir)) break;
    }
    return { absent: absent.sort(), present: present.sort() };
}

// The retention area copies only metadata already held and digest-verified, and complete consumer references remain in
// a separate map rather than rewriting the production receipt; the fixed two MiB total is tighter than the existing
// sixty-four MiB, preventing failure logs from letting the upload directory grow unbounded or carrying source bodies.
function metadataPlan(documents) {
    if (!Array.isArray(documents) || documents.length > 128) fail("ENTRY_METADATA");
    const seen = new Set();
    let total = 0;
    return documents.map(({ ref, bytes }, index) => {
        portable(ref?.path, "ENTRY_METADATA");
        if (
            !Buffer.isBuffer(bytes) ||
            bytes.length > JSON_LIMIT ||
            !equal(ref, refFor(ref.path, bytes)) ||
            seen.has(ref.path.toLowerCase())
        )
            fail("ENTRY_METADATA");
        seen.add(ref.path.toLowerCase());
        total += bytes.length;
        if (total > ARTIFACT_LIMIT - 65536) fail("ENTRY_METADATA");
        return {
            path: `${String(index).padStart(3, "0")}-${ref.path.split("/").at(-1)}`,
            consumerRef: { ...ref },
            sizeBytes: bytes.length,
            sha256: hash(bytes),
            bytes: Buffer.from(bytes),
        };
    });
}

/**
 * The caller supplies an exclusive retention root that does not yet exist, and all documents are checked and copied as
 * held in one pass before the directory is created; the manifest describes only this run's limited copies, receipt
 * original paths and digests stay unchanged, and end users can use it to distinguish the original consumed namespace
 * from the download metadata location.
 */
export async function sealMetadata(root, documents) {
    const planned = metadataPlan(documents);
    const manifest = {
        format: "VERIQ_ENTRY_CI_METADATA_V1",
        files: planned.map(({ bytes: _bytes, ...item }) => item),
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest) + "\n");
    if (
        manifestBytes.length > JSON_LIMIT ||
        manifestBytes.length + planned.reduce((n, v) => n + v.sizeBytes, 0) > ARTIFACT_LIMIT
    )
        fail("ENTRY_METADATA");
    await mkdir(root, { mode: 0o700 });
    for (const item of planned)
        await writeFile(join(root, item.path), item.bytes, { flag: "wx", mode: 0o600 });
    await writeFile(join(root, "manifest.json"), manifestBytes, {
        flag: "wx",
        mode: 0o600,
    });
    await verifyMetadata(root);
    return manifest;
}

/**
 * Before download or upload, independently verify the retention root, the manifest, and exactly these regular
 * single-linked copies, rejecting extra files and links outright; this checks the metadata copy's own bytes and never
 * claims, based on a downloaded receipt, to have re-hashed entry or dependency bodies that were not retained.
 */
export async function verifyMetadata(root) {
    const rootInfo = await lstat(root);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || (rootInfo.mode & 0o7777) !== 0o700)
        fail("ENTRY_METADATA");
    const read = async (path) => {
        const info = await lstat(join(root, path), { bigint: true });
        if (
            !info.isFile() ||
            info.nlink !== 1n ||
            info.size > BigInt(JSON_LIMIT) ||
            (info.mode & 0o7777n) !== 0o600n
        )
            fail("ENTRY_METADATA");
        const handle = await open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            if (!same(info, await handle.stat({ bigint: true }))) fail("ENTRY_METADATA");
            const chunks = [];
            let size = 0;
            for await (const bytes of handle.createReadStream({ autoClose: false })) {
                size += bytes.length;
                if (size > Number(info.size)) fail("ENTRY_METADATA");
                chunks.push(bytes);
            }
            if (
                !same(info, await handle.stat({ bigint: true })) ||
                !same(info, await lstat(join(root, path), { bigint: true }))
            )
                fail("ENTRY_METADATA");
            return Buffer.concat(chunks);
        } finally {
            await handle.close();
        }
    };
    const manifestBytes = await read("manifest.json");
    const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
    if (
        manifest.format !== "VERIQ_ENTRY_CI_METADATA_V1" ||
        !Array.isArray(manifest.files) ||
        manifest.files.length > 128
    )
        fail("ENTRY_METADATA");
    const names = await readdir(root);
    if (!equal(names.sort(), ["manifest.json", ...manifest.files.map((v) => v.path)].sort()))
        fail("ENTRY_METADATA");
    let total = manifestBytes.length;
    const refs = new Set();
    for (const item of manifest.files) {
        portable(item.path, "ENTRY_METADATA");
        portable(item.consumerRef?.path, "ENTRY_METADATA");
        if (item.path.includes("/") || refs.has(item.consumerRef.path.toLowerCase()))
            fail("ENTRY_METADATA");
        refs.add(item.consumerRef.path.toLowerCase());
        const bytes = await read(item.path);
        total += bytes.length;
        if (
            total > ARTIFACT_LIMIT ||
            !equal(item.consumerRef, refFor(item.consumerRef.path, bytes)) ||
            item.sizeBytes !== bytes.length ||
            item.sha256 !== hash(bytes)
        )
            fail("ENTRY_METADATA");
    }
    return manifest;
}

/**
 * A completed production callback is still only a provisional result, and actual command observations must be
 * written to the caller's log before returning to the producer; an unknown close or incomplete transaction
 * immediately forbids final scanning and cleanup, while an ordinary failure keeps the first error and releases
 * caller resources only after close is confirmed.
 */
export async function runEntryOperation({ journal, produce, verifyFinal, cleanup }) {
    let first,
        value,
        unknown = false;
    const command = async (invocation) => {
        const item = { invocation: structuredClone(invocation), started: now() };
        journal.commands.push(item);
        let result;
        try {
            result = await runBoundedAssetCli(invocation);
        } catch (error) {
            unknown = true;
            throw error;
        }
        item.finished = now();
        const { stdout, stderr, ...observation } = result;
        item.observation = observation;
        item.stdout = Buffer.from(stdout);
        item.stderr = Buffer.from(stderr);
        if (result.closeConfirmed !== true) unknown = true;
        return result;
    };
    try {
        value = await produce(command);
        if (unknown) fail("ENTRY_UNKNOWN_CLOSE");
        if (journal.commands.some((item) => !commandPass(item.observation)))
            fail("ENTRY_COMMAND_FAILED");
        await verifyFinal();
    } catch (error) {
        first = error;
        unknown ||= error.cleanup === "INCOMPLETE";
        for (const name of Object.keys(journal.stages ?? {}))
            if (journal.stages[name] === "STARTED")
                journal.stages[name] = unknown ? "INCOMPLETE" : "FAILED";
    }
    if (!unknown)
        try {
            await cleanup();
        } catch (error) {
            first ??= error;
            journal.cleanupError = error.code ?? error.message ?? "ENTRY_CLEANUP_FAILED";
            unknown = true;
        }
    const result = {
        status: unknown ? "INCOMPLETE" : first ? "FAILED" : "PASS",
        error: first ? (first.code ?? first.message ?? "ENTRY_FAILED") : null,
    };
    journal.final = result;
    return { ...result, value };
}

/**
 * The installed TypeScript is responsible for parsing real JSONC and extends, and the read hook permits only
 * configuration bytes from the complete source binding; the configuration result is not written into artifacts, records
 * contain only path and digest, and empty-directory enumeration keeps unrelated source globs from broadening the
 * qualification check.
 */
export function qualifyTypeScriptConfigs(root, refs, ts) {
    const bound = new Map(refs.map((v) => [resolve(root, v.path), v])),
        reads = new Map();
    const read = (path) => {
        const absolute = resolve(path),
            ref = bound.get(absolute);
        if (!ref || !contained(root, absolute)) fail("ENTRY_CONFIG");
        const text = ts.sys.readFile(absolute);
        if (text === undefined) fail("ENTRY_CONFIG");
        const bytes = Buffer.from(text);
        if (!equal(ref, refFor(ref.path, bytes))) fail("ENTRY_CONFIG");
        reads.set(ref.path, ref);
        return text;
    };
    const host = {
        useCaseSensitiveFileNames: true,
        getCurrentDirectory: () => root,
        readDirectory: () => [],
        fileExists: (path) => {
            const present = ts.sys.fileExists(path);
            if (present && !bound.has(resolve(path))) fail("ENTRY_CONFIG");
            return present;
        },
        readFile: read,
        onUnRecoverableConfigFileDiagnostic: () => fail("ENTRY_CONFIG"),
    };
    for (const ref of refs.filter((v) =>
        /(^|\/)(?:tsconfig|jsconfig)(?:[.][^/]*)?\.json$/.test(v.path),
    )) {
        const parsed = ts.getParsedCommandLineOfConfigFile(join(root, ref.path), {}, host);
        if (!parsed || parsed.errors.some((v) => ![18002, 18003].includes(v.code)))
            fail("ENTRY_CONFIG");
    }
    return { reads: [...reads.values()].sort((a, b) => a.path.localeCompare(b.path)) };
}

// This private error carries only the limited diagnostic constructed by the fixed environment gate and still keeps the
// original ENTRY_ENVIRONMENT message and failing exit; serialization is fixed at construction and does not accept the
// underlying error body, and the CLI renders only this class, preventing an arbitrary exception from forging same-named
// properties and leaking input values.
class EntryEnvironmentError extends Error {
    constructor(diagnostic) {
        super("ENTRY_ENVIRONMENT");
        Object.defineProperty(this, "diagnostic", { value: Object.freeze(diagnostic) });
        Object.defineProperty(this, "serializedDiagnostic", { value: JSON.stringify(diagnostic) });
    }
}

/**
 * The production process receives only the minimal environment explicitly passed by the workflow, and inherited values
 * were already cleared by env before starting Node and registering tsx; here the key set and production mode are
 * verified again, environment values, credentials, and configuration bodies are not printed, and this predicate is
 * always strict, with approved Mac metadata deletion possible only at the upstream startup boundary.
 */
export function checkCleanEnvironment(env) {
    const allowed = new Set([
        "PATH",
        "HOME",
        "LANG",
        "CI",
        "NODE_ENV",
        "NODE_DISABLE_COMPILE_CACHE",
        "TMPDIR",
        "TSX_TMPDIR",
        "XDG_CACHE_HOME",
        "ELECTRON_SKIP_BINARY_DOWNLOAD",
        "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD",
        "GITHUB_EVENT_NAME",
        "GITHUB_SHA",
        "GITHUB_WORKSPACE",
        "GITHUB_RUN_ID",
        "GITHUB_RUN_ATTEMPT",
        "GITHUB_OUTPUT",
        "ENTRY_PURPOSE",
        "MANUAL_SOURCE",
        "EXPECTED_ARCH",
        "ENTRY_OWNED_ROOT",
        "npm_config_userconfig",
        "npm_config_globalconfig",
        "npm_config_cache",
        "npm_config_registry",
    ]);
    const unexpected = Object.keys(env)
            .filter((key) => !allowed.has(key))
            .sort(),
        productionModeMatch = env.NODE_ENV === "production",
        compileCacheDisabled = env.NODE_DISABLE_COMPILE_CACHE === "1";
    if (unexpected.length || !productionModeMatch || !compileCacheDisabled) {
        // Key names take only the first sixteen entries after sorting; a valid ASCII environment name is at most
        // ninety-six characters, and whitespace, newlines, or non-ASCII characters are all replaced with a fixed
        // placeholder; with the fixed fields the serialization is under four KiB, and actual environment values never
        // enter the diagnostic object.
        const names = unexpected
            .slice(0, 16)
            .map((key) =>
                /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
                    ? key.slice(0, 96)
                    : "INVALID_ENVIRONMENT_NAME",
            )
            .sort();
        throw new EntryEnvironmentError({
            phase: "INITIAL",
            unexpectedNamePresent: unexpected.length > 0,
            productionModeMatch,
            compileCacheDisabled,
            unexpectedNameCount: unexpected.length,
            unexpectedNames: Object.freeze(names),
        });
    }
    return {
        allowedNames: Object.keys(env).sort(),
        nodeEnv: "production",
        inheritedInjection: false,
    };
}

/**
 * The startup boundary first checks full native eligibility, then drops the single approved owned metadata key and
 * applies the original strict gate; host samples are for portable tests only. The production entry point passes only
 * actual process facts. A nonconforming call does not modify the environment and rejects only after preserving the
 * original strict diagnostic; the drop result records only a boolean and does not claim that framework internal state
 * or the subprocess environment was reset.
 */
export function qualifyEntryStartup(env, host) {
    let admission;
    try {
        admission = admitEntryRun({
            event: env.GITHUB_EVENT_NAME,
            purpose: env.ENTRY_PURPOSE,
            source: env.MANUAL_SOURCE,
            commit: env.GITHUB_SHA,
            platform: host.platform,
            arch: host.arch,
            expectedArch: env.EXPECTED_ARCH,
            release: host.release,
            nodeVersion: host.nodeVersion,
        });
        if (env.CI !== "true" || host.electron || host.argumentCount !== 2) fail("ENTRY_ADMISSION");
    } catch (error) {
        checkCleanEnvironment(env);
        throw error;
    }
    let macTextEncodingDiscarded = false;
    try {
        macTextEncodingDiscarded = Object.hasOwn(env, "__CF_USER_TEXT_ENCODING");
        if (macTextEncodingDiscarded && !Reflect.deleteProperty(env, "__CF_USER_TEXT_ENCODING"))
            fail("ENTRY_ENVIRONMENT");
        if (Object.hasOwn(env, "__CF_USER_TEXT_ENCODING")) fail("ENTRY_ENVIRONMENT");
    } catch {
        throw new EntryEnvironmentError({ phase: "MAC_METADATA", invariant: "ABSENCE_UNCONFIRMED" });
    }
    return { admission, qualification: checkCleanEnvironment(env), macTextEncodingDiscarded };
}

/**
 * The post-check environment check keeps the original main function's nine fixed paths and download-flag comparisons
 * and is called at the same position after directory creation; the independent export exists only to verify the real
 * rejection boundary item by item, does not accept an expected map supplied by the caller, and does not modify the
 * existing environment, command order, or allowed set.
 */
export function checkOwnedEnvironment(env, owned) {
    for (const [key, expected] of Object.entries({
        TMPDIR: join(owned, "tmp"),
        TSX_TMPDIR: join(owned, "tmp"),
        XDG_CACHE_HOME: join(owned, "toolcache"),
        npm_config_userconfig: join(owned, "user.npmrc"),
        npm_config_globalconfig: join(owned, "global.npmrc"),
        npm_config_cache: join(owned, "npm-cache"),
        npm_config_registry: "https://registry.npmjs.org/",
        ELECTRON_SKIP_BINARY_DOWNLOAD: "1",
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    }))
        if (env[key] !== expected)
            throw new EntryEnvironmentError({ phase: "OWNED_PATHS", invariant: key });
}

/**
 * Tools do not belong to the source tree; real links installed by pnpm and tool execute permission are allowed, but the
 * real path is pinned and bounded files are streamed; only identity, mode, link count, and digest are retained, and
 * native executable content or an entire dependency package is not uploaded as so-called payload evidence.
 * The 0700 mode observed for a private installation is accepted only within this tool qualification set, the mode is
 * recorded as-is, and the permission rules for source or output files are not changed.
 */
export async function toolIdentity(path) {
    const fixed = await realpath(path),
        before = await lstat(fixed, { bigint: true });
    if (
        !before.isFile() ||
        before.nlink < 1n ||
        before.size > 256n * 1024n ** 2n ||
        ![0o400, 0o600, 0o444, 0o644, 0o555, 0o700, 0o755].includes(Number(before.mode & 0o7777n))
    )
        fail("ENTRY_TOOL");
    const handle = await open(fixed, constants.O_RDONLY | constants.O_NOFOLLOW),
        digest = createHash("sha256");
    let sizeBytes = 0;
    try {
        if (!same(before, await handle.stat({ bigint: true }))) fail("ENTRY_TOOL");
        for await (const bytes of handle.createReadStream({ autoClose: false })) {
            sizeBytes += bytes.length;
            if (sizeBytes > Number(before.size)) fail("ENTRY_TOOL");
            digest.update(bytes);
        }
        if (
            !same(before, await handle.stat({ bigint: true })) ||
            !same(before, await lstat(fixed, { bigint: true })) ||
            (await realpath(path)) !== fixed ||
            sizeBytes !== Number(before.size)
        )
            fail("ENTRY_TOOL");
    } finally {
        await handle.close();
    }
    return {
        path: fixed,
        sizeBytes,
        sha256: digest.digest("hex"),
        mode: Number(before.mode & 0o7777n),
        links: Number(before.nlink),
    };
}

// The complete Git inventory is read in batches of one hundred paths to avoid the existing process manager's
// sixty-four KiB stdout limit; object bodies flow through a bounded pipe of native Git and system shasum without
// landing on disk or being uploaded, and the working-byte digest and object digest are obtained independently and
// then compared item by item for equality.
async function bindCheckout(root, commit, command) {
    const invoke = async (args) => {
        const result = await command({
            executable: "/usr/bin/git",
            args,
            cwd: root,
            timeoutMs: 5 * 60000,
        });
        if (!commandPass(result)) fail("ENTRY_GIT");
        return result.stdout;
    };
    if ((await invoke(["rev-parse", "HEAD"])).toString().trim() !== commit) fail("ENTRY_GIT");
    if ((await invoke(["status", "--porcelain", "--untracked-files=no"])).length) fail("ENTRY_GIT");
    const names = (await invoke(["ls-tree", "-r", "-z", "--name-only", commit]))
        .toString()
        .split("\0")
        .slice(0, -1);
    if (!names.length || names.length > 40000) fail("ENTRY_GIT");
    const rows = [],
        sizes = new Map();
    for (let index = 0; index < names.length; index += 100) {
        const bytes = await invoke([
            "ls-tree",
            "-r",
            "-l",
            "-z",
            commit,
            "--",
            ...names.slice(index, index + 100),
        ]);
        for (const row of bytes.toString().split("\0").slice(0, -1)) {
            const match = /^(\d+) blob ([a-f0-9]{40})\s+(\d+)\t(.+)$/.exec(row);
            if (!match) fail("ENTRY_GIT");
            sizes.set(match[4], Number(match[3]));
            rows.push(`${match[1]} blob ${match[2]}\t${match[4]}\0`);
        }
    }
    const inventory = selectGitInventory(Buffer.from(rows.join("")));
    if (
        inventory.selected.length + inventory.excluded.length !== names.length ||
        !equal(inventory.excluded.map((v) => v.path).sort(), EXECUTABLE_EXCLUSIONS)
    )
        fail("ENTRY_GIT");
    const pipeline =
        'set -euo pipefail; for oid in "$@"; do /usr/bin/git cat-file blob "$oid" | /usr/bin/shasum -a 256; done';
    const hashes = await command({
        executable: "/bin/bash",
        args: [
            "--noprofile",
            "--norc",
            "-c",
            pipeline,
            "git-blob-digests",
            ...inventory.selected.map((v) => v.gitBlob),
        ],
        cwd: root,
        timeoutMs: 5 * 60000,
    });
    if (!commandPass(hashes)) fail("ENTRY_GIT");
    const digestLines = hashes.stdout.toString().trimEnd().split("\n");
    if (digestLines.length !== inventory.selected.length) fail("ENTRY_GIT");
    const files = [],
        physical = [];
    for (const [index, item] of inventory.selected.entries()) {
        if (!/^[a-f0-9]{64}  -$/.test(digestLines[index])) fail("ENTRY_GIT");
        const ref = {
            path: item.path,
            sizeBytes: sizes.get(item.path),
            sha256: digestLines[index].slice(0, 64),
        };
        await readSourceFile(root, ref);
        const info = await lstat(join(root, item.path));
        files.push(ref);
        physical.push({
            ...item,
            ...ref,
            mode: info.mode & 0o7777,
            gitMode: item.mode,
            links: info.nlink,
        });
    }
    return {
        source: { schemaVersion: 1, kind: "SOURCE_BINDING", commit, files },
        inventory: {
            selected: physical,
            excluded: inventory.excluded,
            tracked: names.length,
            selectedCount: files.length,
        },
    };
}

// Raw logs come from settled manager observations, and the held copy never revisits an unknown build directory; if a
// single log exceeds the retention budget, a limited prefix and the digest of the original full length are explicitly
// saved, the log manifest also notes the truncation, and a prefix digest must not masquerade as the identity of the
// complete raw log.
function journalDocuments(journal) {
    const documents = [],
        serial = { ...journal, commands: [] };
    for (const [index, item] of journal.commands.entries()) {
        const { stdout, stderr, ...rest } = item,
            logs = {};
        for (const [kind, bytes] of [
            ["stdout", stdout],
            ["stderr", stderr],
        ])
            if (bytes) {
                const held = bytes.subarray(0, 65536),
                    path = `ci/command-${index}.${kind}`,
                    ref = refFor(path, held);
                documents.push({ ref, bytes: held });
                logs[kind] = {
                    retainedRef: ref,
                    originalSizeBytes: bytes.length,
                    originalSha256: hash(bytes),
                    retainedTruncated: held.length !== bytes.length,
                };
            }
        serial.commands.push({ ...rest, logs });
    }
    const bytes = Buffer.from(JSON.stringify(serial) + "\n");
    documents.push({ ref: refFor("ci/journal.json", bytes), bytes });
    return documents;
}

// The consumption window reads only the two trees already registered by the producer, reuses the official schema and
// reader for documents, and reads bodies separately from the tree root; the original source snapshot, actual trace,
// complete inventory, and literal imports are all verified inside the window, and the returned retained material
// contains only metadata with no source code or entry body.
async function verifyLiveViews({
    inputRoot,
    trees,
    source,
    builds,
    modules,
    retain,
    journal,
    tools,
}) {
    const {
        InputReader,
        contentLimit,
        document,
        schemas,
        scanRuntimeLiteralImports,
        classifyRuntimeModuleEdge,
    } = modules;
    assert.equal(trees.entries.root, "entries");
    assert.equal(trees.execution.root, "execution");
    const reader = new InputReader(inputRoot, undefined, ["entries", "execution"]);
    await reader.initialize();
    const keep = async (ref) => {
        const bytes = await reader.ref(ref, true);
        retain(ref, bytes);
        return bytes;
    };
    const fixed = async (name) => {
        const path = `input-evidence/${name}`,
            raw = await readFile(join(inputRoot, path));
        if (raw.length > JSON_LIMIT) fail("ENTRY_METADATA");
        const ref = refFor(path, raw);
        await keep(ref);
        return { ref, value: JSON.parse(raw.toString()) };
    };
    const sourceDocument = await fixed("source-binding.json");
    assert.deepEqual(await document(reader, sourceDocument.ref, schemas.source), source);
    const trace = (await fixed("vite-observation.json")).value;
    if (
        !Array.isArray(trace.sources) ||
        !Array.isArray(trace.outputs) ||
        trace.sources.length > 40000 ||
        trace.outputs.length > 40000
    )
        fail("ENTRY_TRACE");
    const sources = new Map(source.files.map((v) => [v.path, v]));
    for (const ref of source.files) await reader.ref(ref, false, contentLimit(ref.path), false);
    for (const path of trace.sources)
        if (!sources.has(path) || /^(?:desktop|web)\//.test(path)) fail("ENTRY_TRACE");
    for (const required of ["runtime/src/agent/desktop-entry.ts", "runtime/src/cli.ts"])
        if (!trace.sources.includes(required)) fail("ENTRY_TRACE");
    const verified = {},
        receipts = {};
    for (const kind of ["entries", "execution"]) {
        const bound = trees[kind],
            inventory = await document(reader, bound.inventory, schemas.inventory),
            receipt = await document(reader, bound.buildReceipt, schemas[kind]);
        await keep(bound.inventory);
        await keep(bound.buildReceipt);
        const { commandEvidence, ...build } = receipt.build;
        assert.deepEqual(build, builds[kind]);
        assert.equal(receipt.treeInventorySha256, bound.inventory.sha256);
        assert.deepEqual(inventory.links, []);
        assert.ok(inventory.files.every((v) => v.mode === 0o644));
        const facts = await reader.tree(bound, inventory, kind);
        await keep(commandEvidence);
        const bodyReader = new InputReader(join(inputRoot, bound.root), undefined, []);
        await bodyReader.initialize();
        const bodies = [];
        for (const file of inventory.files) {
            const bytes = await bodyReader.ref(
                file,
                true,
                /\.(?:js|mjs|cjs)$/.test(file.path) ? 16 * 1024 ** 2 : contentLimit(file.path),
                false,
            );
            const physical = await lstat(join(inputRoot, bound.root, file.path));
            assert.equal(physical.mode & 0o7777, file.mode);
            assert.equal(physical.nlink, 1);
            bodies.push({
                ...refFor(file.path, bytes),
                mode: physical.mode & 0o7777,
                links: physical.nlink,
            });
            const imports = /\.(?:js|mjs|cjs)$/.test(file.path)
                ? scanRuntimeLiteralImports(bytes, file.path).map((edge) =>
                      classifyRuntimeModuleEdge(
                          edge,
                          file.path,
                          inventory.files,
                          kind === "execution",
                      ),
                  )
                : [];
            if (kind === "entries") {
                const output = receipt.outputs.find((v) => v.path === file.path),
                    actual = trace.outputs.find((v) => v.path === file.path);
                assert.ok(output && actual);
                assert.deepEqual(output.imports, imports);
                assert.equal(actual.kind, output.kind);
                assert.equal(actual.sizeBytes, bytes.length);
                assert.equal(actual.sha256, hash(bytes));
                if (output.kind === "asset") assert.deepEqual(imports, []);
                assert.ok(
                    imports.every(
                        (v) => v.kind !== "external" || !v.specifier.startsWith("@veriq/"),
                    ),
                );
            }
        }
        await bodyReader.finish();
        receipts[kind] = receipt;
        verified[kind] = { ...facts, files: bodies };
        if (kind === "entries") {
            assert.deepEqual(receipt.entrypoints, { agent: "agent.js", cli: "cli.js" });
            assert.deepEqual(
                receipt.outputs.map((v) => v.path).sort(),
                inventory.files.map((v) => v.path).sort(),
            );
            assert.deepEqual(
                trace.outputs.map((v) => v.path).sort(),
                inventory.files.map((v) => v.path).sort(),
            );
            const cmd = JSON.parse((await reader.ref(commandEvidence, true)).toString()),
                observed = journal.commands.at(-1);
            assert.equal(cmd.operation, "VITE_BUILD");
            const { timeoutMs: requestedTimeout, ...requestedCommand } = cmd.invocation;
            const { timeoutMs: actualTimeout, ...actualCommand } = observed.invocation;
            assert.deepEqual(requestedCommand, actualCommand);
            assert.ok(actualTimeout > 0 && actualTimeout <= requestedTimeout);
            assert.equal(cmd.host.platform, "darwin");
            assert.equal(cmd.host.arch, process.arch);
            const { stdout, stderr, ...settlement } = cmd.observation;
            assert.ok(commandPass(settlement));
            assert.deepEqual(settlement, observed.observation);
            assert.deepEqual(await keep(stdout), observed.stdout);
            assert.deepEqual(await keep(stderr), observed.stderr);
            assert.ok(cmd.started <= observed.started && observed.finished <= cmd.finished);
            assert.deepEqual(
                cmd.tools.map((v) => v.name),
                ["node", "vite"],
            );
            for (const identity of cmd.tools.flatMap((v) => v.files)) {
                assert.deepEqual(await toolIdentity(identity.path), identity);
                assert.ok(
                    tools.some(({ requestedPath: _requestedPath, ...bound }) =>
                        equal(bound, identity),
                    ),
                );
            }
        } else {
            const names = [
                "worker",
                "provider",
                "compile-entry",
                "archive",
                "controlled-command",
                "controlled-child",
                "controlled-child-protocol",
                "controlled-child-preload",
            ].map((v) => `${v}.mjs`);
            assert.deepEqual(receipt.members.map((v) => v.path).sort(), names.sort());
            assert.deepEqual(inventory.files.map((v) => v.path).sort(), names.sort());
            for (const member of receipt.members) {
                assert.equal(member.sourcePath, `runtime/src/execution/${member.path}`);
                assert.equal(sources.get(member.sourcePath)?.sha256, member.sha256);
                assert.equal(
                    inventory.files.find((v) => v.path === member.path)?.sha256,
                    member.sha256,
                );
            }
            const copy = JSON.parse((await reader.ref(commandEvidence, true)).toString());
            assert.equal(copy.operation, "IN_PROCESS_SOURCE_COPY");
            assert.equal(copy.host.pid, process.pid);
            assert.equal(copy.host.platform, "darwin");
            assert.equal(copy.host.arch, process.arch);
            assert.equal("exit" in copy, false);
            assert.deepEqual(copy.members.slice().sort(), names.sort());
            assert.deepEqual(copy.producer, builds.execution.producer);
            assert.ok(copy.started <= copy.finished);
            assert.deepEqual(await toolIdentity(copy.node.files[0].path), copy.node.files[0]);
            assert.equal(copy.node.name, "node");
            assert.equal(copy.node.version, process.version);
        }
    }
    await reader.finish();
    journal.callback = {
        status: "VERIFIED_PROVISIONAL",
        trees,
        sourceSnapshots: source.files.length,
        originalLock: sources.get("pnpm-lock.yaml"),
        verified,
    };
    return { reader, receipts };
}

// The entry function loads tsx and the TypeScript product module only on explicit execution, and all installations and
// commands still go through the existing bounded manager; the transaction and build directories inside the exclusive
// parent root are siblings, and the callback's provisional result is upgraded to input-materialization pass only after
// the final source, configuration, and tool review succeeds.
async function main() {
    const env = process.env,
        { admission, qualification, macTextEncodingDiscarded } = qualifyEntryStartup(env, {
            platform: process.platform,
            arch: process.arch,
            release: release(),
            nodeVersion: process.version,
            electron: process.versions.electron,
            argumentCount: process.argv.length,
        });
    const sourceRoot = await realpath(env.GITHUB_WORKSPACE),
        owned = resolve(env.ENTRY_OWNED_ROOT);
    if (
        !isAbsolute(env.ENTRY_OWNED_ROOT) ||
        contained(sourceRoot, owned) ||
        contained(owned, sourceRoot) ||
        owned !== env.ENTRY_OWNED_ROOT
    )
        fail("ENTRY_OWNERSHIP");
    await mkdir(owned, { mode: 0o700 });
    for (const name of ["tmp", "toolcache", "tools", "transaction", "build"])
        await mkdir(join(owned, name), { mode: 0o700 });
    for (const name of ["user.npmrc", "global.npmrc"])
        await writeFile(join(owned, name), "", { flag: "wx", mode: 0o600 });
    checkOwnedEnvironment(env, owned);
    const documents = [],
        heldPaths = new Set(),
        retain = (ref, bytes) => {
            if (heldPaths.has(ref.path)) {
                const old = documents.find((v) => v.ref.path === ref.path);
                if (!equal(old.ref, ref) || !old.bytes.equals(bytes)) fail("ENTRY_METADATA");
                return;
            }
            documents.push({ ref: { ...ref }, bytes: Buffer.from(bytes) });
            heldPaths.add(ref.path);
        };
    const keepJson = (path, value) => {
        const bytes = Buffer.from(JSON.stringify(value) + "\n");
        retain(refFor(path, bytes), bytes);
    };
    const journal = {
        admission,
        environment: qualification,
        macTextEncodingDiscarded,
        run: env.GITHUB_RUN_ID,
        attempt: env.GITHUB_RUN_ATTEMPT,
        started: now(),
        commands: [],
        stages: Object.fromEntries(
            ["source", "tooling", "install", "guards", "build", "final", "cleanup"].map((name) => [
                name,
                "NOT_RUN",
            ]),
        ),
    };
    let active,
        work,
        before,
        tools = [],
        ts,
        callback,
        unregister;
    journal.tools = tools;
    const rememberTool = async (path) => ({ ...(await toolIdentity(path)), requestedPath: path });
    const buildRoot = join(owned, "build"),
        buildIdentity = await lstat(buildRoot, { bigint: true }),
        deadline = Date.now() + 23 * 60000;
    const stage = (name) => {
        active = name;
        journal.stages[name] = "STARTED";
    };
    const result = await runEntryOperation({
        journal,
        produce: async (rawCommand) => {
            const command = async (invocation) => {
                const timeoutMs = Math.min(invocation.timeoutMs, deadline - Date.now(), 16 * 60000);
                if (timeoutMs <= 0) fail("ENTRY_DEADLINE");
                return rawCommand({ ...invocation, timeoutMs });
            };
            const checkedCommand = async (
                executable,
                args,
                cwd = sourceRoot,
                timeoutMs = 5 * 60000,
            ) => {
                const observed = await command({ executable, args, cwd, timeoutMs });
                if (!commandPass(observed)) fail("ENTRY_COMMAND_FAILED");
                return observed;
            };
            stage("source");
            before = await bindCheckout(sourceRoot, admission.commit, command);
            keepJson("ci/git-before.json", before.inventory);
            keepJson("ci/source-binding.json", before.source);
            keepJson(
                "ci/ambient-before.json",
                await qualifyAmbientInputs(sourceRoot, before.source.files),
            );
            journal.stages.source = "PASS";
            const available = await statfs(owned, { bigint: true });
            journal.diskAvailableBefore = String(available.bavail * available.bsize);
            if (available.bavail * available.bsize < 512n * 1024n ** 2n) fail("ENTRY_DISK");
            stage("tooling");
            const npm = resolve(
                    dirname(process.execPath),
                    "../lib/node_modules/npm/bin/npm-cli.js",
                ),
                npmPackage = resolve(dirname(npm), "../package.json");
            tools.push(
                await rememberTool(process.execPath),
                await rememberTool(npm),
                await rememberTool(npmPackage),
            );
            await checkedCommand(
                process.execPath,
                [
                    npm,
                    "install",
                    "--prefix",
                    join(owned, "tools"),
                    "pnpm@11.25.0",
                    "--ignore-scripts",
                    "--no-audit",
                    "--no-fund",
                ],
                sourceRoot,
                5 * 60000,
            );
            const pnpmRoot = join(owned, "tools/node_modules/pnpm"),
                pnpm = join(pnpmRoot, "bin/pnpm.mjs"),
                pkg = JSON.parse(await readFile(join(pnpmRoot, "package.json"), "utf8"));
            if (
                pkg.name !== "pnpm" ||
                pkg.version !== "11.25.0" ||
                pkg.bin?.pnpm !== "bin/pnpm.mjs"
            )
                fail("ENTRY_TOOL");
            for (const path of [
                pnpm,
                join(pnpmRoot, "dist/pnpm.mjs"),
                join(pnpmRoot, "package.json"),
            ])
                tools.push(await rememberTool(path));
            const pnpmVersion = await checkedCommand(process.execPath, [pnpm, "--version"]);
            if (pnpmVersion.stdout.toString().trim() !== "11.25.0") fail("ENTRY_TOOL");
            journal.stages.tooling = "PASS";
            stage("install");
            await checkedCommand(
                process.execPath,
                [
                    pnpm,
                    "install",
                    "--frozen-lockfile",
                    "--ignore-scripts",
                    "--ignore-pnpmfile",
                    "--prod=false",
                    "--store-dir",
                    join(owned, "store"),
                ],
                sourceRoot,
                10 * 60000,
            );
            journal.stages.install = "PASS";
            // The tool version is also checked against the exact declaration in the bound package manifest, and the tsx
            // registration API, the actual loader, the Vite CLI and modules, and the TypeScript implementation each
            // have their own identity; this only establishes tool eligibility for this build and does not certify the
            // complete transitive dependency closure.
            const runtimePackage = JSON.parse(
                    await readSourceFile(
                        sourceRoot,
                        before.source.files.find((v) => v.path === "runtime/package.json"),
                    ),
                );
            const viteRoot = join(sourceRoot, "runtime/node_modules/vite"),
                tsxRoot = join(sourceRoot, "runtime/node_modules/tsx"),
                tsRoot = join(sourceRoot, "runtime/node_modules/typescript");
            for (const [root, name, version, members] of [
                [
                    viteRoot,
                    "vite",
                    runtimePackage.devDependencies.vite,
                    ["bin/vite.js", "dist/node/index.js"],
                ],
                [
                    tsxRoot,
                    "tsx",
                    runtimePackage.dependencies.tsx,
                    ["dist/loader.mjs", "dist/esm/api/index.mjs"],
                ],
                [
                    tsRoot,
                    "typescript",
                    runtimePackage.devDependencies.typescript,
                    ["lib/typescript.js"],
                ],
            ]) {
                const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
                if (manifest.name !== name || manifest.version !== version) fail("ENTRY_TOOL");
                for (const path of ["package.json", ...members])
                    tools.push(await rememberTool(join(root, path)));
            }
            keepJson("ci/tools-before.json", tools);
            ts = (await import(pathToFileURL(join(tsRoot, "lib/typescript.js")).href)).default;
            keepJson(
                "ci/config-before.json",
                qualifyTypeScriptConfigs(sourceRoot, before.source.files, ts),
            );
            await qualifyAmbientInputs(sourceRoot, before.source.files);
            for (const ref of before.source.files) await readSourceFile(sourceRoot, ref);
            stage("guards");
            await checkedCommand(
                process.execPath,
                [
                    "--import",
                    join(tsxRoot, "dist/loader.mjs"),
                    "--test",
                    "runtime/tests/runtime-entries-ci.test.mjs",
                    "runtime/tests/runtime-payload-entries.test.ts",
                    "runtime/tests/runtime-payload-graph.test.ts",
                ],
                sourceRoot,
                3 * 60000,
            );
            journal.stages.guards = "PASS";
            const api = await import(pathToFileURL(join(tsxRoot, "dist/esm/api/index.mjs")).href);
            unregister = api.register();
            const load = (path) => import(pathToFileURL(join(sourceRoot, path)).href);
            const [
                { withEntryInputViews },
                { ArchiveTransaction },
                tree,
                receipts,
                graph,
                { canonicalBytes },
            ] = await Promise.all([
                load("runtime/scripts/runtime-payload-entries.ts"),
                load("runtime/scripts/runtime-payload-transaction.ts"),
                load("runtime/scripts/runtime-payload-tree.ts"),
                load("runtime/scripts/runtime-payload-receipts.ts"),
                load("runtime/scripts/runtime-payload-graph.ts"),
                load("packages/contracts/src/index.ts"),
            ]);
            const source = before.source,
                find = (path) => {
                    const ref = source.files.find((v) => v.path === path);
                    if (!ref) fail("ENTRY_SOURCE");
                    return ref;
                },
                binding = {
                    commit: admission.commit,
                    sourceBindingSha256: hash(canonicalBytes(source)),
                    pnpmLockSha256: find("pnpm-lock.yaml").sha256,
                    target: { platform: "darwin", arch: admission.arch },
                    producer: find("runtime/scripts/runtime-payload-entries.ts"),
                };
            const builds = {
                entries: {
                    ...binding,
                    config: find("runtime/runtime.vite.config.mjs"),
                    toolNames: ["node", "vite"],
                },
                execution: { ...binding, config: binding.producer, toolNames: ["node"] },
            };
            stage("build");
            work = new ArchiveTransaction(
                sourceRoot,
                join(owned, "transaction"),
                "entry-inputs",
                undefined,
                "work",
            );
            await work.initialize();
            await withEntryInputViews(
                work,
                {
                    source,
                    ...builds,
                    buildRoot,
                    hostBuild: {
                        executable: process.execPath,
                        viteCli: join(viteRoot, "bin/vite.js"),
                        timeoutMs: Math.min(10 * 60000, deadline - Date.now()),
                        run: command,
                    },
                },
                async (inputRoot, trees) => {
                    callback = await verifyLiveViews({
                        inputRoot,
                        trees,
                        source,
                        builds,
                        modules: { ...tree, ...receipts, ...graph },
                        retain,
                        journal,
                        tools,
                    });
                },
            );
            journal.stages.build = "PASS";
            stage("final");
            const after = await bindCheckout(sourceRoot, admission.commit, command);
            assert.deepEqual(after, before);
            keepJson("ci/git-after.json", after.inventory);
            keepJson("ci/ambient-after.json", await qualifyAmbientInputs(sourceRoot, source.files));
            keepJson(
                "ci/config-after.json",
                qualifyTypeScriptConfigs(sourceRoot, source.files, ts),
            );
            for (const { requestedPath, ...identity } of tools)
                assert.deepEqual(await toolIdentity(requestedPath), identity);
            keepJson("ci/tools-after.json", tools);
        },
        verifyFinal: async () => {
            if (!callback || journal.stages.final !== "STARTED") fail("ENTRY_FINAL");
            await callback.reader.finish();
            await work.audit();
            journal.callback.status = "VERIFIED_FINAL";
            journal.stages.final = "PASS";
        },
        cleanup: async () => {
            stage("cleanup");
            if (work && !["CONFIRMED", "NOT_NEEDED"].includes(await work.cleanup()))
                fail("ENTRY_CLEANUP_INCOMPLETE");
            const current = await lstat(buildRoot, { bigint: true });
            if (!["dev", "ino", "mode"].every((key) => current[key] === buildIdentity[key]))
                fail("ENTRY_OWNERSHIP");
            await rm(buildRoot, { recursive: true });
            if (unregister) await unregister();
            journal.stages.cleanup = "PASS";
        },
    });
    if (active && journal.stages[active] === "STARTED") journal.stages[active] = result.status;
    journal.finished = now();
    journal.claim =
        "Two-tree entry input materialization only; no Runtime readiness, candidate execution, installed or MVP acce" +
            "ptance.";
    // Both failure and unknown close aggregate only observations and metadata already held, never scanning the work or
    // build directory again; the upload path is exposed only after the independent retention root is read back through
    // the complete manifest, and later workflows may upload only this root, so tool caches and source directories never
    // mix into artifacts.
    documents.push(...journalDocuments(journal));
    await sealMetadata(join(owned, "metadata"), documents);
    await appendFile(
        env.GITHUB_OUTPUT,
        `collection=SNAPSHOTTED\nupload_root=${join(owned, "metadata")}\nmaterialization=${result.status}\n`,
    );
    console.log(`Entry input materialization: ${result.status}`);
    if (result.status !== "PASS") process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        if (error instanceof EntryEnvironmentError)
            console.error(`Entry environment rejection: ${error.serializedDiagnostic}`);
        console.error(
            `Entry CI failed: ` +
                `${
                    /^[A-Z][A-Z0-9_]+$/.test(error.code ?? error.message) ? (
                        error.code ?? error.message) : "ENTRY_FAILURE"}`,
        );
        process.exitCode = 1;
    });
}
