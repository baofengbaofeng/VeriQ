import { createHash } from "node:crypto";
import { lstat, mkdir, open, readdir, statfs, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runBoundedAssetCli } from "../../runtime/scripts/runtime-assets-ci-process.mjs";
import {
    bindPinnedPnpm,
    classifyCommandResult,
    collectLayoutMetadata,
    inspectLayoutFile as inspectFile,
    insideLayoutRoot as inside,
    layoutObservationLimits as CAPS,
    sameLayoutIdentity as same,
} from "../../runtime/scripts/runtime-dependency-layout.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fail = (code) => {
    throw new Error(code);
};
const now = () => new Date().toISOString();

/**
 * Executes fixed stages in order and persists start and settlement facts; after the first failure, later stages remain
 * not run. Real commands uniformly reuse the existing bounded subprocess interface, each stage and the overall
 * deadline take the shorter one, and after an unknown close all filesystem observation of later stages stops.
 */
export async function runStages({ stages, deadlineMs, onUpdate = async () => {} }) {
    // The stage list establishes its not-run state once before any command, and every later log write keeps
    // the trailing stages that have not started; even when the very first admission rejects, a failed stage can be
    // distinguished from an observation stage that never gained execution eligibility, avoiding after-the-fact
    // inference of execution history from exit codes.
    const journal = stages.map(({ name }) => ({ name, status: "NOT_RUN", commands: [] }));
    for (const [index, stage] of stages.entries()) {
        const entry = journal[index];
        entry.status = "STARTED";
        entry.started = now();
        const end = Math.min(deadlineMs, Date.now() + stage.timeoutMs);
        entry.phaseMaximumMs = stage.timeoutMs;
        entry.deadlineMs = end;
        entry.overallDeadlineMs = deadlineMs;
        await onUpdate(journal);
        // The overall deadline and the stage deadline are merged before the call, while close waiting remains the
        // original manager's responsibility for bounded settlement; when the remaining time is zero no new
        // subprocess is created, and a later command cannot reset the shorter deadline or bypass it by changing
        // the working directory.
        try {
            if (end <= Date.now()) fail("PRODUCER_DEADLINE");
            const command = async (executable, args, cwd) => {
                const remaining = Math.floor(Math.min(end - Date.now(), 16 * 60000));
                if (remaining <= 0) fail("PRODUCER_DEADLINE");
                const item = {
                    executable,
                    args: [...args],
                    cwd,
                    started: now(),
                    timeoutMs: remaining,
                    status: "STARTED",
                };
                entry.commands.push(item);
                await onUpdate(journal);
                const result = await runBoundedAssetCli({
                    executable,
                    args,
                    cwd,
                    timeoutMs: remaining,
                });
                item.result = result;
                item.ended = now();
                item.status = classifyCommandResult(result);
                await onUpdate(journal);
                if (item.status !== "PASS")
                    fail(result.closeConfirmed ? "COMMAND_FAILED" : "COMMAND_CLOSE_UNKNOWN");
                return result;
            };
            await stage.run(command, end, entry);
            if (Date.now() > end) fail("PRODUCER_DEADLINE");
            entry.status = "PASS";
        } catch (error) {
            entry.status = "FAIL";
            entry.error = error.message;
        }
        entry.ended = now();
        await onUpdate(journal);
        if (entry.status !== "PASS") break;
    }
    return journal;
}

