import { spawnSync } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

/**
 * 按整文件所需的宿主能力登记测试。Linux 发行入口构建启动器并执行全部根 TypeScript 测试；
 * CI 工具和平台原生测试保留各自的显式验收入口。
 */
const rootSuites = {
    portable: [
        "browser-policy",
        "connected-cli",
        "controlled-proof",
        "darwin-vault-operation-diagnostics",
        "diagnostics",
        "doctor-platform",
        "lease",
        "node-version",
        "offline-legacy-datasets",
        "offline-result",
        "restricted-file",
        "restricted-operation",
        "transport",
        "vault-envelope",
    ],
    posix: [
        "browser-launch-policy",
        // 这些夹具使用真实链接、描述符、UID 与权限位，并通过信号和本机 Unix socket 核验宿主行为。
        "archive-portability",
        "controlled-child",
        "controlled-command",
        "distribution-manifest-v2",
        "pipe-framing",
        "worker-portability",
        // 合成发行树仍使用真实可执行位、链接和 shell shim，需在 POSIX 宿主验证，但不启动目标程序。
        "runtime-assets-acquisition",
        "runtime-assets-observation",
        "runtime-dependency-bytes",
        "runtime-node-bootstrap",
        "runtime-payload-archive",
        "runtime-payload-bins",
        "runtime-payload-entries",
        "runtime-payload-generation",
        "runtime-payload-graph",
        "runtime-payload-inputs",
        "runtime-payload-npm",
        "runtime-payload-receipts",
        "runtime-payload-stage",
        "runtime-payload-transaction",
        "runtime-payload-tree",
    ],
    integration: [
        // 物理领取、恢复与清理经过宿主启动器、/proc、X11 或真实的原生私有目录边界。
        "agent",
        "allocation-recovery",
        "broker-budget",
        "claim-retry",
        "darwin-business-contract",
        "display-environment",
        "guardian-browser",
        "journal-recovery",
        "local-retention",
        "offline-recovery",
        "offline-store",
        "offline",
        "physical",
        "renewal",
        "stop-scope",
        "storage-admission",
        "storage",
        "supervisor",
        "vault-deletion",
        "vault-history",
        "vault-integration",
        "windows-journal-sql",
        // 已安装或源码发行身份、当前源码构建的引擎、真实浏览器，以及 Linux 沙箱和凭据 helper。
        "cli-engine-identity",
        "distribution",
        "doctor-distribution",
        "current-compiler",
        "restricted-fixture-stage",
        "runtime",
        "trace-native",
        "trace",
        "vault-linux-source",
        "vault-linux",
    ],
};

const suites = {
    ...Object.fromEntries(
        Object.entries(rootSuites).map(([name, tests]) => [name, tests.map((file) => `tests/${file}.test.ts`)]),
    ),
    "release-tools": [
        "tests/production-layout-ci.test.mjs",
        "tests/runtime-assets-ci-process.test.mjs",
        "tests/runtime-entries-ci.test.mjs",
    ],
    "native-darwin": [
        "tests/native/darwin-business.test.ts",
        "tests/native/darwin-controlled-processes.test.ts",
        "tests/native/darwin-private-files.test.ts",
        "tests/native/darwin-vault.test.ts",
    ],
    "native-darwin-dedicated": ["tests/native/darwin-vault-dedicated.test.ts"],
    "native-linux": ["tests/native/linux-vault.test.ts"],
    "native-windows": [
        "tests/native/windows-constructor.test.ts",
        "tests/native/windows-cookie.test.ts",
        "tests/native/windows-private-config.test.ts",
        "tests/native/windows-profile.test.ts",
        "tests/native/windows-response-close.test.ts",
        "tests/native/windows-scheduling.test.ts",
        "tests/native/windows-vault.test.ts",
        "tests/native/windows.test.ts",
    ],
};
const tests = new URL("../tests/", import.meta.url);
const registered = Object.values(suites).flat();
const pending = new Set(registered);
if (registered.length !== pending.size) throw new Error("Duplicate Runtime test suite assignment");
for (const path of readdirSync(tests, { recursive: true })) {
    const file = `tests/${path.replaceAll("\\", "/")}`;
    if (/\.test\.(?:[cm]?js|[cm]?ts)$/.test(file) && !pending.delete(file)) {
        throw new Error(`Assign ${file} to a Runtime test suite`);
    }
}
if (pending.size) throw new Error(`Missing Runtime test files: ${[...pending].join(", ")}`);

const suite = process.argv[2];
if (suite === "inventory") {
    console.log(JSON.stringify(suites, null, 2));
} else {
    if (!["portable", "posix", "linux", "release-tools"].includes(suite))
        throw new Error("Expected Runtime suite portable, posix, linux, or release-tools");
    if ((suite === "posix" || suite === "release-tools") && !["linux", "darwin"].includes(process.platform))
        throw new Error("Runtime POSIX fixture tests require Linux or macOS");
    if (suite === "linux" && process.platform !== "linux") throw new Error("Runtime Linux tests require Linux");

    const root = fileURLToPath(new URL("../", import.meta.url));
    const linux = [...suites.portable, ...suites.posix, ...suites.integration].sort();
    const selected = suite === "linux" ? linux : suites[suite];
    console.log(
        `Runtime ${suite}: ${selected.length} files. All ${linux.length} root TypeScript tests run in test:linux.`,
    );
    // Darwin 的默认临时路径含 /var 软链接，解析后还会令深层 Unix socket 路径超长。夹具在下列根内独占新目录。
    const temporary = suite === "posix" && process.platform === "darwin" ? "/tmp" : tmpdir();
    const result = spawnSync(
        process.execPath,
        ["--import", "tsx", "--test", ...(suite === "linux" ? [] : ["--test-concurrency=2"]), ...selected],
        {
            cwd: root,
            env: { ...process.env, TMPDIR: realpathSync(temporary) },
            stdio: "inherit",
        },
    );
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
}
