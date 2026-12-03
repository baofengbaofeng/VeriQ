import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
    chmod,
    link,
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    readdir,
    realpath,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
    admitEntryRun,
    selectGitInventory,
    readSourceFile,
    qualifyAmbientInputs,
    sealMetadata,
    verifyMetadata,
    runEntryOperation,
    toolIdentity,
} from "../../.github/scripts/runtime-entries.mjs";
import { runBoundedAssetCli } from "../scripts/runtime-assets-ci-process.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const reference = (path, bytes) => ({ path, sizeBytes: bytes.length, sha256: sha(bytes) });
const admitted = {
    event: "workflow_dispatch",
    purpose: "entry-inputs",
    source: "a".repeat(40),
    commit: "a".repeat(40),
    platform: "darwin",
    arch: "arm64",
    expectedArch: "arm64",
    release: "24.6.0",
    nodeVersion: "v24.22.1",
};
const gitRecord = (mode, path) => `${mode} blob ${"b".repeat(40)}\t${path}\0`;
const macStartupHost = {
    platform: "darwin",
    arch: "arm64",
    release: "24.6.0",
    nodeVersion: "v24.22.1",
    electron: undefined,
    argumentCount: 2,
};
const macStartupEnvironment = () => ({
    CI: "true",
    NODE_ENV: "production",
    NODE_DISABLE_COMPILE_CACHE: "1",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    ENTRY_PURPOSE: "entry-inputs",
    MANUAL_SOURCE: "a".repeat(40),
    GITHUB_SHA: "a".repeat(40),
    EXPECTED_ARCH: "arm64",
});

// These real small directories are used only for the controller's metadata and failure-boundary
// tests, and the outer authorization wrapper provides an exclusive in-memory temporary root; each
// test owns its own directory and removes it after the awaited direct child process closes, so this
// cannot claim native project builds or global descendants passed acceptance.
async function fixture(consume) {
    const root = await mkdtemp(join(tmpdir(), "veriq-entry-ci-test-"));
    try {
        return await consume(root);
    } finally {
        await rm(root, { recursive: true });
    }
}

/**
 * A real executable produced by a private installation must be bound by its original permissions
 * and original bytes, and the test changes the mode of the same file item by item and verifies
 * rejection boundaries, preventing permission normalization from masking inconsistency between the
 * tool identity gate and private installation policy.
 */
test("qualified tool preserves private executable mode and rejects unsafe modes", async () =>
    fixture(async (root) => {
        const path = join(root, "pnpm.mjs"),
            bytes = Buffer.from("export const tool = 1;\n");
        await writeFile(path, bytes, { mode: 0o700 });
        for (const mode of [0o700, 0o400, 0o600, 0o444, 0o644, 0o555, 0o755]) {
            await chmod(path, mode);
            const identity = await toolIdentity(path);
            assert.equal(identity.mode, mode);
            assert.equal(identity.sizeBytes, bytes.length);
            assert.equal(identity.sha256, sha(bytes));
            assert.equal(identity.path, await realpath(path));
            assert.equal(identity.links, 1);
            assert.equal(Number((await lstat(path)).mode & 0o7777), mode);
        }
        for (const mode of [0o500, 0o770, 0o777, 0o1700, 0o2700, 0o4700]) {
            await chmod(path, mode);
            await assert.rejects(toolIdentity(path), /ENTRY_TOOL/);
        }
    }));

test("inert import starts no command and creates no file", async () =>
    fixture(async (root) => {
        const result = await runBoundedAssetCli({
            executable: process.execPath,
            args: [
                "--input-type=module",
                "-e",
                `await import(${JSON.stringify(
                    new URL("../../.github/scripts/runtime-entries.mjs", import.meta.url).href,
                )})`,
            ],
            cwd: root,
            timeoutMs: 5000,
        });
        assert.equal(result.exit, 0);
        assert.equal(result.closeConfirmed, true);
        assert.equal(result.stdout.length, 0);
        assert.equal(result.stderr.length, 0);
        assert.deepEqual(await readdir(root), []);
    }));

/**
 * Each cold-start subprocess first registers with the real tsx API and imports the specified
 * roots in the six-item order recorded by the entry controller, preventing modules already loaded by
 * the parent test from masking an initialization cycle. Only after success does it load the public
 * entry and check the error identity; the subprocess does not call the build entry, the temporary
 * current directory must remain empty, and diagnostics do not echo the original inherited
 * environment value.
 */
