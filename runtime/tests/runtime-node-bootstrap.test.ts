import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, lstat, readdir, writeFile, mkdir, rename, open, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { extractNodeSourceSnapshot, prepareMacNodeBootstrap } from "../scripts/runtime-node-bootstrap.ts";
import { ArchiveTransaction } from "../scripts/runtime-payload-transaction.ts";
import { RuntimePayloadError } from "../scripts/runtime-payload-inputs.ts";
import { assetFailure, OFFICIAL_ASSETS } from "../scripts/runtime-assets-observation.ts";
import { sha } from "../scripts/runtime-payload-tree.ts";
import { tarBytes } from "./fixtures/runtime-payload-archives.ts";
import { assetsFixture, fact } from "./fixtures/runtime-assets.ts";
import { nodeSourceEntries, nodeSourceFixture } from "./fixtures/runtime-node-bootstrap.ts";

/**
 * Both architectures must publish through the same real transaction and then read bodies, references, and permissions
 * byte by byte, and same-name package instances must not be globally deduplicated; the original execution mode retains
 * only member facts, and ordinary links and unrelated document manifests must not be mistaken for actual package
 * instances.
 */
for (const arch of ["x64", "arm64"] as const)
    test(`published ${arch} original bodies and physical npm instances`, async () => {
        const entries = nodeSourceEntries(arch);
        await nodeSourceFixture(async ({ tx, snapshot }) => {
            const result = await extractNodeSourceSnapshot(tx, arch, snapshot);
            assert.equal(result.npmPackages.length, 4);
            assert.deepEqual(
                result.npmPackages.map((p) => p.root),
                [...result.npmPackages.map((p) => p.root)].sort(),
            );
            assert.equal(result.members.kind, "ASSET_ARCHIVE_MEMBER_FACTS");
            assert.ok(Object.isFrozen(result.npmPackages));
            await tx.finishSources();
            assert.equal(await tx.publish(), "CONFIRMED");
            for (const p of result.npmPackages) {
                assert.equal(p.packageJson.path, `${p.root}/package.json`);
                const bytes = await readFile(join(tx.directory, p.packageJson.path));
                assert.equal(sha(bytes), p.packageJson.sha256);
                assert.equal(bytes.length, p.packageJson.sizeBytes);
                assert.deepEqual(JSON.parse(bytes.toString()).extra, { untouched: true });
            }
            for (const entry of entries.filter((e) => !e.kind)) {
                const path = join(tx.directory, "trees/node", entry.path);
                assert.equal(await readFile(path, "utf8"), entry.body);
                assert.equal((await lstat(path)).mode & 0o777, 0o600);
            }
            assert.equal(
                (await lstat(join(tx.directory, "trees/node", `node-v24.22.1-darwin-${arch}/include/empty`))).mode &
                    0o777,
                0o700,
            );
            await assert.rejects(lstat(join(tx.directory, "trees/node", `node-v24.22.1-darwin-${arch}/bin/npm`)), {
                code: "ENOENT",
            });
            assert.equal(result.members.members.find((m) => m.path.endsWith("/bin/node"))?.mode, 0o755);
            assert.equal(result.nodeMember, `trees/node/node-v24.22.1-darwin-${arch}/bin/node`);
            await assert.rejects(lstat(join(tx.directory, result.npmRoot, "bin/npm-alt.js")), {
                code: "ENOENT",
            });
            assert.equal(result.members.members.filter((m) => m.kind === "link").length, 2);
        }, entries);
    });

/**
 * The helper's public reference is not an output capability, and the fixed path, complete Ref fields, and actual
 * snapshot body must be verified independently; an erroneous declaration must not pass because the transaction already
 * audited another real Ref, and all failures occur before the second-pass body write.
 */
for (const field of ["path", "sha256", "sizeBytes", "extra"] as const)
    test(`helper rejects snapshot ${field} mismatch`, async () =>
        nodeSourceFixture(async ({ tx, snapshot }) => {
            const bad = {
                ...snapshot,
                ...(field === "path"
                    ? { path: "snapshots/other.tar.gz" }
                    : field === "sha256"
                      ? { sha256: "0".repeat(64) }
                      : field === "sizeBytes"
                        ? { sizeBytes: snapshot.sizeBytes + 1 }
                        : { extra: true }),
            };
            await assert.rejects(
                extractNodeSourceSnapshot(tx, "x64", bad),
                (e: unknown) => e instanceof RuntimePayloadError,
            );
            assert.deepEqual(await readdir(join(tx.scratch, "trees/node")), []);
        }));

