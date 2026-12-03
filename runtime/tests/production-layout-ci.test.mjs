import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { runBoundedAssetCli } from "../scripts/runtime-assets-ci-process.mjs";
import { bindPinnedPnpm, classifyCommandResult, collectLayoutMetadata } from "../scripts/runtime-dependency-layout.mjs";
import { runStages } from "../../.github/scripts/production-layout.mjs";

// These tests use only small files created by the test and real host subprocesses, verifying
// fail-closed behavior and physical facts of the production layout caller, and do not treat miniature
// fixtures as acceptance results for real pnpm, the native SDK, or the target Runtime.
const fixture = async (body) => {
    const base = await mkdtemp(join(tmpdir(), "veriq-layout-test-"));
    try {
        const root = join(base, "source"),
            evidenceDir = join(base, "evidence");
        await mkdir(root);
        return await body({ base, root, evidenceDir });
    } finally {
        await rm(base, { recursive: true, force: true });
    }
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const nodeStage = (name, script, timeoutMs = 2000) => ({
    name,
    timeoutMs,
    run: (command) => command(process.execPath, ["-e", script], process.cwd()),
});

// A real exit zero may still carry truncation or unknown closure, and the caller must check these
// orthogonal facts one by one; manually flipping a single field of a real result verifies only the
// classification predicate and does not replace behavior tests of the existing process manager.
test("classifies actual children and every success predicate", async () => {
    const result = await runBoundedAssetCli({
        executable: process.execPath,
        args: ["-e", "process.exit(0)"],
        cwd: process.cwd(),
        timeoutMs: 2000,
    });
    assert.equal(classifyCommandResult(result), "PASS");
    for (const change of [
        { exit: 1 },
        { truncated: true },
        { timedOut: true },
        { closeConfirmed: false },
        { admitted: false },
        { signal: "SIGTERM" },
        { error: "ENOENT" },
    ]) {
        assert.equal(classifyCommandResult({ ...result, ...change }), "FAIL");
    }
    const absent = await runBoundedAssetCli({
        executable: "/no-such-veriq-layout-cli",
        args: [],
        cwd: process.cwd(),
        timeoutMs: 100,
    });
    assert.equal(classifyCommandResult(absent), "FAIL");
});

// After each failure stage the not-yet-run status must be retained, and real exit, pipe overflow,
// and deadline facts must be captured; if the second stage is wrongly executed it produces a clear
// assertion failure and cannot sneak through with a fabricated business response.
for (const [label, script, timeoutMs] of [
    ["exit", "process.exit(7)", 2000],
    ["stdout overflow", "process.stdout.write(Buffer.alloc(70000));", 2000],
    ["timeout", "setInterval(() => {}, 1000)", 40],
]) {
    test(`failed ${label} leaves later stage NOT_RUN`, async () => {
        const journal = await runStages({
            stages: [nodeStage("first", script, timeoutMs), nodeStage("later", "process.exit(0)")],
            deadlineMs: Date.now() + 10000,
        });
        assert.deepEqual(
            journal.map((entry) => entry.status),
            ["FAIL", "NOT_RUN"],
        );
        assert.equal(journal[0].commands.length, 1);
        assert.equal(classifyCommandResult(journal[0].commands[0].result), "FAIL");
    });
}

// The complete original manifest must be preserved byte for byte, and nested packages with the
// same name and version have different roots and file ownership; every output reference is checked for
// actual length and digest, preventing a successful result from leaving only an unreviewable
// in-memory summary or an omitted manifest.
test("keeps nested duplicate instances, original manifests, ownership and complete references", () =>
    fixture(async ({ root, evidenceDir }) => {
        const outer = join(root, "node_modules/pkg"),
            inner = join(outer, "node_modules/pkg");
        await mkdir(inner, { recursive: true });
        const manifest =
            '{\n "name":"pkg", "version":"1.0.0", "dependencies":{"x":"*"}, "custom":{"preserved":true}, "bin":{"pkg' +
            '":"own.js"}\n}\n';
        for (const location of [outer, inner]) {
            await writeFile(join(location, "package.json"), manifest);
            await writeFile(join(location, "own.js"), "export default 1;\n");
        }
        const result = await collectLayoutMetadata({ root, evidenceDir, workspaceRoots: [] });
        assert.equal(result.schemaVersion, 1);
        assert.equal(result.totals.instances, 2);
        const records = [];
        for (const ref of result.artifacts) {
            const bytes = await readFile(join(evidenceDir, ref.path));
            assert.equal(bytes.length, ref.bytes);
            assert.equal(digest(bytes), ref.sha256);
            if (ref.kind === "inventory") records.push(...JSON.parse(bytes));
            if (ref.kind === "manifest") assert.equal(bytes.toString(), manifest);
        }
        const packages = records.filter((entry) => entry.kind === "package");
        assert.deepEqual(packages.map((entry) => entry.path).sort(), [
            "node_modules/pkg",
            "node_modules/pkg/node_modules/pkg",
        ]);
        const own = records.filter((entry) => entry.kind === "file" && entry.path.endsWith("own.js"));
        assert.deepEqual(own.map((entry) => entry.owner).sort(), packages.map((entry) => entry.path).sort());
        assert.equal(records.filter((entry) => entry.kind === "bin").length, 2);
    }));

// An invalid manifest is deliberately placed at the external target, so if the observer
// dereferences a directory or file link it reads poisoned bytes and fails incorrectly; a qualified
// result retains only the raw link and lexical endpoint and does not claim the target content or that
// production dependency edges are closed.
test("does not follow poisoned links and maps workspace endpoints lexically", () =>
    fixture(async ({ base, root, evidenceDir }) => {
        const outside = join(base, "outside"),
            workspace = join(root, "packages/local");
        await mkdir(outside);
        await mkdir(workspace, { recursive: true });
        await writeFile(join(outside, "package.json"), "poison");
        await writeFile(join(workspace, "package.json"), '{"name":"local"}');
        await mkdir(join(root, "node_modules"));
        await symlink(outside, join(root, "node_modules/poison"));
        await symlink("../packages/local", join(root, "node_modules/local"));
        await symlink(join(outside, "package.json"), join(root, "alias.json"));
        const result = await collectLayoutMetadata({
            root,
            evidenceDir,
            workspaceRoots: [{ path: "packages/local", sourcePath: "packages/local" }],
        });
        const records = (
            await Promise.all(
                result.artifacts
                    .filter((ref) => ref.kind === "inventory")
                    .map(async (ref) => JSON.parse(await readFile(join(evidenceDir, ref.path), "utf8"))),
            )
        ).flat();
        assert.equal(result.totals.links, 3);
        assert.equal(records.find((entry) => entry.path === "node_modules/local").workspaceSource, "packages/local");
        assert.equal(records.find((entry) => entry.path === "node_modules/poison").workspaceSource, null);
    }));

// Production limits may only be reduced in tests, and any illegal manifest, count, path, or content
// overflow must throw rather than truncate into success; the test also verifies that unknown options
// and oversized limits do not quietly disable default protections.
for (const [label, setup, limits] of [
    ["malformed manifest", async (root) => writeFile(join(root, "package.json"), "{"), {}],
    [
        "oversized manifest",
        async (root) => writeFile(join(root, "package.json"), '{"name":"too-long"}'),
        { manifestBytes: 8 },
    ],
    ["members", async (root) => writeFile(join(root, "a"), "x"), { members: 0 }],
    ["content", async (root) => writeFile(join(root, "a"), "abcd"), { contentBytes: 3 }],
    ["path", async (root) => writeFile(join(root, "long-name"), "x"), { pathBytes: 3 }],
    ["instances", async (root) => writeFile(join(root, "package.json"), "{}"), { instances: 0 }],
    ["links", async (root) => symlink("missing", join(root, "link")), { links: 0 }],
    ["metadata", async (root) => writeFile(join(root, "a"), "x"), { metadataBytes: 1 }],
    ["enlarged limit", async () => {}, { members: 40001 }],
    ["unknown limit", async () => {}, { anything: 1 }],
]) {
    test(`rejects ${label}`, () =>
        fixture(async ({ root, evidenceDir }) => {
            await setup(root);
            await assert.rejects(collectLayoutMetadata({ root, evidenceDir, workspaceRoots: [], limits }));
        }));
}

// Module import must have no command, directory, or journal side effects, and the subprocess
// imports the real module in an empty directory and outputs only directory entries; this catches
// accidental top-level production entries without performing network fetches, pnpm installs, or a
// real workflow.
test("import is inert in an empty working directory", () =>
    fixture(async ({ root }) => {
        const target = pathToFileURL(join(import.meta.dirname, "../scripts/runtime-dependency-layout.mjs")).href;
        const result = await runBoundedAssetCli({
            executable: process.execPath,
            args: [
                "--input-type=module",
                "-e",
                `await import(${JSON.stringify(target)}` +
                    `); const fs = await import('node:fs/promises'); console.log(JSON.stringify(await fs.readdir('.` +
                    `')));`,
            ],
            cwd: root,
            timeoutMs: 2000,
        });
        assert.equal(classifyCommandResult(result), "PASS");
        assert.deepEqual(JSON.parse(result.stdout), []);
        assert.deepEqual(await readdir(root), []);
    }));

// Stderr overflow does not actively kill the subprocess, so a real zero exit can still carry
// truncation facts; this case directly covers a combination the caller once easily missed and
// confirms that a stage cannot admit subsequent observation execution merely because of exit zero.
test("actual exit zero with truncated stderr still blocks later stages", async () => {
    const journal = await runStages({
        stages: [
            nodeStage("overflow", "process.stderr.write(Buffer.alloc(4 * 1024 ** 2 + 4096))"),
            nodeStage("observe", "process.exit(0)"),
        ],
        deadlineMs: Date.now() + 10000,
    });
    assert.equal(journal[0].commands[0].result.exit, 0);
    assert.equal(journal[0].commands[0].result.truncated, true);
    assert.deepEqual(
        journal.map((entry) => entry.status),
        ["FAIL", "NOT_RUN"],
    );
});

// Both the start and end events of a successful pipeline should be persistable, and no new
// command is admitted after the deadline; two real calls together verify that the journal is not
// after-the-fact guessing and that the overall deadline cannot be extended by restarting the timer at
// each stage.
test("journals actual transitions and refuses expired overall admission", async () => {
    const events = [];
    const success = await runStages({
        stages: [nodeStage("one", "process.exit(0)"), nodeStage("two", "process.exit(0)")],
        deadlineMs: Date.now() + 10000,
        onUpdate: async (entries) => events.push(entries.map((entry) => entry.status)),
    });
    assert.deepEqual(
        success.map((entry) => entry.status),
        ["PASS", "PASS"],
    );
    assert.deepEqual(events[0], ["STARTED", "NOT_RUN"]);
    assert.deepEqual(events.at(-1), ["PASS", "PASS"]);
    const expired = await runStages({
        stages: [nodeStage("one", "process.exit(0)"), nodeStage("two", "process.exit(0)")],
        deadlineMs: Date.now() - 1,
    });
    assert.equal(expired[0].commands.length, 0);
    assert.deepEqual(
        expired.map((entry) => entry.status),
        ["FAIL", "NOT_RUN"],
    );
});

// Reducing the single-chunk JSON budget forces regular-file facts to split into multiple chunks,
// and the complete file path set must still all be present; each chunk parses independently and its
// digest is verified, proving chunking is not another form of truncation that silently drops tail
// members.
test("chunks inventories without omissions under a reduced JSON budget", () =>
    fixture(async ({ root, evidenceDir }) => {
        for (let index = 0; index < 16; index++) await writeFile(join(root, `file-${index}`), "body");
        const result = await collectLayoutMetadata({
            root,
            evidenceDir,
            workspaceRoots: [],
            limits: { jsonBytes: 512 },
        });
        assert.ok(result.artifacts.length > 1);
        const records = [];
        for (const ref of result.artifacts) {
            const bytes = await readFile(join(evidenceDir, ref.path));
            assert.ok(bytes.length <= 512);
            assert.equal(digest(bytes), ref.sha256);
            records.push(...JSON.parse(bytes));
        }
        assert.equal(records.filter((entry) => entry.kind === "file").length, 16);
        assert.equal(new Set(records.filter((entry) => entry.kind === "file").map((entry) => entry.path)).size, 16);
    }));

// Workspace endpoints do not accept out-of-root or non-canonical paths, and a package entry
// manifest cannot be read from outside through a link; failure occurs before content dereference,
// and overlapping input and evidence roots are likewise rejected, preventing new output from being
// treated again as an observed source member.
test("rejects linked package manifests and invalid workspace boundaries", () =>
    fixture(async ({ base, root, evidenceDir }) => {
        await assert.rejects(
            collectLayoutMetadata({
                root,
                evidenceDir,
                workspaceRoots: [{ path: "../outside", sourcePath: "outside" }],
            }),
        );
        await assert.rejects(
            collectLayoutMetadata({
                root,
                evidenceDir: join(root, "evidence"),
                workspaceRoots: [],
            }),
        );
        const body = join(base, "manifest.json");
        await writeFile(body, '{"name":"external"}');
        await symlink(body, join(root, "package.json"));
        await assert.rejects(collectLayoutMetadata({ root, evidenceDir, workspaceRoots: [] }));
    }));

// The unknown-close fixture first has the process actually holding the pipes send a nonce and
// identity confirmation, then lets the direct child exit zero; the controller may judge the closure
// fact only after capturing the same READY, and startup that does not meet the condition fails
// explicitly, so an arbitrarily short deadline cannot be treated as proof that inherited pipes were
// established.
const inheritedPipeFixture = async (delayMs) => {
    const root = await mkdtemp(join(tmpdir(), "veriq-layout-pipe-")),
        nonce = randomUUID();
    const readyPath = join(root, "ready.json"),
        releasePath = join(root, "release.json"),
        donePath = join(root, "done.json"),
        errorPath = join(root, "error.json");
    // All three handshake markers are first fully written to a same-directory temporary file and then
    // renamed for publication, so a reader sees either a missing file or complete JSON; this prevents
    // the release creation and write window from being misjudged as a parse failure by the inheritor,
    // while retaining a real exception file without swallowing cleanup errors.
    const inheritor =
        `
        const fs = require("node:fs");
        const publish = (path, value) => { fs.writeFileSync(path + ".tmp", JSON.stringify(value)); fs.renameSync(pat` +
        `h + ".tmp", path); };
        process.once("uncaughtException", (error) => {
            publish(${JSON.stringify(errorPath)}, { name: error.name, message: error.message, code: error.code ?? nu` +
        `ll });
            process.exit(14);
        });
        const identity = { kind: "READY", nonce: ${JSON.stringify(nonce)}, pid: process.pid, parentPid: process.ppid };
        const expires = Date.now() + 12000;
        let finished = false;
        const finish = (reason) => {
            if (finished) return;
            finished = true;
            clearInterval(timer);
            fs.closeSync(1);
            fs.closeSync(2);
            publish(${JSON.stringify(donePath)}, { ...identity, kind: "DONE", descriptorsClosed: true, reason });
            process.exit(0);
        };
        const timer = setInterval(() => {
            let release = null;
            try { release = JSON.parse(fs.readFileSync(${JSON.stringify(releasePath)}, "utf8")); }
            catch (error) { if (error.code !== "ENOENT") throw error; }
            if (release?.nonce === identity.nonce) finish("RELEASE");
            else if (Date.now() > expires) finish("FAILSAFE");
        }, 20);
        publish(${JSON.stringify(readyPath)}, identity);
        process.send(identity);
    `;
    const direct =
        `
        const { spawn } = require("node:child_process");
        process.on("SIGTERM", () => {});
        setTimeout(() => {
            const child = spawn(process.execPath, ["-e", ${JSON.stringify(inheritor)}], { stdio: ["ignore", "inherit` +
        `", "inherit", "ipc"] });
            child.once("error", () => process.exit(11));
            child.once("message", (ready) => {
                if (ready.kind !== "READY" || ready.nonce !== ${JSON.stringify(nonce)} || ready.pid !== child.pid ||` +
        ` ready.parentPid !== process.pid) process.exit(12);
                process.stdout.write(JSON.stringify(ready) + "\\n", () => process.exit(0));
            });
            child.unref();
        }, ${delayMs});
    `;
    let ready = null,
        result = null,
        cleanup = "UNCONFIRMED",
        primaryError = null,
        cleanupError = null;
    try {
        const journal = await runStages({
            stages: [nodeStage("inherited-pipe", direct, 2000), nodeStage("observe", "process.exit(0)")],
            deadlineMs: Date.now() + 12000,
        });
        result = journal[0].commands[0].result;
        const { stdout, stderr, ...facts } = result;
        console.log(
            JSON.stringify({
                fixture: "inherited-pipe-result",
                delayMs,
                result: facts,
                stdout: stdout.toString(),
                stderr: stderr.toString(),
            }),
        );
        assert.ok(stdout.length, `Fixture READY missing: ${JSON.stringify(facts)}`);
        ready = JSON.parse(stdout.toString());
        assert.deepEqual(ready, JSON.parse(await readFile(readyPath, "utf8")));
        assert.equal(ready.kind, "READY");
        assert.equal(ready.nonce, nonce);
        assert.equal(ready.parentPid, result.pid);
        assert.ok(Number.isSafeInteger(ready.pid) && ready.pid > 0 && ready.pid !== result.pid);
        console.log(JSON.stringify({ fixture: "inherited-pipe", delayMs, ready, result: facts }));
        assert.equal(result.closeConfirmed, false);
        assert.equal(result.exit, 0);
        assert.equal(result.signal, null);
        assert.equal(result.admitted, true);
        assert.equal(result.truncated, false);
        assert.equal(result.error, null);
        assert.equal(result.timedOut, true);
        assert.equal(journal[0].error, "COMMAND_CLOSE_UNKNOWN");
        assert.deepEqual(
            journal.map((entry) => entry.status),
            ["FAIL", "NOT_RUN"],
        );
    } catch (error) {
        primaryError = error;
    } finally {
        // The release file is effective only for the current nonce, and DONE is written only after the two
        // inherited descriptors are actually closed; conditional polling has an independent short deadline,
        // and on failure the fixture is retained and reported as unknown rather than recursively deleting
        // while a writer may still exist to manufacture a cleanup-success appearance.
        const end = Date.now() + 2000;
        try {
            await writeFile(releasePath + ".tmp", JSON.stringify({ nonce }));
            await rename(releasePath + ".tmp", releasePath);
            let done;
            let pollingError = null;
            while (!done && !pollingError) {
                if (Date.now() > end) {
                    pollingError = new Error("Fixture DONE deadline exceeded");
                    break;
                }
                try {
                    done = JSON.parse(await readFile(donePath, "utf8"));
                } catch (error) {
                    if (error.code !== "ENOENT") pollingError = error;
                }
                if (!done && !pollingError) {
                    let failure;
                    try {
                        failure = JSON.parse(await readFile(errorPath, "utf8"));
                    } catch (error) {
                        if (error.code !== "ENOENT") pollingError = error;
                    }
                    if (failure && !pollingError)
                        pollingError = new Error(`Fixture inheritor failed: ${JSON.stringify(failure)}`);
                    if (!pollingError) await new Promise((resolve) => setTimeout(resolve, 20));
                }
            }
            if (pollingError) {
                cleanupError = pollingError;
            } else {
                assert.equal(done.kind, "DONE");
                assert.equal(done.nonce, nonce);
                if (ready) assert.equal(done.pid, ready.pid);
                assert.equal(done.descriptorsClosed, true);
                assert.equal(done.reason, "RELEASE");
                await rm(root, { recursive: true });
                await assert.rejects(lstat(root), { code: "ENOENT" });
                cleanup = "REMOVED_AFTER_DONE";
            }
        } catch (error) {
            cleanupError = error;
        } finally {
            console.log(JSON.stringify({ fixture: "inherited-pipe", delayMs, nonce, root, cleanup }));
        }
    }
    if (cleanupError) {
        if (primaryError)
            throw new AggregateError([primaryError, cleanupError], "Fixture assertion and cleanup failed");
        throw cleanupError;
    }
    if (primaryError) throw primaryError;
};

test("actual unknown close follows actual inheritor READY", () => inheritedPipeFixture(0));

// An extra real startup delay exceeds the old fixture's one hundred twenty milliseconds but does not
// change the production deadline or process-close predicates; this scenario runs only once and must
// receive READY from the actual inheritor before observing an unknown close, not relying on repeated
// execution or OS-specific skips to obtain a green result.
test("delayed startup establishes READY before unchanged unknown-close predicates", () => inheritedPipeFixture(250));

// The real pinned tool entry is an ESM loader plus an ESM bundle, and a compatible CJS shim
// cannot derive a same-named dist file; the miniature fixture preserves the original manifest and
// actual file digests, but no fixture package body is executed, and a wrong extension must surface
// during real file reading.
const pnpmFixture = (body) =>
    fixture(async ({ root, base }) => {
        const packageRoot = join(root, "pnpm");
        await mkdir(join(packageRoot, "bin"), { recursive: true });
        await mkdir(join(packageRoot, "dist"));
        const original =
            '{\n "name":"pnpm", "version":"11.25.0", "type":"module", "bin":{"pnpm":"bin/pnpm.mjs"}, "custom":{"reta' +
            'ined":true}\n}\n';
        await writeFile(join(packageRoot, "package.json"), original);
        await writeFile(join(packageRoot, "bin/pnpm.cjs"), "import('./pnpm.mjs');\n");
        await writeFile(join(packageRoot, "bin/pnpm.mjs"), "await import('../dist/pnpm.mjs');\n");
        await writeFile(join(packageRoot, "dist/pnpm.mjs"), "throw new Error('Fixture bodies must never execute');\n");
        return body({ base, ownedRoot: root, packageRoot, original });
    });

test("binds pinned pnpm ESM files and complete original package identity", () =>
    pnpmFixture(async ({ packageRoot, ownedRoot, original }) => {
        const bound = await bindPinnedPnpm({ packageRoot, ownedRoot });
        assert.equal(bound.version, "11.25.0");
        assert.equal(bound.cli.path, join(packageRoot, "bin/pnpm.mjs"));
        assert.equal(bound.implementation.path, join(packageRoot, "dist/pnpm.mjs"));
        assert.equal(bound.package.path, join(packageRoot, "package.json"));
        assert.equal(bound.packageJson.toString(), original);
        for (const file of [bound.cli, bound.implementation, bound.package]) {
            const bytes = await readFile(file.path);
            assert.equal(file.bytes, bytes.length);
            assert.equal(file.sha256, digest(bytes));
        }
    }));

// Rejection of the pinned version and entry declarations must precede any error-path fallback, and
// every negative case changes one fact in a real owned directory; linked ancestors, out-of-root
// paths, and objects that cannot be read as a regular implementation body all fail, rather than
// guessing success through a compatibility shim or another bundle.
for (const [label, change, pattern] of [
    [
        "version",
        async ({ packageRoot }) => {
            const path = join(packageRoot, "package.json"),
                value = JSON.parse(await readFile(path));
            value.version = "11.25.1";
            await writeFile(path, JSON.stringify(value));
        },
        /PNPM_PACKAGE_IDENTITY/,
    ],
    [
        "module type",
        async ({ packageRoot }) => {
            const path = join(packageRoot, "package.json"),
                value = JSON.parse(await readFile(path));
            value.type = "commonjs";
            await writeFile(path, JSON.stringify(value));
        },
        /PNPM_PACKAGE_IDENTITY/,
    ],
    [
        "bin identity",
        async ({ packageRoot }) => {
            const path = join(packageRoot, "package.json"),
                value = JSON.parse(await readFile(path));
            value.bin = "bin/pnpm.mjs";
            await writeFile(path, JSON.stringify(value));
        },
        /PNPM_PACKAGE_IDENTITY/,
    ],
    [
        "escaping bin",
        async ({ packageRoot }) => {
            const path = join(packageRoot, "package.json"),
                value = JSON.parse(await readFile(path));
            value.bin.pnpm = "../../outside.mjs";
            await writeFile(path, JSON.stringify(value));
        },
        /PNPM_PACKAGE_IDENTITY/,
    ],
    ["missing implementation", async ({ packageRoot }) => rm(join(packageRoot, "dist/pnpm.mjs")), /ENOENT/],
    [
        "linked loader",
        async ({ packageRoot }) => {
            await rm(join(packageRoot, "bin/pnpm.mjs"));
            await symlink("../dist/pnpm.mjs", join(packageRoot, "bin/pnpm.mjs"));
        },
        /LAYOUT_FILE_LIMIT/,
    ],
    [
        "linked manifest",
        async ({ packageRoot, base }) => {
            const path = join(base, "external.json");
            await writeFile(path, await readFile(join(packageRoot, "package.json")));
            await rm(join(packageRoot, "package.json"));
            await symlink(path, join(packageRoot, "package.json"));
        },
        /LAYOUT_FILE_LIMIT/,
    ],
    [
        "linked ancestor",
        async ({ packageRoot, base }) => {
            await rm(join(packageRoot, "bin"), { recursive: true });
            await mkdir(join(base, "external-bin"));
            await symlink(join(base, "external-bin"), join(packageRoot, "bin"));
        },
        /PNPM_PACKAGE_BOUNDARY/,
    ],
    [
        "non-file hash input",
        async ({ packageRoot }) => {
            await rm(join(packageRoot, "dist/pnpm.mjs"));
            await mkdir(join(packageRoot, "dist/pnpm.mjs"));
        },
        /LAYOUT_FILE_LIMIT/,
    ],
]) {
    test(`rejects pinned pnpm ${label}`, () =>
        pnpmFixture(async (input) => {
            await change(input);
            await assert.rejects(bindPinnedPnpm(input), pattern);
        }));
}

// The tool root must reside within a prefix the caller already owns, and verification before and
// after the entry is still bounded by the original stage deadline; these boundaries apply only to
// tool binding, do not extend the production stage budget, and do not treat absolute-path
// normalization as permission to access an external source.
test("rejects pinned pnpm root escape and expired binding deadline", () =>
    pnpmFixture(async ({ packageRoot, ownedRoot, base }) => {
        await assert.rejects(bindPinnedPnpm({ packageRoot, ownedRoot: join(base, "other") }), /PNPM_PACKAGE_BOUNDARY/);
        await assert.rejects(
            bindPinnedPnpm({ packageRoot, ownedRoot, deadlineMs: Date.now() - 1 }),
            /PRODUCER_DEADLINE/,
        );
    }));