test("cold payload imports preserve inert loading and public error compatibility", async (t) => {
    const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));
    const ciImport = `const [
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
    for (const fn of [withEntryInputViews, ArchiveTransaction, canonicalBytes,
        tree.fail, receipts.verifyReceipts, graph.verifyGraph]) assert.equal(typeof fn, "function");`;
    const roots = ["entries", "transaction", "tree", "receipts", "graph"];
    const reverse = [
        "packages/contracts/src/index.ts",
        ...roots.map((name) => `runtime/scripts/runtime-payload-${name}.ts`).reverse(),
    ];
    const cases = [
        ...[1, 2, 3].map((attempt) => [`CI order ${attempt}`, ciImport]),
        ["reverse CI order", `await Promise.all(${JSON.stringify(reverse)}.map(load));`],
        ...["tree", "entries", "graph", "inputs"].map((name) => [
            `${name} root`,
            `await load("runtime/scripts/runtime-payload-${name}.ts");`,
        ]),
    ];
    for (const [name, initialImport] of cases)
        await t.test(name, async () =>
            fixture(async (root) => {
                const script = `
                import assert from "node:assert/strict";
                import { join } from "node:path";
                import { pathToFileURL } from "node:url";
                const sourceRoot = ${JSON.stringify(sourceRoot)};
                const tsxRoot = join(sourceRoot, "runtime/node_modules/tsx");
                const api = await import(pathToFileURL(join(tsxRoot, "dist/esm/api/index.mjs")).href);
                const unregister = api.register();
                const load = (path) => import(pathToFileURL(join(sourceRoot, path)).href);
                try {
                    ${initialImport}
                    const treeModule = await load("runtime/scripts/runtime-payload-tree.ts");
                    const inputs = await load("runtime/scripts/runtime-payload-inputs.ts");
                    const ErrorType = inputs.RuntimePayloadError;
                    assert.equal(treeModule.RuntimePayloadError, ErrorType);
                    assert.equal(Object.isFrozen(treeModule.limits), true);
                    assert.deepEqual(treeModule.limits, {
                        json: 4194304, package: 1048576, javascript: 16777216,
                        javascriptTotal: 67108864, file: 2147483648, entries: 40000,
                        links: 1024, total: 17179869184, evidence: 67108864,
                        instances: 4000, edges: 20000, bins: 2000,
                    });
                    const check = (error, code, causeCode = null, cleanup = "NOT_NEEDED",
                        phase = "INPUTS", candidateDirectory = null) => {
                        assert.equal(error.constructor, ErrorType);
                        assert.equal(error instanceof ErrorType, true);
                        assert.equal(error instanceof Error, true);
                        assert.equal(error.name, "RuntimePayloadError");
                        assert.equal(error.message, code);
                        assert.equal(error.code, code);
                        assert.equal(error.causeCode, causeCode);
                        assert.equal(error.cleanup, cleanup);
                        assert.equal(error.phase, phase);
                        assert.equal(error.candidateDirectory, candidateDirectory);
                        assert.equal(Object.hasOwn(error, "cause"), false);
                        assert.equal(Object.isFrozen(error), true);
                        return true;
                    };
                    check(new ErrorType("PAYLOAD_INPUT_INVALID"), "PAYLOAD_INPUT_INVALID");
                    check(new ErrorType("PAYLOAD_IO", "EIO"), "PAYLOAD_IO", "EIO");
                    check(new ErrorType("PAYLOAD_IO", "EACCES", "CONFIRMED"),
                        "PAYLOAD_IO", "EACCES", "CONFIRMED");
                    const context = { phase: "COPY", candidateDirectory: "/candidate" };
                    const contextual = new ErrorType("PAYLOAD_CANCELLED", null, "INCOMPLETE", context);
                    context.phase = "PUBLISH";
                    context.candidateDirectory = "/changed";
                    check(contextual, "PAYLOAD_CANCELLED", null, "INCOMPLETE", "COPY", "/candidate");
                    assert.throws(() => treeModule.fail("PAYLOAD_LIMIT"),
                        (error) => check(error, "PAYLOAD_LIMIT"));
                    assert.throws(() => treeModule.io({ code: "ENOENT" }),
                        (error) => check(error, "PAYLOAD_IO", "ENOENT"));
                    assert.throws(() => treeModule.io(contextual), (error) => error === contextual);
                    assert.throws(() => inputs.parseRuntimePayloadInputs(null, {}),
                        (error) => check(error, "PAYLOAD_INPUT_INVALID"));
                    assert.equal(typeof inputs.admitRuntimePayloadInputs, "function");
                    assert.equal(typeof inputs.verifyRuntimePayloadInputs, "function");
                    console.log("COLD_IMPORT_PASS");
                } finally {
                    await unregister();
                }
            `;
                const result = await runBoundedAssetCli({
                    executable: process.execPath,
                    args: ["--input-type=module", "-e", script],
                    cwd: root,
                    timeoutMs: 8000,
                });
                assert.equal(result.closeConfirmed, true);
                assert.equal(result.timedOut, false);
                assert.equal(result.truncated, false);
                assert.equal(result.exit, 0, "Cold payload import must finish successfully");
                assert.equal(result.stderr.length, 0, "Cold payload import must remain silent");
                assert.equal(result.stdout.equals(Buffer.from("COLD_IMPORT_PASS\n")), true);
                assert.deepEqual(await readdir(root), []);
            }),
        );
});

test("native admission accepts only the full reviewed manual dual Mac input", () => {
    assert.equal(admitEntryRun(admitted).arch, "arm64");
    assert.equal(admitEntryRun({ ...admitted, arch: "x64", expectedArch: "x64" }).arch, "x64");
    for (const patch of [
        { event: "push" },
        { purpose: "assets" },
        { source: "a".repeat(7) },
        { commit: "b".repeat(40) },
        { platform: "linux" },
        { arch: "x64" },
        { expectedArch: "ia32" },
        { release: "23.0.0" },
        { release: "25.0.0" },
        { nodeVersion: "v24.1.0" },
    ])
        assert.throws(() => admitEntryRun({ ...admitted, ...patch }), /ENTRY_ADMISSION/);
});

test("Git selection preserves regular sources and the original three executable exclusions", () => {
    const raw = Buffer.from(
        gitRecord("100644", "package.json") +
            gitRecord("100644", "desktop/a.ts") +
            ["build.sh", "deploy/install.sh", "deploy/start.sh"].map((p) => gitRecord("100755", p)).join(""),
    );
    const result = selectGitInventory(raw);
    assert.deepEqual(
        result.selected.map((v) => v.path),
        ["desktop/a.ts", "package.json"],
    );
    assert.equal(result.excluded.length, 3);
    for (const row of result.excluded) assert.equal(row.reason, "TRACKED_EXECUTABLE");
    for (const bad of [
        gitRecord("120000", "link"),
        gitRecord("160000", "submodule"),
        gitRecord("100755", "new.sh"),
        gitRecord("100644", "../escape"),
        gitRecord("100644", "A") + gitRecord("100644", "a"),
        gitRecord("100644", "x") + gitRecord("100644", "x"),
    ])
        assert.throws(() => selectGitInventory(Buffer.from(bad)), /ENTRY_GIT/);
});