/**
 * Instance boundaries use a bounded physical directory policy, and a missing or invalid manifest, empty dependency
 * directory, and directory alias must all be explicitly rejected; each case changes only the real tar's layout facts,
 * and forged member reports or source-string matching must not substitute for product behavior.
 */
for (const scenario of [
    "missing-required",
    "missing-manifest",
    "invalid-manifest",
    "oversize-manifest",
    "empty-modules",
    "bad-scope",
    "package-file",
    "alias-package",
    "alias-modules",
    "alias-scope",
    "alias-root",
] as const)
    test(`physical instance rejects ${scenario}`, async () => {
        let entries = nodeSourceEntries();
        const npm = "node-v24.22.1-darwin-x64/lib/node_modules/npm";
        const aliasManifest = entries.find((e) => e.path.endsWith("alias/package.json"));
        assert.ok(aliasManifest);
        if (scenario === "missing-required") entries = entries.filter((e) => !e.path.endsWith("/LICENSE"));
        if (scenario === "missing-manifest") entries = entries.filter((e) => !e.path.endsWith("alias/package.json"));
        if (scenario === "invalid-manifest") aliasManifest.body = '{"name":"duplicate","version":0}';
        if (scenario === "oversize-manifest") aliasManifest.body = " ".repeat(1024 ** 2 + 1);
        if (scenario === "empty-modules")
            entries.push({ path: `${npm}/node_modules/alias/node_modules`, kind: "directory" });
        if (scenario === "bad-scope") entries.push({ path: `${npm}/node_modules/@empty`, kind: "directory" });
        if (scenario === "package-file") entries.push({ path: `${npm}/node_modules/bad`, body: "not a directory" });
        if (scenario === "alias-package")
            entries.push({ path: `${npm}/node_modules/linked`, kind: "link", target: "alias" });
        if (scenario === "alias-modules")
            entries.push({
                path: `${npm}/node_modules/alias/node_modules`,
                kind: "link",
                target: "..",
            });
        if (scenario === "alias-scope")
            entries.push({ path: `${npm}/node_modules/@linked`, kind: "link", target: "@scope" });
        if (scenario === "alias-root") {
            entries = entries.filter((e) => !e.path.startsWith(`${npm}/`) && !e.path.endsWith("/bin/npm"));
            entries.push({ path: npm, kind: "link", target: "../../include" });
        }
        await nodeSourceFixture(async ({ tx, snapshot }) => {
            await assert.rejects(
                extractNodeSourceSnapshot(tx, "x64", snapshot),
                (e: unknown) =>
                    e instanceof RuntimePayloadError &&
                    (!scenario.startsWith("alias-") || e.code === "PAYLOAD_ARCHIVE_LINK"),
            );
        }, entries);
    });

/**
 * The second pass must compare member by member against the first pass's live object, and publishing must not occur
 * when the source snapshot undergoes an actual byte replacement between passes; here the transaction re-plan boundary
 * injects a complete but different parseable body, rather than replacing cryptographic functions to forge a passing
 * digest.
 */
test("second-pass changed body is rejected", async (t) =>
    nodeSourceFixture(async ({ tx, snapshot }) => {
        const plan = tx.plan.bind(tx);
        t.mock.method(tx, "plan", async (bytes: number, entries: number) => {
            await plan(bytes, entries);
            const altered = nodeSourceEntries();
            assert.ok(altered[0]);
            altered[0].body = "changed Node body";
            await writeFile(join(tx.scratch, snapshot.path), tarBytes(altered));
        });
        await assert.rejects(extractNodeSourceSnapshot(tx, "x64", snapshot), {
            code: "PAYLOAD_SOURCE_CHANGED",
        });
    }));

/**
 * The original source must be continuously re-verified through snapshot copying and before publication, and an atomic
 * replacement must not be forgotten because the new file has identical bytes; this case observes real private
 * metadata, the original inode, and the parent directory, without replacing the production source-binding algorithm.
 */
