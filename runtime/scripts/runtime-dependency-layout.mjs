import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, readlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// 布局工具负责有界命令结算和物理布局观察，所有默认配额来自已批准生产输入边界；测试可以缩小配额，
// 但不能增加上限、改变进程管理器或把观察结果当作可执行发行物。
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
 * 只有真实准入、直接子进程关闭确认、零退出且没有信号、错误、期限或截断时才允许阶段通过；这些事实必须同时成立，
 * 成功退出码不能覆盖输出溢出或未知关闭，也不证明后代进程及事务已清理。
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

// 普通文件始终使用不跟随链接的持有描述符，并在读取前后核验路径身份与描述符身份；分段读取限制内存且观察正文增长，
// 摘要只说明当前静止源字节，不提供敌对父目录替换下的原子整树承诺。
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

// 清单 JSON 的原始 UTF8 字节另存完整引用，解析仅提取观察字段且拒绝数组、无效编码和非法声明类型；任何自定义字段仍由原始
// 清单保留，不重序列化成会丢失未知字段或空白的替代文本。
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

// 目录树观察不展开符号链接，包根只按真实 node_modules 位置、根包及显式工作区识别；嵌套同名实例保持独立路径，
// 普通文件归属最近包根，父包不能吞并子包正文或把版本相同当作同一实例。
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
 * 从静止的自有源码副本记录完整物理实例、目录、普通文件和原始链接目标，输出有界分块及完整原清单引用；
 * 所有配额与身份变化均失败关闭，观察不执行包体、不跟随别名，也不求解依赖边或晋升来源信任。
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
    // 主清单第一次读取后保存其完整摘要，稍后的普通文件遍历必须再次匹配同一原始字节；这补上声明事实和正文事实之间的时间
    // 窗口，不把两个分别稳定但彼此不同的清单当成同一次观察。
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
        // 链接先按自身类型分流，读取的只有链接原文，端点比较使用纯词法路径而不调用 realpath；外部毒化文件和目录不会获得
        // 读取机会，工作区映射也只是未解析链接事实的注解。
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
            // 目录项通过有限缓冲的迭代接口逐个取得，达到成员上限即停止并关闭目录描述符；排序只处理已准入的小集合，
            // 避免先把未知巨大目录完整读入内存后才检查预算。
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
                // 包归属在真实包根处切换并随递归参数传递，子包普通文件不会累加到父包的自有正文集合；
                // 身份相同但路径不同的实例分别计数，原始清单也各自持有独立完整引用。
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
 * 绑定本次自有前缀内固定版本的工具入口、实现正文与原始包清单身份，保持生产步骤与真实文件系统测试共用同一读取路径；
 * 绑定只记录文件事实，不执行包体，也不从兼容入口名称猜测额外信任能力。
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
    // 自有前缀到工具包及两个实际代码父目录逐段核验真实目录，阻止父目录别名绕过文件本身的不跟随链接读取；
    // 收尾再次核同一组身份，不宣称对敌对同 UID 并发替换提供原子目录能力。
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
    // 固定版本的公开入口和真正加载的实现均按已经核验的 ESM 布局绑定，兼容 CJS shim 的存在不参与推断；
    // 完整原始包清单单独交给调用者保留，摘要只绑定这次实际读取的字节而非远端发布者身份。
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