// The six fixed scripts retain only commit metadata and do not enter the source body, and in
// particular a newly added install hook must not expand to neighboring paths; the expected paths are
// listed independently so the test does not drift with the implementation's allowed set, and no
// script body is executed nor commit mode rewritten.
test("Git selection excludes exactly the six approved scripts while retaining their identities", () => {
    const paths = [
        "build.sh",
        "deploy/desktop/linux/before-install.sh",
        "deploy/desktop/linux/before-remove.sh",
        "deploy/desktop/macos/scripts/preinstall",
        "deploy/install.sh",
        "deploy/start.sh",
    ];
    const raw = Buffer.from(
        gitRecord("100644", "desktop/a.ts") + paths.map((path) => gitRecord("100755", path)).join(""),
    );
    const result = selectGitInventory(raw);
    assert.deepEqual(result.selected, [{ path: "desktop/a.ts", mode: "100644", gitBlob: "b".repeat(40) }]);
    assert.deepEqual(
        result.excluded,
        paths.map((path) => ({ path, mode: "100755", gitBlob: "b".repeat(40), reason: "TRACKED_EXECUTABLE" })),
    );
    for (const row of [
        gitRecord("100755", "deploy/desktop/linux/after-install.sh"),
        gitRecord("100755", "deploy/desktop/macos/scripts/postinstall"),
        gitRecord("120000", "deploy/desktop/macos/scripts/preinstall"),
        gitRecord("160000", "deploy/desktop/linux/hooks"),
        gitRecord("100755", "deploy/desktop/linux/before-install.sh"),
        gitRecord("100644", "deploy/Desktop/other.ts"),
    ])
        assert.throws(() => selectGitInventory(Buffer.concat([raw, Buffer.from(row)])), /ENTRY_GIT/);
});

// The real HEAD commit tree covers the blocking behavior after install-hook integration and reads
// only bounded Git metadata; it does not accept dirty working-tree bodies, does not trigger an entry
// build, and cannot replace the fact that the current source tree is still rejected with a passing
// miniature inventory.
test("actual HEAD Git inventory admits all six approved executable exclusions", () => {
    const raw = execFileSync("/usr/bin/git", ["ls-tree", "-r", "-z", "HEAD"], {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        timeout: 5000,
        maxBuffer: 4 * 1024 ** 2,
    });
    const result = selectGitInventory(raw);
    assert.deepEqual(
        result.excluded.map((row) => row.path),
        [
            "build.sh",
            "deploy/desktop/linux/before-install.sh",
            "deploy/desktop/linux/before-remove.sh",
            "deploy/desktop/macos/scripts/preinstall",
            "deploy/install.sh",
            "deploy/start.sh",
        ],
    );
    assert.ok(result.selected.length > 0);
    assert.equal(result.selected.length + result.excluded.length, raw.toString().split("\0").length - 1);
    for (const row of result.excluded) {
        assert.equal(row.mode, "100755");
        assert.equal(row.reason, "TRACKED_EXECUTABLE");
        assert.match(row.gitBlob, /^[a-f0-9]{40}$/);
        assert.ok(raw.includes(Buffer.from(`${row.mode} blob ${row.gitBlob}\t${row.path}\0`)));
    }
});

test("physical source admission rejects private modes links and altered bytes without rewriting", async () =>
    fixture(async (root) => {
        const bytes = Buffer.from("source\n"),
            ref = reference("source.ts", bytes);
        await writeFile(join(root, ref.path), bytes, { mode: 0o644 });
        await chmod(join(root, ref.path), 0o644);
        assert.deepEqual(await readSourceFile(root, ref), bytes);
        for (const mode of [0o600, 0o755]) {
            await chmod(join(root, ref.path), mode);
            await assert.rejects(readSourceFile(root, ref), /ENTRY_SOURCE/);
            assert.equal((await lstat(join(root, ref.path))).mode & 0o777, mode);
        }
        await chmod(join(root, ref.path), 0o444);
        assert.deepEqual(await readSourceFile(root, ref), bytes);
        await link(join(root, ref.path), join(root, "alias"));
        await assert.rejects(readSourceFile(root, ref), /ENTRY_SOURCE/);
        await rm(join(root, "alias"));
        await chmod(join(root, ref.path), 0o644);
        await writeFile(join(root, ref.path), "changed");
        await assert.rejects(readSourceFile(root, ref), /ENTRY_SOURCE/);
        await rm(join(root, ref.path));
        await symlink("missing", join(root, ref.path));
        await assert.rejects(readSourceFile(root, ref), /ENTRY_SOURCE/);
    }));

test("ambient input qualification records absences and rejects a newly present ignored config", async () =>
    fixture(async (root) => {
        await mkdir(join(root, "src"));
        const bytes = Buffer.from("{}\n");
        await writeFile(join(root, "package.json"), bytes, { mode: 0o644 });
        const refs = [reference("package.json", bytes), reference("src/main.ts", Buffer.from(""))];
        const facts = await qualifyAmbientInputs(root, refs);
        assert.ok(facts.absent.includes(".env.production.local"));
        await writeFile(join(root, ".env"), "PRIVATE_VALUE", { mode: 0o644 });
        await assert.rejects(qualifyAmbientInputs(root, refs), /ENTRY_AMBIENT/);
        await rm(join(root, ".env"));
        await writeFile(join(root, "src/tsconfig.json"), bytes, { mode: 0o644 });
        await assert.rejects(qualifyAmbientInputs(root, refs), /ENTRY_AMBIENT/);
    }));

test("metadata copies preserve original consumer Refs and detect missing extra changed or linked copies", async () =>
    fixture(async (root) => {
        const bytes = Buffer.from('{"kind":"test"}\n'),
            original = reference("input-evidence/entries-receipt.json", bytes);
        const destination = join(root, "metadata");
        const manifest = await sealMetadata(destination, [{ ref: original, bytes }]);
        assert.deepEqual(manifest.files[0].consumerRef, original);
        assert.notEqual(manifest.files[0].path, original.path);
        assert.deepEqual(await verifyMetadata(destination), manifest);
        const copy = join(destination, manifest.files[0].path);
        await writeFile(copy, "changed");
        await assert.rejects(verifyMetadata(destination), /ENTRY_METADATA/);
        await writeFile(copy, bytes);
        await writeFile(join(destination, "extra"), "x");
        await assert.rejects(verifyMetadata(destination), /ENTRY_METADATA/);
        await rm(join(destination, "extra"));
        await rm(copy);
        await assert.rejects(verifyMetadata(destination), /ENTRY_METADATA/);
        await symlink("missing", copy);
        await assert.rejects(verifyMetadata(destination), /ENTRY_METADATA/);
    }));

