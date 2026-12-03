import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, readlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// The layout tool owns bounded command settlement and physical-layout observation, and every
// default quota comes from an approved production input boundary. Tests may shrink quotas, but they
// cannot raise caps, change the process manager, or treat observations as executable release
// artifacts.
export const layoutObservationLimits = Object.freeze({
    instances: 4000,
    members: 40000,
    links: 1024,
    contentBytes: 16 * 1024 ** 3,
    pathBytes: 1024,
    manifestBytes: 1024 ** 2,
    jsonBytes: 4 * 1024 ** 2,
    metadataBytes: 64 * 1024 ** 2,
});
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fail = (code) => {
    throw new Error(code);
};
export const sameLayoutIdentity = (a, b) =>
    ["dev", "ino", "mode", "size", "mtimeNs", "ctimeNs"].every((key) => a[key] === b[key]);
export const insideLayoutRoot = (base, target) => target === base || target.startsWith(base + sep);

/**
 * A phase passes only with real admission, confirmed close of the direct child process, zero exit,
 * and no signal, error, deadline, or truncation; all these facts must hold together. A successful
 * exit code cannot override output overflow or an unknown close, nor does it prove that descendant
 * processes and transactions were cleaned up.
 */
export function classifyCommandResult(result) {
    return result?.admitted === true &&
        result.closeConfirmed === true &&
        result.exit === 0 &&
        result.signal === null &&
        result.error === null &&
        result.timedOut === false &&
        result.truncated === false
        ? "PASS"
        : "FAIL";
}

// Regular files always use a held descriptor that does not follow links, and path identity and
// descriptor identity are verified before and after reading. Chunked reading limits memory and
// observes body growth; the digest describes only the current quiescent source bytes and offers no
// atomic whole-tree promise under an adversarial parent-directory replacement.
export async function inspectLayoutFile(path, cap, retain = false, check = () => {}) {
    const before = await lstat(path, { bigint: true });
    if (!before.isFile() || before.size > BigInt(cap)) fail("LAYOUT_FILE_LIMIT");
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        if (!sameLayoutIdentity(before, await handle.stat({ bigint: true }))) fail("LAYOUT_CHANGED");
        const digest = createHash("sha256"),
            parts = [];
        let bytes = 0;
        for (;;) {
            check();
            const chunk = Buffer.alloc(65536),
                read = await handle.read(chunk, 0, chunk.length, null);
            if (!read.bytesRead) break;
            bytes += read.bytesRead;
            if (bytes > cap || bytes > Number(before.size)) fail("LAYOUT_FILE_LIMIT");
            digest.update(chunk.subarray(0, read.bytesRead));
            if (retain) parts.push(chunk.subarray(0, read.bytesRead));
        }
        if (
            bytes !== Number(before.size) ||
            !sameLayoutIdentity(before, await handle.stat({ bigint: true })) ||
            !sameLayoutIdentity(before, await lstat(path, { bigint: true }))
        )
            fail("LAYOUT_CHANGED");
        return {
            bytes,
            sha256: digest.digest("hex"),
            mode: Number(before.mode & 0o7777n),
            ...(retain ? { data: Buffer.concat(parts) } : {}),
        };
    } finally {
        await handle.close();
    }
}

// The raw UTF8 bytes of the manifest JSON are stored in a separate complete reference; parsing
// extracts only observation fields and rejects arrays, invalid encodings, and illegal declared
// types. Any custom fields remain preserved by the original manifest, never reserialized into a
// substitute text that would lose unknown fields or whitespace.
function parseManifest(bytes) {
    let value;
    try {
        value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
        fail("LAYOUT_MANIFEST_INVALID");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) fail("LAYOUT_MANIFEST_INVALID");
    for (const key of ["dependencies", "peerDependencies", "optionalDependencies", "peerDependenciesMeta"]) {
        if (value[key] !== undefined && (!value[key] || typeof value[key] !== "object" || Array.isArray(value[key])))
            fail("LAYOUT_MANIFEST_INVALID");
    }
    for (const key of ["dependencies", "peerDependencies", "optionalDependencies"]) {
        if (value[key] && Object.values(value[key]).some((constraint) => typeof constraint !== "string"))
            fail("LAYOUT_MANIFEST_INVALID");
    }
    if (
        value.bin !== undefined &&
        typeof value.bin !== "string" &&
        (!value.bin ||
            typeof value.bin !== "object" ||
            Array.isArray(value.bin) ||
            Object.values(value.bin).some((target) => typeof target !== "string"))
    )
        fail("LAYOUT_MANIFEST_INVALID");
    for (const key of ["name", "version"])
        if (value[key] !== undefined && typeof value[key] !== "string") fail("LAYOUT_MANIFEST_INVALID");
    return value;
}

