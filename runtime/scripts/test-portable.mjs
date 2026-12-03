import { spawnSync } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

/**
 * Tests are registered by the host capabilities each whole file requires. The Linux release entry
 * builds the launcher and runs all root TypeScript tests, while CI tools and platform-native tests
 * keep their own explicit acceptance entries.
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
        // These fixtures use real links, descriptors, UIDs, and permission bits, and verify host behavior
        // through signals and a local Unix socket.
        "archive-portability",
        "controlled-child",
        "controlled-command",
        "distribution-manifest-v2",
        "pipe-framing",
        "worker-portability",
        // The synthetic release tree still uses real executable bits, links, and shell shims and must be
        // verified on a POSIX host, but it starts no target program.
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
        // Physical claims, recovery, and cleanup pass through the host launcher, /proc, X11, or real
        // native private-directory boundaries.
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
        // Installed or source release identity, engines built from the current source, real browsers, and
        // the Linux sandbox and credential helper.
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
    // Darwin's default temporary path contains a /var symlink, and after resolution it would also make
    // deep Unix socket paths too long. The fixture creates an exclusive new directory under the
    // following roots.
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