test("metadata rejects mismatched held bytes duplicate Refs and oversized JSON before collection", async () =>
    fixture(async (root) => {
        const bytes = Buffer.from("{}"),
            ref = reference("input-evidence/source.json", bytes);
        await assert.rejects(sealMetadata(join(root, "bad"), [{ ref, bytes: Buffer.from("[]") }]), /ENTRY_METADATA/);
        await assert.rejects(
            sealMetadata(join(root, "duplicate"), [
                { ref, bytes },
                { ref, bytes },
            ]),
            /ENTRY_METADATA/,
        );
        await assert.rejects(
            sealMetadata(join(root, "large"), [
                {
                    ref: reference("large.json", Buffer.alloc(4 * 1024 ** 2 + 1)),
                    bytes: Buffer.alloc(4 * 1024 ** 2 + 1),
                },
            ]),
            /ENTRY_METADATA/,
        );
    }));

test("a real child failure preserves the first error and records actual close before cleanup", async () =>
    fixture(async (root) => {
        const journal = { commands: [] };
        let final = false,
            cleaned = false;
        const result = await runEntryOperation({
            journal,
            produce: async (command) => {
                await command({
                    executable: process.execPath,
                    args: ["-e", 'process.stderr.write("expected child failure");process.exit(7)'],
                    cwd: root,
                    timeoutMs: 5000,
                });
                throw new Error("FIRST_BUILD_FAILURE");
            },
            verifyFinal: async () => {
                final = true;
            },
            cleanup: async () => {
                cleaned = true;
            },
        });
        assert.equal(result.status, "FAILED");
        assert.equal(result.error, "FIRST_BUILD_FAILURE");
        assert.equal(final, false);
        assert.equal(cleaned, true);
        assert.equal(journal.commands[0].observation.exit, 7);
        assert.equal(journal.commands[0].observation.closeConfirmed, true);
        assert.equal(journal.commands[0].stderr.toString(), "expected child failure");
    }));

test("callback remains provisional until final checks and cleanup finish", async () =>
    fixture(async (root) => {
        const journal = { commands: [] },
            order = [];
        const result = await runEntryOperation({
            journal,
            produce: async (command) => {
                await command({
                    executable: process.execPath,
                    args: ["-e", ""],
                    cwd: root,
                    timeoutMs: 5000,
                });
                order.push("callback");
                return "provisional";
            },
            verifyFinal: async () => {
                order.push("final");
                throw new Error("SOURCE_CHANGED");
            },
            cleanup: async () => {
                order.push("cleanup");
            },
        });
        assert.equal(result.status, "FAILED");
        assert.equal(result.error, "SOURCE_CHANGED");
        assert.deepEqual(order, ["callback", "final", "cleanup"]);
    }));

test("unknown close preserves owned scratch and never enters final scan or cleanup", async () =>
    fixture(async (root) => {
        const scratch = join(root, "scratch");
        await mkdir(scratch);
        await writeFile(join(scratch, "sentinel"), "held");
        const journal = { commands: [] };
        const result = await runEntryOperation({
            journal,
            produce: async (command) => {
                const closed = await command({
                    executable: process.execPath,
                    args: ["-e", ""],
                    cwd: root,
                    timeoutMs: 5000,
                });
                assert.equal(closed.closeConfirmed, true);
                const error = new Error("UNKNOWN_WRITER");
                error.cleanup = "INCOMPLETE";
                throw error;
            },
            verifyFinal: async () => {
                throw new Error("FORBIDDEN_SCAN");
            },
            cleanup: async () => {
                await rm(scratch, { recursive: true });
            },
        });
        assert.equal(result.status, "INCOMPLETE");
        assert.equal(result.error, "UNKNOWN_WRITER");
        assert.equal(await readFile(join(scratch, "sentinel"), "utf8"), "held");
    }));

test("successful real direct child settles before final verification and owned cleanup", async () =>
    fixture(async (root) => {
        const order = [],
            journal = { commands: [] };
        const result = await runEntryOperation({
            journal,
            produce: async (command) => {
                const observed = await command({
                    executable: process.execPath,
                    args: ["-e", 'process.stdout.write("held")'],
                    cwd: root,
                    timeoutMs: 5000,
                });
                assert.equal(observed.closeConfirmed, true);
                order.push("child");
            },
            verifyFinal: async () => {
                order.push("final");
            },
            cleanup: async () => {
                order.push("cleanup");
            },
        });
        assert.equal(result.status, "PASS");
        assert.deepEqual(order, ["child", "final", "cleanup"]);
        assert.equal(journal.commands[0].stdout.toString(), "held");
        assert.ok(journal.commands[0].started <= journal.commands[0].finished);
    }));

// Configuration extends are handled by the installed official TypeScript parser, and the test
// provides only tiny real configurations and checks that external or missing bindings are rejected;
// it does not copy the parser, exports algorithm, or producer fixture, nor treat these Linux controller
// assertions as Mac build evidence.
test("real TypeScript config tooling rejects unbound or external extends", async () =>
    fixture(async (root) => {
        const { qualifyTypeScriptConfigs } = await import("../../.github/scripts/runtime-entries.mjs");
        const ts = (await import("../node_modules/typescript/lib/typescript.js")).default;
        const base = Buffer.from('{"compilerOptions":{"strict":true}}'),
            config = Buffer.from('{"extends":"./base.json","files":[]}');
        await writeFile(join(root, "base.json"), base);
        await writeFile(join(root, "tsconfig.json"), config);
        const refs = [reference("base.json", base), reference("tsconfig.json", config)];
        const result = qualifyTypeScriptConfigs(root, refs, ts);
        assert.ok(result.reads.some((v) => v.path === "base.json"));
        assert.throws(() => qualifyTypeScriptConfigs(root, refs.slice(1), ts), /ENTRY_CONFIG/);
        const external = Buffer.from('{"extends":"/etc/hosts","files":[]}');
        await writeFile(join(root, "tsconfig.json"), external);
        assert.throws(() => qualifyTypeScriptConfigs(root, [reference("tsconfig.json", external)], ts), /ENTRY_CONFIG/);
    }));