test("original archive replacement remains detected after extraction", async () =>
    nodeSourceFixture(async ({ tx, root, snapshot }) => {
        const bytes = await readFile(join(tx.scratch, snapshot.path));
        await mkdir(join(root, "archives"), { mode: 0o700 });
        await writeFile(join(root, "archives/node.tar.gz"), bytes, { mode: 0o600 });
        await tx.observeRefs([fact("archives/node.tar.gz", bytes)]);
        await extractNodeSourceSnapshot(tx, "x64", snapshot);
        await writeFile(join(root, "archives/replacement"), bytes, { mode: 0o600 });
        await rename(join(root, "archives/replacement"), join(root, "archives/node.tar.gz"));
        await assert.rejects(tx.finishSources(), { code: "PAYLOAD_SOURCE_CHANGED" });
    }));

/**
 * Fixed official input does not allow a small archive to pose as real top-level success, and pre-cancellation and
 * options rewriting after the first wait are both observed through the real entry; this rejection set also verifies
 * that the original candidate sentinel is not overwritten or cleaned up as an old temporary directory.
 */
test("pre-abort and owned input/options retain candidate sentinel", async () =>
    assetsFixture(async (f) => {
        const input = Buffer.from(
            JSON.stringify({
                schemaVersion: 1,
                kind: "MAC_RUNTIME_ASSETS_OBSERVATION_INPUT",
                arch: "x64",
                nodeVersion: "24.22.1",
                chromeVersion: "158.0.8127.18",
                playwrightVersion: "1.65.0",
                revision: "1254",
                source: f.source,
                node: {
                    path: "archives/node.tar.gz",
                    sizeBytes: OFFICIAL_ASSETS.x64.nodeBytes,
                    sha256: OFFICIAL_ASSETS.x64.nodeSha,
                },
                chrome: {
                    path: "archives/chrome.zip",
                    sizeBytes: OFFICIAL_ASSETS.x64.chromeBytes,
                    sha256: "b".repeat(64),
                },
                fetchEvidence: {
                    path: "evidence/fetch.json",
                    sizeBytes: 1,
                    sha256: "c".repeat(64),
                },
            }),
        );
        const controller = new AbortController();
        controller.abort();
        await assert.rejects(
            prepareMacNodeBootstrap(input, {
                inputRoot: f.root,
                outputParent: f.output,
                candidateName: "candidate",
                signal: controller.signal,
            }),
            { code: "PAYLOAD_CANCELLED" },
        );
        await mkdir(join(f.output, "candidate"), { mode: 0o700 });
        await writeFile(join(f.output, "candidate/sentinel"), "old", { mode: 0o600 });
        const options = { inputRoot: f.root, outputParent: f.output, candidateName: "candidate" };
        const pending = prepareMacNodeBootstrap(input, options);
        input.fill(0);
        options.candidateName = "changed";
        options.inputRoot = "/absent";
        await assert.rejects(pending, { code: "PAYLOAD_DESTINATION_EXISTS" });
        assert.equal(await readFile(join(f.output, "candidate/sentinel"), "utf8"), "old");
        assert.deepEqual(await readdir(f.output), ["candidate"]);
    }));

/**
 * CLI arguments must be complete and each appear once, all host paths must be explicitly absolute, and a failure
 * stdout must not mix in success material; the child process only runs this tool to validate invalid input, without
 * executing archive content or invoking real network retrieval.
 */
for (const args of [
    [],
    ["--assets", "/a", "--assets", "/b"],
    ["--assets", "relative", "--input-root", "/a", "--output-parent", "/b", "--candidate", "c"],
    ["--unknown", "/a"],
])
    test(`CLI rejects flags ${JSON.stringify(args)}`, () => {
        const child = spawnSync(
            process.execPath,
            ["--import", "tsx", "scripts/prepare-macos-node-bootstrap.mjs", ...args],
            { encoding: "utf8" },
        );
        assert.equal(child.status, 1);
        assert.equal(child.stdout, "");
        assert.match(child.stderr, /PAYLOAD_INPUT_INVALID phase=INPUTS cleanup=NOT_NEEDED/);
    });

/**
 * The real transaction writer's system call injects a disk or quota error while writing the tree body, and the
 * original failure classification must pass through the new seam and the shared failure exit; these are explicitly
 * marked syscall injections and do not mean the test machine actually ran out of space or ran the official large
 * archive.
 */