// Directory-tree observation does not expand symbolic links, and package roots are identified only
// by the real node_modules location, the root package, and explicit workspaces. Nested same-name
// instances keep independent paths, regular files belong to the nearest package root, and a parent
// package cannot swallow a child's body or treat equal versions as the same instance.
function isPackageRoot(path, workspacePaths) {
    if (!path || workspacePaths.has(path)) return true;
    const parts = path.split("/"),
        name = parts.at(-1),
        parent = parts.at(-2);
    return (
        (parent === "node_modules" && !name.startsWith(".") && !name.startsWith("@")) ||
        (parts.at(-3) === "node_modules" && parent.startsWith("@") && !name.startsWith("."))
    );
}

/**
 * Record the complete physical instances, directories, regular files, and original link targets
 * from a quiescent self-owned source copy, emitting bounded chunks and complete original manifest
 * references. Every quota and identity change fails closed; observation executes no package body,
 * follows no aliases, and neither resolves dependency edges nor promotes source trust.
 */
export async function collectLayoutMetadata({ root, evidenceDir, workspaceRoots, limits = {}, deadlineMs = Infinity }) {
    const caps = { ...layoutObservationLimits };
    for (const [key, value] of Object.entries(limits)) {
        if (!(key in caps) || !Number.isSafeInteger(value) || value < 0 || value > caps[key])
            fail("LAYOUT_LIMIT_INVALID");
        caps[key] = value;
    }
    root = resolve(root);
    evidenceDir = resolve(evidenceDir);
    if (insideLayoutRoot(root, evidenceDir) || insideLayoutRoot(evidenceDir, root)) fail("LAYOUT_ROOT_INVALID");
    const rootStat = await lstat(root, { bigint: true });
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) fail("LAYOUT_ROOT_INVALID");
    const workspacePaths = new Map();
    for (const entry of workspaceRoots) {
        if (
            typeof entry.path !== "string" ||
            !entry.path ||
            isAbsolute(entry.path) ||
            !insideLayoutRoot(root, resolve(root, entry.path)) ||
            relative(root, resolve(root, entry.path)).split(sep).join("/") !== entry.path ||
            typeof entry.sourcePath !== "string"
        )
            fail("LAYOUT_WORKSPACE_INVALID");
        workspacePaths.set(entry.path, entry.sourcePath);
    }
    await mkdir(evidenceDir, { mode: 0o700 });
    // After the primary manifest is first read, its complete digest is saved, and the later
    // regular-file walk must match the same raw bytes again. This closes the time window between
    // declared facts and body facts, and two individually stable but mutually different manifests are
    // never treated as one observation.
    const primaryManifests = new Map();
    const artifacts = [],
        totals = {
            instances: 0,
            members: 0,
            links: 0,
            contentBytes: 0,
            metadataBytes: 0,
            files: 0,
            directories: 0,
        };
    let chunk = [],
        chunkBytes = 2,
        serial = 0;
    const check = () => {
        if (Date.now() > deadlineMs) fail("PRODUCER_DEADLINE");
    };
    const pathCheck = (path) => {
        if (Buffer.byteLength(path, "utf8") > caps.pathBytes || path.includes("\0") || path.includes("\\"))
            fail("LAYOUT_PATH_LIMIT");
    };
    const artifact = async (kind, path, bytes) => {
        check();
        if (
            bytes.length > (kind === "manifest" ? caps.manifestBytes : caps.jsonBytes) ||
            totals.metadataBytes + bytes.length > caps.metadataBytes
        )
            fail("LAYOUT_METADATA_LIMIT");
        await writeFile(join(evidenceDir, path), bytes, { flag: "wx", mode: 0o600 });
        totals.metadataBytes += bytes.length;
        const ref = { kind, path, bytes: bytes.length, sha256: hash(bytes) };
        artifacts.push(ref);
        return ref;
    };
    const flush = async () => {
        if (!chunk.length) return;
        await artifact(
            "inventory",
            `inventory-${String(serial++).padStart(5, "0")}.json`,
            Buffer.from(JSON.stringify(chunk)),
        );
        chunk = [];
        chunkBytes = 2;
    };
    const emit = async (record) => {
        const size = Buffer.byteLength(JSON.stringify(record)) + 1;
        if (size + 2 > caps.jsonBytes) fail("LAYOUT_JSON_LIMIT");
        if (chunkBytes + size > caps.jsonBytes) await flush();
        chunk.push(record);
        chunkBytes += size;
    };
    const walk = async (absolute, path, owner) => {
        check();
        pathCheck(path);
        const before = await lstat(absolute, { bigint: true });
        if (path && ++totals.members > caps.members) fail("LAYOUT_MEMBER_LIMIT");
        // Links are first separated by their own type; only the link text itself is read, and endpoint
        // comparison uses purely lexical paths without calling realpath. Externally poisoned files and
        // directories get no read opportunity, and the workspace mapping is only an annotation of
        // unresolved link facts.
        if (before.isSymbolicLink()) {
            if (++totals.links > caps.links) fail("LAYOUT_LINK_LIMIT");
            const target = new TextDecoder("utf-8", { fatal: true }).decode(
                await readlink(absolute, { encoding: "buffer" }),
            );
            pathCheck(target);
            const endpoint = resolve(dirname(absolute), target);
            const workspaceSource =
                [...workspacePaths].find(([candidate]) => insideLayoutRoot(resolve(root, candidate), endpoint))?.[1] ??
                null;
            await emit({
                kind: "link",
                path,
                owner,
                target,
                mode: Number(before.mode & 0o7777n),
                bytes: Number(before.size),
                lexicalEndpoint: endpoint,
                insideRoot: insideLayoutRoot(root, endpoint),
                workspaceSource,
                bin: path.split("/").includes(".bin"),
            });
        } else if (before.isDirectory()) {
            totals.directories++;
            // Directory entries are obtained one at a time through a bounded-buffer iteration
            // interface, and reaching the member cap stops iteration and closes the directory
            // descriptor. Sorting handles only the already-admitted small set, avoiding reading an
            // unknown huge directory fully into memory before checking the budget.
            const children = [];
            const directory = await opendir(absolute, { encoding: "buffer" });
            for await (const child of directory) {
                check();
                if (totals.members + children.length + 1 > caps.members) fail("LAYOUT_MEMBER_LIMIT");
                children.push(new TextDecoder("utf-8", { fatal: true }).decode(child.name));
            }
            children.sort();
            if (totals.members + children.length > caps.members) fail("LAYOUT_MEMBER_LIMIT");
            if (children.includes("package.json") && isPackageRoot(path, workspacePaths)) {
                const manifest = await inspectLayoutFile(
                    join(absolute, "package.json"),
                    caps.manifestBytes,
                    true,
                    check,
                );
                const value = parseManifest(manifest.data);
                primaryManifests.set(path ? `${path}/package.json` : "package.json", manifest.sha256);
                if (++totals.instances > caps.instances) fail("LAYOUT_INSTANCE_LIMIT");
                // Package ownership switches at the real package root and travels with the recursion
                // parameters, so a child package's regular files never accumulate into the parent's
                // self-owned body set. Instances with equal identity but different paths are counted
                // separately, and original manifests each hold their own complete reference.
                owner = path;
                const ref = await artifact(
                    "manifest",
                    `manifest-${String(totals.instances).padStart(5, "0")}.json`,
                    manifest.data,
                );
                await emit({
                    kind: "package",
                    path,
                    name: value.name ?? null,
                    version: value.version ?? null,
                    manifest: ref,
                    dependencies: value.dependencies ?? {},
                    peers: value.peerDependencies ?? {},
                    optional: value.optionalDependencies ?? {},
                    bin: value.bin ?? null,
                    exports: value.exports ?? null,
                    workspaceSource: workspacePaths.get(path) ?? null,
                });
                if (value.bin !== undefined) await emit({ kind: "bin", path, declaration: value.bin, owner });
            } else if (
                isPackageRoot(path, workspacePaths) &&
                path.split("/").includes("node_modules") &&
                !path.split("/").at(-1).startsWith(".")
            ) {
                fail("LAYOUT_MANIFEST_MISSING");
            }
            await emit({
                kind: "directory",
                path,
                owner,
                mode: Number(before.mode & 0o7777n),
                entries: children.length,
            });
            for (const child of children) await walk(join(absolute, child), path ? `${path}/${child}` : child, owner);
        } else if (before.isFile()) {
            const manifest = path.split("/").at(-1) === "package.json";
            const fact = await inspectLayoutFile(
                absolute,
                manifest ? caps.manifestBytes : caps.contentBytes - totals.contentBytes,
                manifest,
                check,
            );
            totals.files++;
            totals.contentBytes += fact.bytes;
            if (totals.contentBytes > caps.contentBytes) fail("LAYOUT_CONTENT_LIMIT");
            let auxiliaryManifest = null;
            if (manifest) {
                parseManifest(fact.data);
                if (primaryManifests.has(path) && primaryManifests.get(path) !== fact.sha256)
                    fail("LAYOUT_MANIFEST_CHANGED");
                const primary = (owner ? `${owner}/package.json` : "package.json") === path;
                if (!primary)
                    auxiliaryManifest = await artifact(
                        "manifest",
                        `auxiliary-${String(totals.files).padStart(5, "0")}.json`,
                        fact.data,
                    );
            }
            const { data, ...metadata } = fact;
            await emit({
                kind: "file",
                path,
                owner,
                ...metadata,
                auxiliaryManifest,
                bin: path.split("/").includes(".bin"),
            });
        } else fail("LAYOUT_TYPE_INVALID");
        if (!sameLayoutIdentity(before, await lstat(absolute, { bigint: true }))) fail("LAYOUT_CHANGED");
    };
    await walk(root, "", null);
    await flush();
    return { schemaVersion: 1, totals, artifacts };
}