test("clean launch rejects ambient injection and pins production mode before loader registration", async () => {
    const { checkCleanEnvironment } = await import("../../.github/scripts/runtime-entries.mjs");
    const env = {
        PATH: "/usr/bin:/bin",
        HOME: "/tmp/home",
        NODE_ENV: "production",
        NODE_DISABLE_COMPILE_CACHE: "1",
        TMPDIR: "/tmp/owned",
    };
    assert.equal(checkCleanEnvironment(env).nodeEnv, "production");
    for (const patch of [
        { VITE_SECRET: "hidden" },
        { NODE_OPTIONS: "--import=hidden" },
        { TSX_TSCONFIG_PATH: "hidden" },
        { NODE_ENV: "development" },
        { TOKEN: "hidden" },
    ])
        assert.throws(() => checkCleanEnvironment({ ...env, ...patch }), /ENTRY_ENVIRONMENT/);
});

// Controlled startup discards only the approved exact own key, and the accessor deliberately
// throws to prove the value is neither read nor copied; a repeated call can report only whether it is
// currently discarded, without describing simulated host facts as a local Darwin run or inferring
// underlying framework or subprocess state.
test("eligible Mac startup discards the exact own key without reading its value and is idempotent", async () => {
    const { qualifyEntryStartup, checkCleanEnvironment } = await import("../../.github/scripts/runtime-entries.mjs");
    const env = macStartupEnvironment();
    let reads = 0;
    Object.defineProperty(env, "__CF_USER_TEXT_ENCODING", {
        configurable: true,
        enumerable: true,
        get() {
            reads++;
            throw new Error("SYNTHETIC_VALUE_MUST_NOT_APPEAR");
        },
    });
    assert.throws(() => checkCleanEnvironment(env), /ENTRY_ENVIRONMENT/);
    const first = qualifyEntryStartup(env, macStartupHost);
    assert.equal(Object.hasOwn(env, "__CF_USER_TEXT_ENCODING"), false);
    assert.equal(reads, 0);
    assert.equal(first.macTextEncodingDiscarded, true);
    assert.equal(first.qualification.nodeEnv, "production");
    assert.deepEqual(first.admission, admitted);
    assert.equal(qualifyEntryStartup(env, macStartupHost).macTextEncodingDiscarded, false);
    assert.equal(reads, 0);
    const intel = { ...macStartupEnvironment(), EXPECTED_ARCH: "x64", __CF_USER_TEXT_ENCODING: "hidden" };
    assert.equal(qualifyEntryStartup(intel, { ...macStartupHost, arch: "x64" }).macTextEncodingDiscarded, true);
    assert.equal(Object.hasOwn(intel, "__CF_USER_TEXT_ENCODING"), false);
});

test("Mac startup refuses every ineligible invocation before mutating the metadata key", async () => {
    const { qualifyEntryStartup } = await import("../../.github/scripts/runtime-entries.mjs");
    for (const [environment, host] of [
        [{ CI: "false" }, {}],
        [{ CI: undefined }, {}],
        [{ GITHUB_EVENT_NAME: "push" }, {}],
        [{ ENTRY_PURPOSE: "assets" }, {}],
        [{ MANUAL_SOURCE: "a".repeat(7) }, {}],
        [{ GITHUB_SHA: "b".repeat(40) }, {}],
        [{ EXPECTED_ARCH: "x64" }, {}],
        [{}, { platform: "linux" }],
        [{}, { platform: "win32" }],
        [{}, { arch: "ia32" }],
        [{}, { release: "23.0.0" }],
        [{}, { nodeVersion: "v24.1.0" }],
        [{}, { electron: "40.0.0" }],
        [{}, { argumentCount: 3 }],
    ]) {
        const env = { ...macStartupEnvironment(), ...environment };
        let reads = 0;
        Object.defineProperty(env, "__CF_USER_TEXT_ENCODING", {
            configurable: true,
            enumerable: true,
            get() {
                reads++;
                throw new Error("SYNTHETIC_VALUE_MUST_NOT_APPEAR");
            },
        });
        assert.throws(() => qualifyEntryStartup(env, { ...macStartupHost, ...host }), /ENTRY_(ADMISSION|ENVIRONMENT)/);
        assert.equal(Object.hasOwn(env, "__CF_USER_TEXT_ENCODING"), true);
        assert.equal(reads, 0);
    }
});

test("authorized cleanup still applies the unchanged strict names and fixed flags", async () => {
    const { qualifyEntryStartup } = await import("../../.github/scripts/runtime-entries.mjs");
    for (const patch of [
        { __CF_USER_TEXT_ENCODING_EXTRA: "hidden" },
        { __CF_OTHER: "hidden" },
        { TOKEN: "hidden" },
        { NODE_OPTIONS: "--import=hidden" },
        { DYLD_INSERT_LIBRARIES: "hidden" },
        { VITE_SECRET: "hidden" },
        { npm_config_prefix: "hidden" },
        { NODE_ENV: "development" },
        { NODE_ENV: undefined },
        { NODE_DISABLE_COMPILE_CACHE: "0" },
        { NODE_DISABLE_COMPILE_CACHE: undefined },
    ]) {
        const env = { ...macStartupEnvironment(), __CF_USER_TEXT_ENCODING: "hidden", ...patch };
        assert.throws(() => qualifyEntryStartup(env, macStartupHost), /ENTRY_ENVIRONMENT/);
        assert.equal(Object.hasOwn(env, "__CF_USER_TEXT_ENCODING"), false);
        for (const [key, value] of Object.entries(patch)) assert.equal(env[key], value);
    }
});