for (const errno of ["ENOSPC", "EDQUOT"] as const)
    test(`injected real writer ${errno} preserves primary rejection`, async (t) =>
        nodeSourceFixture(async ({ tx, snapshot, base }) => {
            const probe = await open(join(base, "probe"), "wx", 0o600),
                prototype = Object.getPrototypeOf(probe) as FileHandle;
            await probe.close();
            await unlink(join(base, "probe"));
            const write = prototype.write,
                txWrite = tx.write.bind(tx);
            let injecting = false;
            t.mock.method(
                prototype,
                "write",
                async function (this: FileHandle, ...args: Parameters<FileHandle["write"]>) {
                    if (injecting) throw Object.assign(new Error("INJECTED_WRITE_FAILURE"), { code: errno });
                    return write.apply(this, args);
                },
            );
            t.mock.method(tx, "write", async (...args: Parameters<ArchiveTransaction["write"]>) => {
                injecting = args[0].startsWith("trees/node/");
                try {
                    return await txWrite(...args);
                } finally {
                    injecting = false;
                }
            });
            try {
                await assert.rejects(
                    (async () => {
                        try {
                            await extractNodeSourceSnapshot(tx, "x64", snapshot);
                        } catch (error) {
                            return assetFailure(tx, error);
                        }
                    })(),
                    (e: unknown) =>
                        e instanceof RuntimePayloadError &&
                        e.code === "PAYLOAD_DISK_INSUFFICIENT" &&
                        e.causeCode === errno &&
                        e.cleanup === "CONFIRMED",
                );
                await assert.rejects(lstat(tx.scratch), { code: "ENOENT" });
                await assert.rejects(lstat(tx.directory), { code: "ENOENT" });
            } finally {
                t.mock.restoreAll();
            }
        }));

/**
 * The independent snapshot reader injects an uncertain result after a real close, and the seam must notify the
 * transaction before entering cleanup; an unconfirmed state retains this run's scratch and locks and continues to
 * report INCOMPLETE, and a real syscall having returned must not lead to a secret retry or a false safe-deletion
 * report.
 */
test("injected helper close uncertainty retains scratch and lock", async (t) =>
    nodeSourceFixture(async ({ tx, snapshot, base }) => {
        const probe = await open(join(base, "probe"), "wx", 0o600),
            prototype = Object.getPrototypeOf(probe) as FileHandle;
        await probe.close();
        await unlink(join(base, "probe"));
        const read = prototype.read;
        let patched = false,
            closeCount = 0;
        t.mock.method(prototype, "read", function (this: FileHandle, ...args: Parameters<FileHandle["read"]>) {
            // The existing audit uses a mature stream, while the seam's positional read enters through the public
            // FileHandle.read; the fault binds only the first independent read object once, avoiding impact on handles
            // newly opened by transaction cleanup or on the fixture's finally reclamation.
            if (!patched && (args as unknown[])[3] === 0) {
                patched = true;
                const close = this.close;
                t.mock.method(this, "close", async () => {
                    closeCount++;
                    await close.call(this);
                    throw Object.assign(new Error("INJECTED_CLOSE_UNCONFIRMED"), {
                        code: "EIO",
                    });
                });
            }
            return read.apply(this, args);
        });
        try {
            await assert.rejects(
                (async () => {
                    try {
                        await extractNodeSourceSnapshot(tx, "x64", snapshot);
                    } catch (error) {
                        return assetFailure(tx, error);
                    }
                })(),
                (e: unknown) =>
                    e instanceof RuntimePayloadError && e.code === "PAYLOAD_IO" && e.cleanup === "INCOMPLETE",
            );
            assert.equal(closeCount, 1);
            assert.ok((await lstat(tx.scratch)).isDirectory());
            assert.ok((await lstat(tx.lockPath)).isFile());
        } finally {
            t.mock.restoreAll();
        }
    }));

/**
 * When the final-path audit loses confirmation, the already renamed real directory and locks must be retained, and a
 * publication exception must not be rewritten as success by later ordinary cleanup; here EIO is injected into the
 * final audit after real publication, without forging a committed result or deleting the old candidate to obtain a
 * pass.
 */