// Host tools in the CI environment inherit only the necessary platform paths; all Node injection and npm credential
// overrides are deleted first and then pointed at an exclusive cache. No environment or full configuration is printed,
// the meaning of the real HOME is not changed, and the repository's peer, age, or overrides rules are not overridden.
function sanitizeEnvironment(owned) {
    for (const key of Object.keys(process.env)) {
        if (
            new RegExp(
                "^(NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_REPL_EXTERNAL_MODULE|NPM_CONFIG_|npm_confi" +
                    "g_|PNPM_|COREPACK_|BASH_ENV|ENV$)",
                "i",
            ).test(key) ||
            /(TOKEN|PASSWORD|AUTH|CREDENTIAL)/i.test(key)
        )
            delete process.env[key];
    }
    Object.assign(process.env, {
        npm_config_userconfig: join(owned, "user.npmrc"),
        npm_config_globalconfig: join(owned, "global.npmrc"),
        npm_config_cache: join(owned, "npm-cache"),
        npm_config_registry: "https://registry.npmjs.org/",
        XDG_CONFIG_HOME: join(owned, "config"),
        XDG_CACHE_HOME: join(owned, "cache"),
        XDG_DATA_HOME: join(owned, "data"),
        TMPDIR: join(owned, "tmp"),
        TMP: join(owned, "tmp"),
        TEMP: join(owned, "tmp"),
        ELECTRON_SKIP_BINARY_DOWNLOAD: "1",
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    });
}

// The occupancy scan runs only after all started direct subprocesses are confirmed closed; links count only as
// themselves and do not expand external storage. Independent copy admission conservatively charges by the regular-file
// lengths of the actual store and the prepared copy, then keeps at least four GiB free.
async function occupancy(path, deadlineMs) {
    let bytes = 0,
        members = 0;
    const walk = async (at) => {
        if (Date.now() > deadlineMs || ++members > 400000) fail("OCCUPANCY_LIMIT");
        const before = await lstat(at, { bigint: true });
        if (before.isDirectory())
            for (const child of await readdir(at)) await walk(join(at, child));
        else if (before.isFile()) bytes += Number(before.size);
        if (!same(before, await lstat(at, { bigint: true }))) fail("OCCUPANCY_CHANGED");
    };
    await walk(path);
    return { bytes, members };
}
const freeSpace = async (path) => {
    const info = await statfs(path, { bigint: true });
    return Number(info.bavail * info.bsize);
};