test("ineligible startup keeps original environment diagnostics before admission rejection", async () => {
    const { qualifyEntryStartup } = await import("../../.github/scripts/runtime-entries.mjs");
    for (const platform of ["darwin", "linux", "win32"]) {
        const env = {
            NODE_ENV: "production",
            NODE_DISABLE_COMPILE_CACHE: "1",
            VITE_SECRET: "SYNTHETIC_VALUE_MUST_NOT_APPEAR",
            __CF_USER_TEXT_ENCODING: "SYNTHETIC_VALUE_MUST_NOT_APPEAR",
        };
        assert.throws(
            () => qualifyEntryStartup(env, { ...macStartupHost, platform }),
            (error) => {
                assert.equal(error.message, "ENTRY_ENVIRONMENT");
                assert.deepEqual(error.diagnostic, {
                    phase: "INITIAL",
                    unexpectedNamePresent: true,
                    productionModeMatch: true,
                    compileCacheDisabled: true,
                    unexpectedNameCount: 2,
                    unexpectedNames: ["VITE_SECRET", "__CF_USER_TEXT_ENCODING"],
                });
                return true;
            },
        );
        assert.equal(Object.hasOwn(env, "__CF_USER_TEXT_ENCODING"), true);
        delete env.VITE_SECRET;
        delete env.__CF_USER_TEXT_ENCODING;
        assert.throws(() => qualifyEntryStartup(env, { ...macStartupHost, platform }), /ENTRY_ADMISSION/);
    }
});

// Non-deletable, throw-on-delete, and synchronous reinjection use property descriptors and proxies
// to present real JavaScript failure semantics; fixed diagnostics must not propagate exception text,
// and each sample allows only one delete attempt so repeated cleaning cannot mask a persistently
// changing environment.
test("metadata deletion failure and observed reinjection fail closed with value-free diagnostics", async () => {
    const { qualifyEntryStartup } = await import("../../.github/scripts/runtime-entries.mjs");
    for (const mode of ["locked", "throw", "reinject"]) {
        const target = macStartupEnvironment();
        Object.defineProperty(target, "__CF_USER_TEXT_ENCODING", {
            configurable: mode !== "locked",
            enumerable: true,
            get() {
                throw new Error("SYNTHETIC_VALUE_MUST_NOT_APPEAR");
            },
        });
        let attempts = 0;
        const env = new Proxy(target, {
            deleteProperty(object, key) {
                attempts++;
                assert.equal(key, "__CF_USER_TEXT_ENCODING");
                if (mode === "throw") throw new Error("SYNTHETIC_VALUE_MUST_NOT_APPEAR");
                if (mode === "reinject") {
                    const descriptor = Object.getOwnPropertyDescriptor(object, key);
                    Reflect.deleteProperty(object, key);
                    Object.defineProperty(object, key, descriptor);
                    return true;
                }
                return Reflect.deleteProperty(object, key);
            },
        });
        assert.throws(
            () => qualifyEntryStartup(env, macStartupHost),
            (error) => {
                assert.equal(error.message, "ENTRY_ENVIRONMENT");
                assert.deepEqual(error.diagnostic, { phase: "MAC_METADATA", invariant: "ABSENCE_UNCONFIRMED" });
                assert.ok(!error.serializedDiagnostic.includes("SYNTHETIC_VALUE_MUST_NOT_APPEAR"));
                assert.equal(error.cause, undefined);
                return true;
            },
        );
        assert.equal(attempts, 1);
    }
});

test("cleanup leaves inherited metadata untouched and the strict predicate itself remains strict", async () => {
    const { qualifyEntryStartup, checkCleanEnvironment } = await import("../../.github/scripts/runtime-entries.mjs");
    const inherited = { __CF_USER_TEXT_ENCODING: "hidden" };
    const env = Object.assign(Object.create(inherited), macStartupEnvironment());
    assert.equal(qualifyEntryStartup(env, macStartupHost).macTextEncodingDiscarded, false);
    assert.equal(Object.hasOwn(inherited, "__CF_USER_TEXT_ENCODING"), true);
    assert.throws(
        () => checkCleanEnvironment({ ...macStartupEnvironment(), __CF_USER_TEXT_ENCODING: "hidden" }),
        /ENTRY_ENVIRONMENT/,
    );
});

// After the independent process sanitizes its real environment for simulated eligibility, it starts
// a real direct child process through the existing command manager; non-ASCII bytes must be fully
// preserved, Linux separately checks the key was not inherited, and Darwin records only child-process
// facts because the OS may independently recreate the key in the child.
test("sanitized process environment reaches the real child manager while preserving UTF-8 bytes", async () =>
    fixture(async (root) => {
        const helper = new URL("../../.github/scripts/runtime-entries.mjs", import.meta.url).href;
        const childProgram = `
            process.stdout.write(JSON.stringify({
                present: Object.hasOwn(process.env, "__CF_USER_TEXT_ENCODING"),
                text: "中文 café Ω 😀",
                platform: process.platform,
            }));
        `;
        const program = `
            const { qualifyEntryStartup, runEntryOperation } = await import(${JSON.stringify(helper)});
            const startup = qualifyEntryStartup(process.env, ${JSON.stringify(macStartupHost)});
            if (Object.hasOwn(process.env, "__CF_USER_TEXT_ENCODING")) throw new Error("KEY_RETAINED");
            const journal = { commands: [] };
            const result = await runEntryOperation({
                journal,
                produce: (command) => command({
                    executable: process.execPath,
                    args: ["-e", ${JSON.stringify(childProgram)}],
                    cwd: process.cwd(),
                    timeoutMs: 5000,
                }),
                verifyFinal: async () => {},
                cleanup: async () => {},
            });
            if (result.status !== "PASS") throw new Error("CHILD_FAILED");
            process.stdout.write(JSON.stringify({
                discarded: startup.macTextEncodingDiscarded,
                child: JSON.parse(journal.commands[0].stdout.toString("utf8")),
                closed: journal.commands[0].observation.closeConfirmed,
            }));
        `;
        const result = await runBoundedAssetCli({
            executable: "/usr/bin/env",
            args: [
                "-i",
                ...Object.entries(macStartupEnvironment()).map(([key, value]) => `${key}=${value}`),
                "__CF_USER_TEXT_ENCODING=SYNTHETIC_VALUE_MUST_NOT_APPEAR",
                process.execPath,
                "--input-type=module",
                "-e",
                program,
            ],
            cwd: root,
            timeoutMs: 10000,
        });
        assert.equal(result.exit, 0);
        assert.equal(result.closeConfirmed, true);
        assert.equal(result.stderr.length, 0);
        const facts = JSON.parse(result.stdout.toString("utf8"));
        assert.equal(facts.discarded, true);
        assert.equal(facts.closed, true);
        assert.equal(facts.child.text, "中文 café Ω 😀");
        assert.equal(facts.child.platform, process.platform);
        assert.equal(typeof facts.child.present, "boolean");
        if (process.platform !== "darwin") assert.equal(facts.child.present, false);
        assert.deepEqual(await readdir(root), []);
    }));