test("injected final audit uncertainty preserves committed material", async (t) =>
    nodeSourceFixture(async ({ tx, snapshot }) => {
        await extractNodeSourceSnapshot(tx, "x64", snapshot);
        const audit = tx.audit.bind(tx);
        t.mock.method(tx, "audit", async (root?: string) => {
            if (root === tx.directory) throw Object.assign(new Error("INJECTED_FINAL_AUDIT_FAILURE"), { code: "EIO" });
            return audit(root);
        });
        try {
            await assert.rejects(
                (async () => {
                    try {
                        await tx.publish();
                    } catch (error) {
                        return assetFailure(tx, error);
                    }
                })(),
                (e: unknown) =>
                    e instanceof RuntimePayloadError &&
                    e.code === "PAYLOAD_COMMIT_UNCONFIRMED" &&
                    e.cleanup === "INCOMPLETE" &&
                    e.phase === "PUBLISH",
            );
            assert.ok((await lstat(tx.directory)).isDirectory());
            assert.ok((await lstat(tx.lockPath)).isFile());
        } finally {
            t.mock.restoreAll();
        }
    }));

/**
 * If the original snapshot is replaced with unsafe permissions or a hard link before opening, it must not enter
 * scanning, and two independent identity checks must not compare only digests; these cases touch only small files
 * newly created by the test, while the mode and inode of real production source, shared dependencies, and history
 * evidence remain unchanged.
 */
for (const scenario of ["mode", "hardlink", "missing"] as const)
    test(`helper rejects snapshot physical ${scenario}`, async () =>
        nodeSourceFixture(async ({ tx, snapshot, base }) => {
            const { chmod, link } = await import("node:fs/promises");
            const path = join(tx.scratch, snapshot.path);
            if (scenario === "mode") await chmod(path, 0o666);
            if (scenario === "hardlink") await link(path, join(base, "extra-link"));
            if (scenario === "missing") await unlink(path);
            await assert.rejects(extractNodeSourceSnapshot(tx, "x64", snapshot));
            assert.deepEqual(await readdir(join(tx.scratch, "trees/node")), []);
        }));

/**
 * The valid package instance count must enforce the fixed four-thousand limit before bodies land on disk, and the
 * tiny high-pressure fixture writes only compressed snapshots without creating thousands of materialized directories;
 * this proves the new consumer does not bypass the instance limit by name deduplication or defer the metadata budget
 * check until publication.
 */
test("physical npm instance limit rejects before extraction", async () => {
    const entries = nodeSourceEntries(),
        npm = "node-v24.22.1-darwin-x64/lib/node_modules/npm";
    for (let i = 0; i < 4000; i++)
        entries.push({
            path: `${npm}/node_modules/p${i}/package.json`,
            body: '{"name":"same","version":"1.0.0"}',
        });
    await nodeSourceFixture(async ({ tx, snapshot }) => {
        await assert.rejects(extractNodeSourceSnapshot(tx, "x64", snapshot), {
            code: "PAYLOAD_LIMIT",
        });
        assert.deepEqual(await readdir(join(tx.scratch, "trees/node")), []);
    }, entries);
});

/**
 * The signal test establishes an observable block before the outer JSON's real held FD read, delaying only the test
 * read without changing the product interface; the first signal may release and cancel normally, while the second
 * signal and five-second deadline must report an unknown stage and unconfirmed cleanup, never guessing the transaction
 * from an old INTAKE constant.
 */
