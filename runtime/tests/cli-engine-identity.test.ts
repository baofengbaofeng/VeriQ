import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { create } from "tar";
import { validateSchema, type ApprovedEngineInventoryV1 } from "@veriq/contracts";

/**
 * Each scenario creates a private selection test inventory that can be cleaned up independently, and real file
 * digests must pass the formal loader; the archive contains only a package manifest and does not represent
 * executable engine acceptance.
 */
async function inventoryFixture(run: (root: string, inventory: ApprovedEngineInventoryV1) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), "veriq-cli-engine-"));
    try {
        await chmod(root, 0o700);
        await mkdir(join(root, "engine"), { mode: 0o700 });
        await writeFile(
            join(root, "package.json"),
            JSON.stringify({ name: "veriq-engine-selection-test", version: "0.1.0", private: true }),
            { mode: 0o600 },
        );
        await writeFile(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }), {
            mode: 0o600,
        });
        await writeFile(join(root, "dependencies.json"), "[]", { mode: 0o600 });
        await create({ cwd: root, file: join(root, "engine/compiler.tgz"), gzip: true }, ["package.json"]);
        await chmod(join(root, "engine/compiler.tgz"), 0o600);
        const files = [];
        for (const path of ["package.json", "package-lock.json", "dependencies.json", "engine/compiler.tgz"]) {
            const bytes = await readFile(join(root, path));
            files.push({ path, sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
        }
        const inventory: ApprovedEngineInventoryV1 = {
            schemaVersion: "1.0",
            engines: [
                {
                    engineVersion: "0.1.0",
                    compilerVersion: "0.1.0",
                    runnerSdkVersion: "0.1.0",
                    dependencies: [],
                    files,
                },
            ],
        };
        assert.deepEqual(validateSchema("ApprovedEngineInventoryV1", inventory), []);
        await run(root, inventory);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

/**
 * The child process runs the source command directly with a guaranteed-nonexistent browser path, and terminates
 * immediately on output overflow or timeout; waiting for close has its own limit to avoid cleanup depending on a
 * dangling pipe.
 */
async function startSource(t: TestContext, root: string, inventory: unknown) {
    await writeFile(join(root, "inventory.json"), JSON.stringify(inventory), { mode: 0o600 });
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    const argv = [
        "--import",
        "tsx",
        "src/cli.ts",
        "--config-dir",
        join(root, "profile"),
        "runtime",
        "start",
        "--release-dir",
        root,
        "--browser-executable",
        join(root, "absent-browser"),
        "--once",
    ];
    const started = performance.now();
    const child = spawn(process.execPath, argv, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let failure: Error | undefined;
    const stop = (error: Error) => {
        failure ??= error;
        child.kill("SIGKILL");
    };
    child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 64 * 1024) stop(new Error("CLI_OUTPUT_LIMIT"));
        else stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 64 * 1024) stop(new Error("CLI_OUTPUT_LIMIT"));
        else stderr += chunk.toString();
    });
    const deadline = setTimeout(() => stop(new Error("CLI_TIMEOUT")), 15_000);
    let closeDeadline: ReturnType<typeof setTimeout> | undefined;
    try {
        const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
            closeDeadline = setTimeout(() => {
                stop(new Error("CLI_CLOSE_TIMEOUT"));
                reject(failure);
            }, 18_000);
            child.once("error", reject);
            child.once("close", (code, signal) => resolve({ code, signal }));
        });
        t.diagnostic(
            JSON.stringify({
                argv: [process.execPath, ...argv],
                cwd,
                ...result,
                ms: performance.now() - started,
                stdout,
                stderr,
            }),
        );
        if (failure) throw failure;
        assert.equal(result.signal, null);
        assert.equal(result.code, 1);
        assert.equal(stdout, "");
        return stderr;
    } finally {
        clearTimeout(deadline);
        clearTimeout(closeDeadline);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
    }
}

/**
 * Source enrollment uses the existing 0.1 identity, and startup must select the same approved inventory before
 * entering the real self-check; a missing browser should still fail closed and must not declare the device or
 * execution ready.
 */
test("source CLI selects approved 0.1.0 before missing-browser doctor refusal", async (t) => {
    await inventoryFixture(async (root, inventory) => {
        const stderr = await startSource(t, root, inventory);
        assert.match(stderr, /VeriQ: DOCTOR_FAILED\./);
        assert.doesNotMatch(stderr, /ENGINE_NOT_APPROVED/);
    });
});

/**
 * An operations directory must not be selected automatically even if it approves only an old wrong constant; the
 * source identity must exactly match the 0.1 entry, and this rejection happens before browser or device credential
 * access.
 */
test("source CLI refuses inventory approving only 1.0.0", async (t) => {
    await inventoryFixture(async (root, inventory) => {
        const entry = inventory.engines[0];
        assert.ok(entry);
        entry.engineVersion = "1.0.0";
        const stderr = await startSource(t, root, inventory);
        assert.match(stderr, /VeriQ: ENGINE_NOT_APPROVED\./);
        assert.doesNotMatch(stderr, /DOCTOR_FAILED/);
    });
});

/**
 * Even a correct source version must pass full structural validation, and an unknown property must not be masked by
 * the selected entry or a browser fault; the test changes only inventory data and does not replace the formal
 * verification process.
 */
test("source CLI refuses invalid inventory schema", async (t) => {
    await inventoryFixture(async (root, inventory) => {
        const stderr = await startSource(t, root, { ...inventory, approved: true });
        assert.match(stderr, /VeriQ: INVALID_ENGINE_INVENTORY\./);
        assert.doesNotMatch(stderr, /DOCTOR_FAILED/);
    });
});

/**
 * When the file bytes of an approved entry change, digest rejection must be preserved and the self-check must not be
 * invoked directly just because the source version matches; the manifest continues to record the real file digest
 * from before modification.
 */
test("source CLI refuses changed approved file bytes", async (t) => {
    await inventoryFixture(async (root, inventory) => {
        await writeFile(join(root, "dependencies.json"), "{}", { mode: 0o600 });
        const stderr = await startSource(t, root, inventory);
        assert.match(stderr, /VeriQ: RELEASE_HASH_MISMATCH\./);
        assert.doesNotMatch(stderr, /DOCTOR_FAILED/);
    });
});