// This case makes the production callback deliberately ignore a real nonzero exit, and the
// controller must still reject the final success from the observation it already holds; the regression
// protects the phase composition boundary, and a failed direct child process must not be overwritten
// by a later ordinary callback return value.
test("ignored real child failure cannot reach final verification or PASS", async () =>
    fixture(async (root) => {
        let final = false,
            cleaned = false;
        const result = await runEntryOperation({
            journal: { commands: [] },
            produce: async (command) => {
                await command({
                    executable: process.execPath,
                    args: ["-e", "process.exit(9)"],
                    cwd: root,
                    timeoutMs: 5000,
                });
            },
            verifyFinal: async () => {
                final = true;
            },
            cleanup: async () => {
                cleaned = true;
            },
        });
        assert.equal(result.status, "FAILED");
        assert.equal(final, false);
        assert.equal(cleaned, true);
    }));

// The real CLI entry must stop on Linux before creating an exclusive root or triggering
// installation, and the test observes exit and directory through a real subprocess with a cleared
// environment; this verifies the native gate is actually wired into the main function but claims no
// Mac project build success evidence.
test("actual CLI refuses Linux before any source access installation or scratch creation", async () =>
    fixture(async (root) => {
        if (process.platform === "darwin") return;
        const helper = fileURLToPath(new URL("../../.github/scripts/runtime-entries.mjs", import.meta.url));
        const result = await runBoundedAssetCli({
            executable: "/usr/bin/env",
            args: [
                "-i",
                `PATH=${process.env.PATH}`,
                "NODE_ENV=production",
                "NODE_DISABLE_COMPILE_CACHE=1",
                "CI=true",
                "GITHUB_EVENT_NAME=workflow_dispatch",
                "ENTRY_PURPOSE=entry-inputs",
                `GITHUB_SHA=${"a".repeat(40)}`,
                `MANUAL_SOURCE=${"a".repeat(40)}`,
                `EXPECTED_ARCH=${process.arch}`,
                process.execPath,
                helper,
            ],
            cwd: root,
            timeoutMs: 5000,
        });
        assert.equal(result.exit, 1);
        assert.equal(result.closeConfirmed, true);
        assert.match(result.stderr.toString(), /ENTRY_ADMISSION/);
        assert.deepEqual(await readdir(root), []);
    }));

// Initial environment rejection must state only the failing predicate and finite key names, and must
// not smuggle values of unknown origin into errors or logs; these samples pass directly through the
// current real gate, and when diagnostics are missing it should retain the original rejection and let
// the assertion fail rather than inventing the actual environment of a Darwin process.
test("initial environment diagnostic separates unknown names and both fixed flags", async () => {
    const { checkCleanEnvironment } = await import("../../.github/scripts/runtime-entries.mjs");
    const valid = { NODE_ENV: "production", NODE_DISABLE_COMPILE_CACHE: "1" };
    const reject = (env) => {
        try {
            checkCleanEnvironment(env);
            assert.fail("Expected environment rejection");
        } catch (error) {
            assert.equal(error.message, "ENTRY_ENVIRONMENT");
            return error;
        }
    };
    assert.deepEqual(reject({ ...valid, VITE_SECRET: "SYNTHETIC_VALUE_MUST_NOT_APPEAR" }).diagnostic, {
        phase: "INITIAL",
        unexpectedNamePresent: true,
        productionModeMatch: true,
        compileCacheDisabled: true,
        unexpectedNameCount: 1,
        unexpectedNames: ["VITE_SECRET"],
    });
    for (const [key, value, productionModeMatch, compileCacheDisabled] of [
        ["NODE_ENV", "development", false, true],
        ["NODE_ENV", undefined, false, true],
        ["NODE_DISABLE_COMPILE_CACHE", "0", true, false],
        ["NODE_DISABLE_COMPILE_CACHE", undefined, true, false],
    ]) {
        assert.deepEqual(reject({ ...valid, [key]: value }).diagnostic, {
            phase: "INITIAL",
            unexpectedNamePresent: false,
            productionModeMatch,
            compileCacheDisabled,
            unexpectedNameCount: 0,
            unexpectedNames: [],
        });
    }
});