for (const mode of ["normal", "second", "deadline"] as const)
    test(`CLI ${mode} signal termination is finite and truthful`, { timeout: 12000 }, async () =>
        nodeSourceFixture(async ({ root }) => {
            const assets = join(root, "assets.json"),
                hook = join(root, "signal-hook.mjs");
            await writeFile(assets, "{}", { mode: 0o600 });
            await writeFile(
                hook,
                `
import { open } from "node:fs/promises";
const probe = await open(new URL("assets.json", import.meta.url), "r");
const prototype = Object.getPrototypeOf(probe), target = (await probe.stat()).ino;
await probe.close();
const read = prototype.read;
let blocked = false, release;
const keepAlive = setTimeout(() => {}, 11000);
prototype.read = async function (...args) {
    if (!blocked && (await this.stat()).ino === target) {
        blocked = true;
        process.stderr.write("TEST_READER_BLOCKED\\n");
        await new Promise(resolve => { release = resolve; });
    }
    return read.apply(this, args);
};
process.on("SIGINT", () => {
    clearTimeout(keepAlive);
    process.stderr.write("TEST_SIGNAL_SEEN\\n");
    ${mode === "normal" ? "release?.();" : ""}
});
`,
                { mode: 0o600 },
            );
            const child = spawn(
                process.execPath,
                [
                    "--import",
                    "tsx",
                    "--import",
                    hook,
                    "scripts/prepare-macos-node-bootstrap.mjs",
                    "--assets",
                    assets,
                    "--input-root",
                    root,
                    "--output-parent",
                    "/unused",
                    "--candidate",
                    "candidate",
                ],
                { stdio: ["ignore", "pipe", "pipe"] },
            );
            let stdout = "",
                stderr = "",
                signalSent = false,
                secondSent = false;
            child.stdout.on("data", (chunk) => {
                stdout += chunk;
            });
            child.stderr.on("data", (chunk) => {
                stderr += chunk;
                if (!signalSent && stderr.includes("TEST_READER_BLOCKED")) {
                    signalSent = true;
                    child.kill("SIGINT");
                }
                if (mode === "second" && !secondSent && stderr.includes("TEST_SIGNAL_SEEN")) {
                    secondSent = true;
                    child.kill("SIGTERM");
                }
            });
            const emergency = setTimeout(() => child.kill("SIGKILL"), 10000);
            try {
                const status = await new Promise<number | null>((resolve, reject) => {
                    child.once("error", reject);
                    child.once("close", resolve);
                });
                assert.equal(status, 130, stderr);
                assert.equal(stdout, "");
                assert.match(
                    stderr,
                    mode === "normal"
                        ? /PAYLOAD_CANCELLED phase=INPUTS cleanup=NOT_NEEDED/
                        : /PAYLOAD_CANCELLED phase=UNKNOWN cleanup=INCOMPLETE/,
                );
            } finally {
                clearTimeout(emergency);
                if (child.exitCode === null) child.kill("SIGKILL");
            }
        }),
    );

/**
 * The seam copies the referenced object before the first asynchronous audit, and a caller rewriting a path or digest
 * during the wait does not change the already selected snapshot; this is a different invariant from the official
 * entry's fixed digest, and the test still observes byte results through real helper extraction and original
 * transaction publication.
 */
test("helper owns snapshot Ref before first await", async () =>
    nodeSourceFixture(async ({ tx, snapshot }) => {
        const argument = { ...snapshot },
            promise = extractNodeSourceSnapshot(tx, "x64", argument);
        argument.path = "snapshots/changed";
        argument.sha256 = "0".repeat(64);
        argument.sizeBytes = 0;
        const result = await promise;
        await tx.publish();
        assert.equal(await readFile(join(tx.directory, result.nodeMember), "utf8"), "synthetic Node body");
    }));

/**
 * A same-byte atomic replacement between the initial source metadata read and transaction registration must be
 * rejected by the original reader's identity finalization, and a later-registered new inode must not overwrite the
 * original fact; this combines the public reader and source binding actually used by the new consumer, without
 * downloading or forging the official large package.
 */
test("source metadata replacement before registration remains rejected", async () =>
    assetsFixture(async (f) => {
        const { InputReader } = await import("../scripts/runtime-payload-tree.ts");
        const { bindAssetSources } = await import("../scripts/runtime-assets-observation.ts");
        const reader = new InputReader(f.root, undefined, []);
        await reader.initialize();
        const bound = await bindAssetSources(reader, f.source, "x64");
        const original = await readFile(join(f.root, f.source.evidence.path));
        await writeFile(join(f.root, "evidence/replacement"), original, { mode: 0o600 });
        await rename(join(f.root, "evidence/replacement"), join(f.root, f.source.evidence.path));
        const tx = new ArchiveTransaction(f.root, f.output, "replaced-source");
        try {
            await tx.initialize();
            await tx.observeRefs([f.source.evidence]);
            await assert.rejects(reader.finish(), { code: "PAYLOAD_SOURCE_CHANGED" });
            await assert.rejects(bound.finish(), { code: "PAYLOAD_SOURCE_CHANGED" });
            assert.equal(await tx.cleanup(), "CONFIRMED");
        } finally {
            await tx.cleanup();
        }
    }));

/**
 * A complete four-argument call must hand the real private input file to core strict admission, and an error in the
 * official digest or source evidence must not become a successful result through the CLI wrapper; the test builds only
 * small JSON and real nineteen-item source facts, neither generating an official tar substitute nor verifying a
 * nonexistent Chrome body.
 */
