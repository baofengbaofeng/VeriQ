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
 * 顺序执行固定阶段并持久化开始和结算事实，首个失败后后续阶段保持未运行；真实命令统一复用已有有界子进程接口，
 * 阶段与整体期限取更短者，并在未知关闭后停止所有下一阶段的文件系统观察。
 */
export async function runStages({ stages, deadlineMs, onUpdate = async () => {} }) {
    // 阶段列表在任何命令前一次性建立未运行状态，随后每次写日志都保留尚未开始的尾部阶段；即使第一次准入就拒绝，
    // 也能区分失败阶段与从未取得执行资格的观察阶段，避免事后按退出码推算执行历史。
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
        // 整体截止时间和阶段期限在调用前合并，关闭等待仍由原管理器负责有限结算；剩余时间为零时不会创建新子进程，
        // 较短期限也不能由后续命令重置或通过更换工作目录绕过。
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

// CI 环境中的宿主工具只继承必要的平台路径，所有 Node 注入与 npm 凭据覆盖先删除再指向独占缓存；不输出环境或完整配置，
// 不改变真实 HOME 的含义，也不覆盖仓库的 peer、年龄或 overrides 规则。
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

// 占用扫描只在所有已启动直接子进程已确认关闭后运行，链接仅计其本身且不展开外部存储；独立复制准入根据实际 store
// 与准备副本的普通文件长度保守计费，再保留至少四 GiB 空闲。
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

// 直接入口负责形成固定的自有工作根与已持有证据映射，输出集合只复制这个映射，永远不递归上传源码、store 或未知 writer
// 目录；失败阶段可留下诊断，但不存在清理成功或目标执行能力的推断。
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
    // 允许上传的路径从本次执行创建的持有映射产生，路径值由固定前缀或本工具生成的分块名构成；既不枚举工作树来猜测允许集
    // 合，也不在未知关闭后从可能活跃的 writer 目录追补日志。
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
    // 命令结果里的原始 Buffer 另存有长度和摘要的日志快照，journal 只保留状态与引用以免 JSON 序列化重复膨胀；
    // 截断摘要明确只绑定已捕获部分，不能被误解成完整进程输出摘要。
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
                        // 来源选择包括所有受 Git 管理的包清单和 npm 配置，而非只取 Runtime 的直接清单；
                        // 安装前后的同一集合逐项比对，仓库策略和工作区声明不会因宿主工具运行而悄悄改变。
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
                        // 工具获取也属于需要空闲空间准入的获取动作，先记实际可用字节再设置私有配置；宿主 npm
                        // 的代码来自已选定 Node 安装，新增 pnpm 仅装入本次独占前缀并关闭生命周期脚本。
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
                        // 版本命令也可能失败，因此先把已经形成的工具绑定冻结成证据快照，保证 STARTED 与失败 journal
                        // 的来源摘要始终能在同次上传集合内复核；成功后的再次保存只确认同一对象而不改变来
                        // 源身份。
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
                        // fetch 不带 Runtime 过滤器，因为冻结工作区锁定义的生产获取范围本来就更宽；任何不支持选项或仓库
                        // 策略拒绝原样保留为失败，关闭确认前绝不进入锁复核、占用扫描或下一阶段。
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
                        // copy 方法不能依赖共享 inode 的节省来通过磁盘准入，按实际存储加准备副本的普通文件字节预留独立
                        // 副本；额外四 GiB 缓冲仍单独保留，不通过删除共享缓存或其它候选腾挪空间。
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
                        // Workspace 身份发现故意不复用请求过滤器，也不展开依赖树，避免把请求范围误认为真实安装范围；
                        // 原始模块配置另存供后续审查，物理普通文件与实例仍以独立遍历结果为准。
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
    // 输出根仅接收内存中已经冻结的固定证据与成功观察引用，命令关闭未知时不会再触碰安装树或 store；上传清单本身也计入总
    // 预算，任何收集失败都会阻止输出路径标记，避免上传旧目录或残缺成功证据。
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

// 模块被测试或其它 CI 工具导入时绝不启动生产入口，只有真实文件路径匹配直接参数才执行；顶层拒绝只输出固定英文错误类别，
// 不打印命令环境、凭据或未经审查的依赖正文内容。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        console.error(`Production layout producer failed: ${error.message}`);
        process.exitCode = 1;
    });
}