test("environment diagnostic sanitizes empty malicious and overlong key names without values", async () => {
    const { checkCleanEnvironment } = await import("../../.github/scripts/runtime-entries.mjs");
    const sentinel = "SYNTHETIC_VALUE_MUST_NOT_APPEAR";
    const env = {
        NODE_ENV: "production",
        NODE_DISABLE_COMPILE_CACHE: "1",
        "": sentinel,
        "BAD\nKEY": sentinel,
        非ASCII: sentinel,
        ["A".repeat(200)]: sentinel,
    };
    assert.throws(
        () => checkCleanEnvironment(env),
        (error) => {
            assert.equal(error.message, "ENTRY_ENVIRONMENT");
            const value = error.diagnostic;
            assert.ok(value);
            assert.equal(value.unexpectedNameCount, 4);
            assert.equal(value.unexpectedNamePresent, true);
            assert.deepEqual(
                value.unexpectedNames,
                [
                    "A".repeat(96),
                    "INVALID_ENVIRONMENT_NAME",
                    "INVALID_ENVIRONMENT_NAME",
                    "INVALID_ENVIRONMENT_NAME",
                ].sort(),
            );
            const serialized = JSON.stringify(value);
            assert.ok(Buffer.byteLength(serialized) <= 4096);
            assert.ok(!serialized.includes(sentinel));
            assert.ok(value.unexpectedNames.every((name) => /^[A-Za-z_][A-Za-z0-9_]{0,95}$/.test(name)));
            return true;
        },
    );
});

test("environment diagnostic limits output to sixteen sorted names and four KiB", async () => {
    const { checkCleanEnvironment } = await import("../../.github/scripts/runtime-entries.mjs");
    const keys = Array.from(
        { length: 80 },
        (_, index) => `UNKNOWN_${String(index).padStart(3, "0")}_${"Z".repeat(150)}`,
    ).reverse();
    const env = {
        NODE_ENV: "production",
        NODE_DISABLE_COMPILE_CACHE: "1",
        ...Object.fromEntries(keys.map((key) => [key, "SYNTHETIC_VALUE_MUST_NOT_APPEAR"])),
    };
    assert.throws(
        () => checkCleanEnvironment(env),
        (error) => {
            assert.equal(error.message, "ENTRY_ENVIRONMENT");
            assert.ok(error.diagnostic);
            assert.equal(error.diagnostic.unexpectedNameCount, 80);
            assert.deepEqual(
                error.diagnostic.unexpectedNames,
                [...keys]
                    .sort()
                    .slice(0, 16)
                    .map((key) => key.slice(0, 96)),
            );
            assert.ok(Buffer.byteLength(JSON.stringify(error.diagnostic)) <= 4096);
            assert.ok(!JSON.stringify(error.diagnostic).includes("SYNTHETIC_VALUE_MUST_NOT_APPEAR"));
            return true;
        },
    );
});

// The expected mapping for the post-admission gate comes from the same fixed exclusive root, and
// changing each key wrongly must still be rejected while exposing only a fixed label; the test also
// checks that a valid sample produces no return noise, avoiding relaxed comparison or output paths
// that mask the missing location facts of this first native rejection.
test("owned environment diagnostic identifies each original finite invariant only", async () => {
    const { checkOwnedEnvironment } = await import("../../.github/scripts/runtime-entries.mjs");
    assert.equal(typeof checkOwnedEnvironment, "function");
    const root = "/SYNTHETIC_OWNED_PATH_MUST_NOT_APPEAR";
    const env = {
        TMPDIR: join(root, "tmp"),
        TSX_TMPDIR: join(root, "tmp"),
        XDG_CACHE_HOME: join(root, "toolcache"),
        npm_config_userconfig: join(root, "user.npmrc"),
        npm_config_globalconfig: join(root, "global.npmrc"),
        npm_config_cache: join(root, "npm-cache"),
        npm_config_registry: "https://registry.npmjs.org/",
        ELECTRON_SKIP_BINARY_DOWNLOAD: "1",
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    };
    assert.equal(checkOwnedEnvironment(env, root), undefined);
    for (const key of Object.keys(env))
        assert.throws(
            () => checkOwnedEnvironment({ ...env, [key]: "SYNTHETIC_VALUE_MUST_NOT_APPEAR" }, root),
            (error) => {
                assert.equal(error.message, "ENTRY_ENVIRONMENT");
                assert.deepEqual(error.diagnostic, { phase: "OWNED_PATHS", invariant: key });
                const serialized = JSON.stringify(error.diagnostic);
                assert.ok(!serialized.includes(root));
                assert.ok(!serialized.includes("SYNTHETIC_VALUE_MUST_NOT_APPEAR"));
                assert.ok(!serialized.includes("https://"));
                return true;
            },
        );
});

// Failure output is captured from a real Node subprocess rather than replacing the global console,
// and an unknown key's value exists only in synthetic startup arguments; the entry must return the
// existing exit code one before any native admission or directory operation and emit a parseable,
// bounded English diagnostic that does not contain the value.
test("actual CLI environment diagnostic preserves exit one and never prints the synthetic value", async () =>
    fixture(async (root) => {
        const helper = fileURLToPath(new URL("../../.github/scripts/runtime-entries.mjs", import.meta.url)),
            sentinel = "SYNTHETIC_VALUE_MUST_NOT_APPEAR";
        const result = await runBoundedAssetCli({
            executable: "/usr/bin/env",
            args: [
                "-i",
                `PATH=${process.env.PATH}`,
                "NODE_ENV=production",
                "NODE_DISABLE_COMPILE_CACHE=1",
                `VITE_SECRET=${sentinel}`,
                process.execPath,
                helper,
            ],
            cwd: root,
            timeoutMs: 5000,
        });
        assert.equal(result.exit, 1);
        assert.equal(result.closeConfirmed, true);
        assert.equal(result.stdout.length, 0);
        const output = result.stderr.toString();
        assert.ok(Buffer.byteLength(output) <= 4096);
        assert.ok(!output.includes(sentinel));
        assert.match(output, /Entry CI failed: ENTRY_ENVIRONMENT/);
        const line = output.split("\n").find((value) => value.startsWith("Entry environment rejection: "));
        assert.ok(line);
        const diagnostic = JSON.parse(line.slice("Entry environment rejection: ".length));
        assert.equal(diagnostic.phase, "INITIAL");
        assert.ok(diagnostic.unexpectedNames.includes("VITE_SECRET"));
        assert.deepEqual(await readdir(root), []);
    }));