for (const scenario of ["input", "official-hash", "source-ref"] as const)
    test(`CLI actual ${scenario} rejection preserves INPUTS phase`, async () =>
        assetsFixture(async (f) => {
            const value = {
                schemaVersion: 1,
                kind: "MAC_RUNTIME_ASSETS_OBSERVATION_INPUT",
                arch: "x64",
                nodeVersion: "24.22.1",
                chromeVersion: "158.0.8127.18",
                playwrightVersion: "1.65.0",
                revision: "1254",
                source: { ...f.source, evidence: { ...f.source.evidence, sha256: "0".repeat(64) } },
                node: {
                    path: "archives/node.tar.gz",
                    sizeBytes: OFFICIAL_ASSETS.x64.nodeBytes,
                    sha256: scenario === "official-hash" ? "0".repeat(64) : OFFICIAL_ASSETS.x64.nodeSha,
                },
                chrome: {
                    path: "archives/chrome.zip",
                    sizeBytes: OFFICIAL_ASSETS.x64.chromeBytes,
                    sha256: "b".repeat(64),
                },
                fetchEvidence: {
                    path: "evidence/fetch.json",
                    sizeBytes: 1,
                    sha256: "c".repeat(64),
                },
            };
            const path = join(f.root, "assets.json");
            await writeFile(path, JSON.stringify(scenario === "input" ? {} : value), {
                mode: 0o600,
            });
            const child = spawnSync(
                process.execPath,
                [
                    "--import",
                    "tsx",
                    "scripts/prepare-macos-node-bootstrap.mjs",
                    "--assets",
                    path,
                    "--input-root",
                    f.root,
                    "--output-parent",
                    f.output,
                    "--candidate",
                    "candidate",
                ],
                { encoding: "utf8" },
            );
            assert.equal(child.status, 1);
            assert.equal(child.stdout, "");
            const code =
                scenario === "input"
                    ? "PAYLOAD_INPUT_INVALID"
                    : scenario === "official-hash"
                      ? "PAYLOAD_ARCHIVE_HASH"
                      : "PAYLOAD_SOURCE_CHANGED";
            assert.equal(child.stderr, `${code} phase=INPUTS cleanup=NOT_NEEDED\n`);
            assert.deepEqual(await readdir(f.output), []);
        }));

/**
 * The real held inode of the extracted manifest is located separately from the snapshot and audit reads, and close
 * injects an unconfirmable result after the real system close; both a normal successful read and an earlier identity
 * rejection must close only once, retain scratch and locks, and the earlier error must not be overwritten by EIO.
 */