// The direct entry point forms the fixed owned work root and the held-evidence map, and the output set copies only this
// map, never recursively uploading source, the store, or an unknown writer directory; a failed stage may leave
// diagnostics, but no inference of cleanup success or target execution capability exists.
async function main() {
    const env = process.env,
        source = process.cwd(),
        owned = env.LAYOUT_ROOT;
    if (
        !owned ||
        !isAbsolute(owned) ||
        !env.RUNNER_TEMP ||
        !inside(resolve(env.RUNNER_TEMP), resolve(owned)) ||
        resolve(owned) === resolve(env.RUNNER_TEMP)
    )
        fail("LAYOUT_OWNED_ROOT_INVALID");
    await mkdir(owned, { mode: 0o700 });
    const started = Date.now(),
        deadlineMs = started + 22 * 60000;
    const metadata = join(owned, "metadata"),
        upload = join(owned, "upload"),
        store = join(owned, "store"),
        tools = join(owned, "tools");
    for (const directory of [metadata, store, tools, join(owned, "tmp")])
        await mkdir(directory, { mode: 0o700 });
    // Paths allowed for upload come from the held map created by this execution, and path values consist of a fixed
    // prefix or a chunk name generated by this tool; it neither enumerates the work tree to guess the allowed set nor
    // backfills logs from a possibly active writer directory after an unknown close.
    const held = new Map();
    let heldBytes = 0,
        journal = [],
        binding = null,
        lockSha = null,
        workspaceRoots = [],
        layout = null,
        problem = null;
    const hold = (path, value) => {
        const bytes = Buffer.isBuffer(value)
            ? Buffer.from(value)
            : Buffer.from(JSON.stringify(value));
        if (bytes.length > (path.endsWith(".log") ? 4 * 1024 ** 2 : CAPS.jsonBytes))
            fail("EVIDENCE_ITEM_LIMIT");
        const next = heldBytes - (held.get(path)?.length ?? 0) + bytes.length;
        if (next > CAPS.metadataBytes - CAPS.jsonBytes) fail("EVIDENCE_TOTAL_LIMIT");
        held.set(path, bytes);
        heldBytes = next;
        return { path, bytes: bytes.length, sha256: hash(bytes) };
    };
    // The raw Buffer in a command result is stored separately as a log snapshot with length and digest, and the journal
    // keeps only state and references to avoid duplicate JSON serialization bloat; a truncated digest explicitly binds
    // only the captured part and must not be mistaken for a digest of the complete process output.
    const onUpdate = async (entries) => {
        journal = entries;
        const snapshot = entries.map((entry, index) => ({
            ...entry,
            sourceBindingSha256: binding ? hash(Buffer.from(JSON.stringify(binding))) : null,
            commands: entry.commands.map((item, commandIndex) => {
                if (!item.result) return item;
                const { stdout, stderr, ...result } = item.result;
                const prefix = `stage-${index}-command-${commandIndex}`;
                return {
                    ...item,
                    result: {
                        ...result,
                        logScope: result.truncated ? "TRUNCATED_CAPTURE_ONLY" : "COMPLETE_CAPTURE",
                        stdout: hold(`${prefix}.stdout.log`, stdout),
                        stderr: hold(`${prefix}.stderr.log`, stderr),
                    },
                };
            }),
        }));
        hold("journal.json", { schemaVersion: 1, stages: snapshot });
    };
    const lock = async (path) =>
        (await inspectFile(join(path, "pnpm-lock.yaml"), CAPS.jsonBytes)).sha256;
    const checkLock = async (path, entry, field) => {
        entry[field] = await lock(path);
        if (entry[field] !== lockSha) fail("SOURCE_LOCK_CHANGED");
    };
    const checkSource = async (copy, entry, field, end) => {
        const observed = [];
        entry[field] = observed;
        for (const expected of binding.files) {
            const file = await inspectFile(join(copy, expected.path), CAPS.jsonBytes, false, () => {
                if (Date.now() > end) fail("PRODUCER_DEADLINE");
            });
            observed.push({ path: expected.path, bytes: file.bytes, sha256: file.sha256 });
            if (file.bytes !== expected.bytes || file.sha256 !== expected.sha256)
                fail("SOURCE_BYTES_CHANGED");
        }
    };
    const preparation = join(owned, "preparation"),
        installation = join(owned, "installation"),
        archive = join(owned, "source.tar");
    let pnpm;
    try {
        journal = await runStages({
            deadlineMs,
            onUpdate,
            stages: [
                {
                    name: "tools",
                    timeoutMs: 4 * 60000,
                    run: async (command, end, entry) => {
                        if (
                            env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
                            env.LAYOUT_PURPOSE !== "production-layout" ||
                            !/^[0-9a-f]{40}$/.test(env.MANUAL_SOURCE ?? "") ||
                            env.MANUAL_SOURCE !== env.GITHUB_SHA ||
                            process.platform !== "darwin" ||
                            process.arch !== env.EXPECTED_ARCH ||
                            process.versions.electron ||
                            !/^v24\./.test(process.version)
                        )
                            fail("SOURCE_HOST_ADMISSION");
                        const head = await command("/usr/bin/git", ["rev-parse", "HEAD"], source);
                        if (head.stdout.toString().trim() !== env.GITHUB_SHA)
                            fail("SOURCE_COMMIT_MISMATCH");
                        const status = await command(
                            "/usr/bin/git",
                            ["status", "--porcelain", "--untracked-files=no"],
                            source,
                        );
                        if (status.stdout.length) fail("SOURCE_DIRTY");
                        const os = await command("/usr/bin/sw_vers", ["-productVersion"], source);
                        const arch = await command("/usr/bin/uname", ["-m"], source);
                        if (
                            os.stdout.toString().split(".")[0] !== "15" ||
                            arch.stdout.toString().trim() !==
                                (env.EXPECTED_ARCH === "x64" ? "x86_64" : "arm64")
                        )
                            fail("SOURCE_HOST_ADMISSION");
                        const tracked = (
                            await command("/usr/bin/git", ["ls-files", "-z"], source)
                        ).stdout
                            .toString()
                            .split("\0")
                            .filter(Boolean);
                        if (tracked.some((path) => path.split("/").includes("node_modules")))
                            fail("SOURCE_CONTAINS_NODE_MODULES");
                        // Source selection includes every package manifest and npm configuration managed by Git,
                        // not just the Runtime's direct manifest; the same set is compared item by item before and
                        // after installation, so repository policy and workspace declarations do not silently
                        // change because of host tool execution.
                        const selected = tracked.filter(
                            (path) =>
                                /(^|\/)package\.json$/.test(path) ||
                                /(^|\/)\.npmrc$/.test(path) ||
                                [
                                    "pnpm-lock.yaml",
                                    "pnpm-workspace.yaml",
                                    ".github/workflows/runtime-payload-macos.yml",
                                    ".github/scripts/production-layout.mjs",
                                    "runtime/scripts/runtime-dependency-layout.mjs",
                                    "runtime/tests/production-layout-ci.test.mjs",
                                    "runtime/scripts/runtime-assets-ci-process.mjs",
                                ].includes(path),
                        );
                        const files = [];
                        for (const [index, path] of selected.entries()) {
                            const file = await inspectFile(
                                join(source, path),
                                path.endsWith("package.json") ? CAPS.manifestBytes : CAPS.jsonBytes,
                                true,
                            );
                            files.push({
                                path,
                                bytes: file.bytes,
                                sha256: file.sha256,
                                snapshot: hold(`source-${index}.raw`, file.data),
                            });
                            if (
                                /^(desktop|runtime|web|packages\/[^/]+)\/package\.json$/.test(
                                    path,
                                )
                            )
                                workspaceRoots.push({
                                    path: dirname(path),
                                    sourcePath: dirname(path),
                                });
                        }
                        lockSha = files.find((file) => file.path === "pnpm-lock.yaml")?.sha256;
                        if (!lockSha) fail("SOURCE_LOCK_MISSING");
                        const host = await inspectFile(
                            process.execPath,
                            CAPS.contentBytes,
                            false,
                            () => {
                                if (Date.now() > end) fail("PRODUCER_DEADLINE");
                            },
                        );
                        binding = {
                            schemaVersion: 1,
                            source: env.GITHUB_SHA,
                            sourceRef: env.MANUAL_SOURCE,
                            ref: env.GITHUB_REF,
                            workflow: env.GITHUB_WORKFLOW,
                            workflowRef: env.GITHUB_WORKFLOW_REF,
                            workflowSha: env.GITHUB_WORKFLOW_SHA,
                            run: env.GITHUB_RUN_ID,
                            attempt: env.GITHUB_RUN_ATTEMPT,
                            job: env.GITHUB_JOB,
                            os: os.stdout.toString().trim(),
                            arch: process.arch,
                            hostNode: {
                                version: process.version,
                                executable: process.execPath,
                                ...host,
                            },
                            files,
                            workspaceRoots,
                            preparationScope:
                                "All workspace production dependencies from the frozen lock; not Runtime-only",
                            requestedFilter: "@veriq/runtime...",
                            claims:
                                "Physical metadata only; package bodies ephemeral; dependency edges and workspac" +
                                "e TypeScript materialization unresolved",
                        };
                        hold("binding.json", binding);
                        entry.initialFreeBytes = await freeSpace(owned);
                        if (entry.initialFreeBytes < 4 * 1024 ** 3)
                            fail("ACQUISITION_DISK_RESERVE");
                        // Tool acquisition also counts as an acquisition action subject to free-space admission; record
                        // the actual available bytes first, then set up private configuration. Host npm code comes from
                        // the selected Node installation, and any added pnpm is installed only into this run's
                        // exclusive prefix with lifecycle scripts disabled.
                        sanitizeEnvironment(owned);
                        await writeFile(join(owned, "user.npmrc"), "", { flag: "wx", mode: 0o600 });
                        await writeFile(join(owned, "global.npmrc"), "", {
                            flag: "wx",
                            mode: 0o600,
                        });
                        const npm = join(
                            dirname(process.execPath),
                            "../lib/node_modules/npm/bin/npm-cli.js",
                        );
                        const npmPackage = join(dirname(npm), "../package.json");
                        const npmManifest = await inspectFile(npmPackage, CAPS.manifestBytes, true);
                        binding.hostNpm = {
                            path: npm,
                            ...(await inspectFile(npm, CAPS.jsonBytes)),
                            version: parseManifest(npmManifest.data).version,
                            package: {
                                path: npmPackage,
                                bytes: npmManifest.bytes,
                                sha256: npmManifest.sha256,
                            },
                        };
                        hold("binding.json", binding);
                        await command(
                            process.execPath,
                            [
                                npm,
                                "install",
                                "--prefix",
                                tools,
                                "pnpm@11.25.0",
                                "--ignore-scripts",
                                "--no-audit",
                                "--no-fund",
                                "--cache",
                                join(owned, "npm-cache"),
                                "--userconfig",
                                join(owned, "user.npmrc"),
                                "--globalconfig",
                                join(owned, "global.npmrc"),
                            ],
                            source,
                        );
                        const { packageJson, ...pnpmBinding } = await bindPinnedPnpm({
                            packageRoot: join(tools, "node_modules/pnpm"),
                            ownedRoot: tools,
                            deadlineMs: end,
                        });
                        pnpm = pnpmBinding.cli.path;
                        binding.pnpm = {
                            ...pnpmBinding,
                            package: {
                                ...pnpmBinding.package,
                                snapshot: hold("pnpm-package.json", packageJson),
                            },
                        };
                        // The version command may also fail, so freeze the already-formed tool binding into an evidence
                        // snapshot first, ensuring the source digests of the STARTED and failure journal can always be
                        // rechecked within the same upload set; a second save after success only confirms the same
                        // object and does not change its source identity.
                        hold("binding.json", binding);
                        const version = await command(
                            process.execPath,
                            [pnpm, "--version"],
                            source,
                        );
                        if (version.stdout.toString().trim() !== "11.25.0")
                            fail("PNPM_VERSION_MISMATCH");
                        hold("binding.json", binding);
                        await command(
                            "/usr/bin/git",
                            ["archive", "--format=tar", "-o", archive, env.GITHUB_SHA],
                            source,
                        );
                        entry.archive = await inspectFile(archive, CAPS.contentBytes, false, () => {
                            if (Date.now() > end) fail("PRODUCER_DEADLINE");
                        });
                    },
                },
                {
                    name: "fetch",
                    timeoutMs: 12 * 60000,
                    run: async (command, end, entry) => {
                        await mkdir(preparation, { mode: 0o700 });
                        await command("/usr/bin/tar", ["-xf", archive, "-C", preparation], source);
                        await checkLock(preparation, entry, "lockBefore");
                        await checkSource(preparation, entry, "sourceBefore", end);
                        entry.scope = "All frozen workspace production dependencies";
                        entry.freeBytesBeforeAcquisition = await freeSpace(owned);
                        if (entry.freeBytesBeforeAcquisition < 4 * 1024 ** 3)
                            fail("ACQUISITION_DISK_RESERVE");
                        // fetch carries no Runtime filter because the production acquisition scope defined by the
                        // frozen workspace lock is already broader; any unsupported option or repository-policy
                        // rejection is preserved as a failure, and lock review, occupancy scanning, or the next stage
                        // is never entered before close is confirmed.
                        try {
                            await command(
                                process.execPath,
                                [
                                    pnpm,
                                    "fetch",
                                    "--prod",
                                    "--frozen-lockfile",
                                    "--ignore-scripts",
                                    "--store-dir",
                                    store,
                                ],
                                preparation,
                            );
                        } finally {
                            if (entry.commands.at(-1)?.result?.closeConfirmed === true) {
                                await checkLock(preparation, entry, "lockAfter");
                                await checkSource(preparation, entry, "sourceAfter", end);
                            }
                        }
                        entry.store = await occupancy(store, end);
                        entry.preparation = await occupancy(preparation, end);
                        entry.freeBytes = await freeSpace(owned);
                    },
                },
                {
                    name: "install",
                    timeoutMs: 8 * 60000,
                    run: async (command, end, entry) => {
                        entry.storeBefore = await occupancy(store, end);
                        entry.preparationBefore = await occupancy(preparation, end);
                        entry.freeBytesBefore = await freeSpace(owned);
                        // The copy method cannot rely on shared-inode savings to pass disk admission; it reserves
                        // an independent copy charged by the regular-file bytes of the actual store plus the
                        // prepared copy. The extra four GiB buffer is still kept separately, without deleting shared
                        // caches or other candidates to make room.
                        entry.independentCopyRequiredBytes =
                            entry.storeBefore.bytes + entry.preparationBefore.bytes;
                        if (
                            entry.freeBytesBefore <
                            entry.independentCopyRequiredBytes + 4 * 1024 ** 3
                        )
                            fail("INDEPENDENT_COPY_DISK_RESERVE");
                        await mkdir(installation, { mode: 0o700 });
                        await command("/usr/bin/tar", ["-xf", archive, "-C", installation], source);
                        await checkLock(installation, entry, "lockBefore");
                        await checkSource(installation, entry, "sourceBefore", end);
                        entry.requestedFilter = "@veriq/runtime...";
                        try {
                            await command(
                                process.execPath,
                                [
                                    pnpm,
                                    "--filter",
                                    "@veriq/runtime...",
                                    "install",
                                    "--frozen-lockfile",
                                    "--offline",
                                    "--ignore-scripts",
                                    "--prod",
                                    "--node-linker=hoisted",
                                    "--package-import-method=copy",
                                    "--store-dir",
                                    store,
                                ],
                                installation,
                            );
                        } finally {
                            if (entry.commands.at(-1)?.result?.closeConfirmed === true) {
                                await checkLock(installation, entry, "lockAfter");
                                await checkSource(installation, entry, "sourceAfter", end);
                            }
                        }
                        entry.installation = await occupancy(installation, end);
                        entry.storeAfter = await occupancy(store, end);
                        entry.freeBytesAfter = await freeSpace(owned);
                    },
                },
                {
                    name: "observe",
                    timeoutMs: 4 * 60000,
                    run: async (command, end, entry) => {
                        await checkLock(installation, entry, "lockBefore");
                        await checkSource(installation, entry, "sourceBefore", end);
                        // Workspace identity discovery deliberately does not reuse the request filter and does not
                        // expand the dependency tree, avoiding mistaking the request scope for the real installation
                        // scope; the raw module configuration is stored separately for later review, while physical
                        // regular files and instances still follow the independent traversal result.
                        const discovery = await command(
                            process.execPath,
                            [pnpm, "-r", "list", "--depth", "-1", "--json"],
                            installation,
                        );
                        hold("importer-discovery.json", discovery.stdout);
                        entry.importerDiscovery =
                            "All workspace identities, depth minus one; not dependency-edge proof";
                        entry.installMetadata = [];
                        for (const path of [
                            "node_modules/.modules.yaml",
                            "node_modules/.pnpm-workspace-state-v1.json",
                            "node_modules/.pnpm/lock.yaml",
                        ]) {
                            let observed;
                            try {
                                observed = await lstat(join(installation, path));
                            } catch (error) {
                                if (error.code !== "ENOENT") throw error;
                            }
                            if (!observed) {
                                entry.installMetadata.push({ path, status: "ABSENT" });
                                continue;
                            }
                            const file = await inspectFile(
                                join(installation, path),
                                CAPS.jsonBytes,
                                true,
                            );
                            entry.installMetadata.push({
                                path,
                                status: "OBSERVED_RAW",
                                ref: hold(
                                    `install-metadata-${entry.installMetadata.length}.raw`,
                                    file.data,
                                ),
                            });
                        }
                        layout = await collectLayoutMetadata({
                            root: installation,
                            evidenceDir: join(metadata, "layout"),
                            workspaceRoots,
                            limits: {
                                metadataBytes: CAPS.metadataBytes - heldBytes - CAPS.jsonBytes,
                            },
                            deadlineMs: end,
                        });
                        await checkLock(installation, entry, "lockAfter");
                        await checkSource(installation, entry, "sourceAfter", end);
                        for (const ref of layout.artifacts) {
                            const file = await inspectFile(
                                join(metadata, "layout", ref.path),
                                CAPS.jsonBytes,
                                true,
                            );
                            if (file.bytes !== ref.bytes || file.sha256 !== ref.sha256)
                                fail("EVIDENCE_CHANGED");
                            hold(`layout/${ref.path}`, file.data);
                        }
                        hold("layout.json", { ...layout, artifactBase: "layout" });
                        entry.totals = layout.totals;
                    },
                },
            ],
        });
    } catch (error) {
        problem = error.message;
    }
    // The output root receives only fixed evidence already frozen in memory and successful observation references; when
    // a command's close is unknown it never touches the installation tree or store again. The upload manifest itself is
    // counted in the total budget, and any collection failure prevents the output path from being marked, avoiding
    // uploads of an old directory or incomplete success evidence.
    const passed =
        !problem && journal.length === 4 && journal.every((stage) => stage.status === "PASS");
    hold("outcome.json", {
        schemaVersion: 1,
        status: passed ? "PASS" : "FAIL",
        problem,
        source: env.GITHUB_SHA,
        run: env.GITHUB_RUN_ID,
        attempt: env.GITHUB_RUN_ATTEMPT,
        arch: process.arch,
        durationMs: Date.now() - started,
        directChildCloseUnknown: journal.some((stage) =>
            stage.commands.some((item) => item.result?.closeConfirmed === false),
        ),
        stages: journal.map(({ name, status }) => ({ name, status })),
        observed: passed ? (layout?.totals ?? null) : null,
        retention: "Metadata only; bodies require reproduction and revalidation",
        cleanup: "NOT_CLAIMED",
    });
    const files = [...held].map(([path, bytes]) => ({
        path,
        bytes: bytes.length,
        sha256: hash(bytes),
    }));
    const manifest = Buffer.from(
        JSON.stringify({
            schemaVersion: 1,
            source: env.GITHUB_SHA,
            run: env.GITHUB_RUN_ID,
            attempt: env.GITHUB_RUN_ATTEMPT,
            arch: process.arch,
            files,
        }),
    );
    if (heldBytes + manifest.length > CAPS.metadataBytes || manifest.length > CAPS.jsonBytes)
        fail("EVIDENCE_TOTAL_LIMIT");
    await mkdir(upload, { mode: 0o700 });
    for (const [path, bytes] of held) {
        if (path.startsWith("layout/"))
            await mkdir(join(upload, "layout"), { recursive: true, mode: 0o700 });
        await writeFile(join(upload, path), bytes, { flag: "wx", mode: 0o600 });
    }
    await writeFile(join(upload, "manifest.json"), manifest, { flag: "wx", mode: 0o600 });
    if (env.GITHUB_OUTPUT) {
        const output = await open(env.GITHUB_OUTPUT, "a");
        try {
            await output.writeFile(
                `upload_root=${upload}\ncollection=SNAPSHOTTED\nstages=` +
                    `${journal.map(({ name, status }) => `${name}:${status}`).join(",")}\n`,
            );
        } finally {
            await output.close();
        }
    }
    if (!passed) process.exitCode = 1;
}

// Importing the module from tests or other CI tools never starts the production entry point; it runs only when the
// real file path matches the direct argument. Top-level rejection prints only a fixed English error category and never
// prints the command environment, credentials, or unreviewed dependency body content.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        console.error(`Production layout producer failed: ${error.message}`);
        process.exitCode = 1;
    });
}