/**
 * Bind the fixed-version tool entry, implementation body, and original package manifest identity
 * within this run's self-owned prefix, keeping production steps and real-filesystem tests on the
 * same read path. The binding records only file facts, executes no package body, and infers no
 * extra trust capability from a compatible entry name.
 */
export async function bindPinnedPnpm({ packageRoot, ownedRoot, deadlineMs = Infinity }) {
    if (
        typeof packageRoot !== "string" ||
        typeof ownedRoot !== "string" ||
        !isAbsolute(packageRoot) ||
        !isAbsolute(ownedRoot)
    )
        fail("PNPM_PACKAGE_BOUNDARY");
    packageRoot = resolve(packageRoot);
    ownedRoot = resolve(ownedRoot);
    if (!insideLayoutRoot(ownedRoot, packageRoot)) fail("PNPM_PACKAGE_BOUNDARY");
    const check = () => {
        if (Date.now() > deadlineMs) fail("PRODUCER_DEADLINE");
    };
    const directories = new Map();
    let ancestor = ownedRoot;
    const paths = [ownedRoot];
    for (const part of relative(ownedRoot, packageRoot).split(sep).filter(Boolean)) {
        ancestor = join(ancestor, part);
        paths.push(ancestor);
    }
    paths.push(join(packageRoot, "bin"), join(packageRoot, "dist"));
    // The path from the self-owned prefix to the tool package and the two actual code parent
    // directories is verified segment by segment, preventing a parent-directory alias from bypassing
    // the file's own no-follow read. The final pass rechecks the same identity set and claims no
    // atomic directory capability against adversarial same-UID concurrent replacement.
    for (const path of paths) {
        check();
        const identity = await lstat(path, { bigint: true });
        if (!identity.isDirectory() || identity.isSymbolicLink()) fail("PNPM_PACKAGE_BOUNDARY");
        directories.set(path, identity);
    }
    const packagePath = join(packageRoot, "package.json");
    const { data: packageJson, ...packageMetadata } = await inspectLayoutFile(
        packagePath,
        layoutObservationLimits.manifestBytes,
        true,
        check,
    );
    const manifest = parseManifest(packageJson);
    if (
        manifest.name !== "pnpm" ||
        manifest.version !== "11.25.0" ||
        manifest.type !== "module" ||
        !manifest.bin ||
        typeof manifest.bin !== "object" ||
        manifest.bin.pnpm !== "bin/pnpm.mjs"
    )
        fail("PNPM_PACKAGE_IDENTITY");
    // The fixed-version public entry and the implementation actually loaded are both bound according
    // to the verified ESM layout, and the presence of a compatible CJS shim never enters the
    // inference. The complete original package manifest is handed to the caller separately, and the
    // digest binds only the bytes actually read this time, not a remote publisher identity.
    const cliPath = join(packageRoot, "bin/pnpm.mjs"),
        implementationPath = join(packageRoot, "dist/pnpm.mjs");
    const cli = {
        path: cliPath,
        ...(await inspectLayoutFile(cliPath, layoutObservationLimits.jsonBytes, false, check)),
    };
    const implementation = {
        path: implementationPath,
        ...(await inspectLayoutFile(implementationPath, layoutObservationLimits.contentBytes, false, check)),
    };
    for (const [path, identity] of directories) {
        check();
        if (!sameLayoutIdentity(identity, await lstat(path, { bigint: true }))) fail("PNPM_PACKAGE_BOUNDARY");
    }
    return {
        version: manifest.version,
        cli,
        implementation,
        package: { path: packagePath, ...packageMetadata },
        packageJson,
    };
}