for (const primaryReadFailure of [false, true])
    test(
        `extracted manifest inode close uncertainty preserves ` +
            `${primaryReadFailure ? "primary read rejection" : "valid read"}`,
        async (t) =>
            nodeSourceFixture(async ({ tx, snapshot, base, output }) => {
                const old = join(output, "old-candidate");
                await mkdir(old, { mode: 0o700 });
                await writeFile(join(old, "sentinel"), "untouched old candidate", { mode: 0o600 });
                const probe = await open(join(base, "probe"), "wx", 0o600),
                    prototype = Object.getPrototypeOf(probe) as FileHandle;
                await probe.close();
                await unlink(join(base, "probe"));
                const stat = prototype.stat,
                    stream = prototype.createReadStream,
                    audit = tx.audit.bind(tx);
                const injected = new WeakSet<FileHandle>(),
                    streamErrors: string[] = [];
                // The old manifest ReadStream attempts another close after the real FileHandle close event and emits
                // a secondary error; the test records only the event of that injected object so the real assetFailure
                // can still be observed, with the full event content entering diagnostics, and neither the original
                // rejection nor cleanup assertions are relaxed.
                t.mock.method(
                    prototype,
                    "createReadStream",
                    function (this: FileHandle, options: Parameters<FileHandle["createReadStream"]>[0]) {
                        const result = stream.call(this, options);
                        if (injected.has(this))
                            result.on("error", (error) => {
                                streamErrors.push(error.message);
                            });
                        return result;
                    },
                );
                let auditCount = 0,
                    target: { ino: bigint; dev: bigint } | undefined,
                    armed = false,
                    bound = false,
                    closeCount = 0;
                t.mock.method(tx, "audit", async (root?: string) => {
                    await audit(root);
                    auditCount++;
                    if (auditCount === 2) {
                        target = await lstat(
                            join(tx.scratch, "trees/node/node-v24.22.1-darwin-x64/lib/node_modules/npm/package.json"),
                            { bigint: true },
                        );
                        armed = true;
                    }
                });
                t.mock.method(
                    prototype,
                    "stat",
                    async function (this: FileHandle, ...args: Parameters<FileHandle["stat"]>) {
                        const info = await stat.apply(this, args);
                        if (armed && !bound && info.ino === target?.ino && info.dev === target.dev) {
                            bound = true;
                            injected.add(this);
                            const close = this.close;
                            t.mock.method(this, "close", async () => {
                                closeCount++;
                                await close.call(this);
                                throw Object.assign(new Error("INJECTED_MANIFEST_CLOSE_UNCONFIRMED"), {
                                    code: "EIO",
                                });
                            });
                            if (primaryReadFailure) return { ...info, size: BigInt(info.size) + 1n };
                        }
                        return info;
                    },
                );
                let rejection: unknown;
                try {
                    try {
                        await extractNodeSourceSnapshot(tx, "x64", snapshot);
                        assert.fail("Manifest close uncertainty must reject");
                    } catch (error) {
                        try {
                            await assetFailure(tx, error);
                        } catch (failure) {
                            rejection = failure;
                        }
                    }
                    t.diagnostic(
                        JSON.stringify({
                            injectedStreamErrors: streamErrors,
                            closeCount,
                            rejection:
                                rejection instanceof RuntimePayloadError
                                    ? {
                                          code: rejection.code,
                                          causeCode: rejection.causeCode,
                                          cleanup: rejection.cleanup,
                                      }
                                    : "unknown",
                            retainedOutput: await readdir(output),
                            oldSentinel: await readFile(join(old, "sentinel"), "utf8"),
                        }),
                    );
                    assert.ok(bound, "The extracted manifest inode must reach its consumer");
                    assert.equal(closeCount, 1);
                    assert.ok(rejection instanceof RuntimePayloadError);
                    assert.equal(rejection.code, primaryReadFailure ? "PAYLOAD_SOURCE_CHANGED" : "PAYLOAD_IO");
                    assert.equal(rejection.causeCode, primaryReadFailure ? null : "EIO");
                    assert.equal(rejection.cleanup, "INCOMPLETE");
                    assert.ok((await lstat(tx.scratch)).isDirectory());
                    assert.ok((await lstat(tx.lockPath)).isFile());
                    assert.equal(await readFile(join(old, "sentinel"), "utf8"), "untouched old candidate");
                } finally {
                    t.mock.restoreAll();
                }
            }),
    );

/**
 * Close confirmation does not end source identity protection, and a same-byte file replacement or parent directory
 * change between the manifest read and helper finalization must still be rejected; these real small-file changes
 * specifically check the new reader's retained observation, avoiding a close-only fix that loses the original
 * InputReader.finish change detection.
 */
for (const mutation of ["file", "parent"] as const)
    test(`extracted manifest finish rejects later ${mutation} mutation`, async (t) =>
        nodeSourceFixture(async ({ tx, snapshot }) => {
            const manifest = join(tx.scratch, "trees/node/node-v24.22.1-darwin-x64/lib/node_modules/npm/package.json");
            const probe = await open(join(tx.scratch, snapshot.path), "r");
            const prototype = Object.getPrototypeOf(probe) as FileHandle;
            await probe.close();
            const stat = prototype.stat,
                audit = tx.audit.bind(tx);
            let target: { ino: bigint; dev: bigint } | undefined,
                count = 0,
                changed = false;
            t.mock.method(tx, "audit", async (root?: string) => {
                await audit(root);
                if (++count === 2) target = await lstat(manifest, { bigint: true });
            });
            t.mock.method(
                prototype,
                "stat",
                async function (this: FileHandle, ...args: Parameters<FileHandle["stat"]>) {
                    const info = await stat.apply(this, args);
                    if (!changed && info.ino === target?.ino && info.dev === target.dev) {
                        changed = true;
                        const close = this.close;
                        t.mock.method(this, "close", async () => {
                            await close.call(this);
                            const extra = join(manifest, "..", "replacement");
                            if (mutation === "file") {
                                await writeFile(extra, await readFile(manifest), { mode: 0o600 });
                                await rename(extra, manifest);
                            } else await writeFile(extra, "new sibling", { mode: 0o600 });
                        });
                    }
                    return info;
                },
            );
            try {
                await assert.rejects(extractNodeSourceSnapshot(tx, "x64", snapshot), {
                    code: "PAYLOAD_SOURCE_CHANGED",
                });
                assert.ok(changed);
            } finally {
                t.mock.restoreAll();
            }
        }));
