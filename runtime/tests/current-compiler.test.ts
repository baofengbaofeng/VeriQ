import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { canonicalBytes, type CompiledAssetBundle } from "@veriq/contracts";
import { snapshot, id } from "../../packages/compiler/tests/helpers.ts";
import { loadRelease, sha256 } from "../src/execution/release.ts";
import { extractCompiler } from "../src/execution/archive.mjs";
import { developmentExecutionPaths } from "../src/execution/paths.ts";

const run = promisify(execFile);

/**
 * Uses the formal builder to generate an engine candidate from the current source, and follows the Runtime
 * distribution loading and worker entry to check validation, execution preparation, and tamper rejection for the
 * same frozen snapshot.
 */
test(
    "current release validates a frozen source and verifies its bundle before TEST",
    { timeout: 180000 },
    async (t) => {
        const repository = fileURLToPath(new URL("../../", import.meta.url));
        const scratch = join(repository, "work");
        await mkdir(scratch, { recursive: true });
        const root = await mkdtemp(join(scratch, "compiler-worker-"));
        t.after(() => rm(root, { recursive: true, force: true }));
        const release = join(root, "release");
        const work = await mkdtemp(join(tmpdir(), "veriq-compiler-worker-"));
        t.after(() => rm(work, { recursive: true, force: true }));
        const source = snapshot();
        const paths = developmentExecutionPaths();
        await run(process.execPath, [
            "--import",
            paths.tsx,
            join(repository, "scripts/build_engine.mts"),
            source.engineVersion,
            release,
        ]);
        const approved = await loadRelease(release, source.engineVersion);
        // The workspace accepts only files verified by the inventory; it is placed in the system temporary
        // directory to keep Node from falling back to dependencies already installed in the source tree.
        for (const [path, bytes] of Object.entries(approved.files)) {
            await mkdir(dirname(join(work, path)), { recursive: true });
            await writeFile(join(work, path), bytes);
        }
        const compiler = join(work, "engine/compiler");
        await mkdir(compiler);
        await extractCompiler(join(work, "engine/compiler.tgz"), compiler);
        await run(
            process.execPath,
            [
                paths.npmCli,
                "ci",
                "--offline",
                "--ignore-scripts",
                "--no-audit",
                "--no-fund",
                "--cache",
                join(root, "npm-cache"),
            ],
            { cwd: work },
        );
        await copyFile(paths.compileEntry, join(work, "compile-entry.mjs"));
        await writeFile(join(work, "release.json"), canonicalBytes(approved.entry));
        await mkdir(join(work, "source"));
        const sourcePath = join(work, "source/asset-snapshot.json");
        await writeFile(sourcePath, canonicalBytes(source));
        const invoke = async (kind: "VALIDATE" | "TEST") => {
            await rm(join(work, "worker-result.json"), { force: true });
            await writeFile(join(work, "invocation.json"), canonicalBytes({ kind, work, online: true }));
            await run(process.execPath, ["--import", paths.tsx, "compile-entry.mjs"], { cwd: work });
            return JSON.parse(await readFile(join(work, "worker-result.json"), "utf8"));
        };
        assert.deepEqual(await invoke("VALIDATE"), {
            kind: "VALIDATE",
            businessOutcome: "PASSED",
            cleanupStatus: "NOT_REQUIRED",
        });
        const bundlePath = join(work, "bundle.json");
        const bundle: CompiledAssetBundle = JSON.parse(await readFile(bundlePath, "utf8"));
        assert.equal(bundle.sourceHash, source.sourceHash);
        const display = bundle.files.find((file) => file.path === "metadata/report-display.json");
        assert.ok(display);
        assert.equal(sha256(await readFile(join(work, display.path))), display.sha256);
        await writeFile(
            join(work, "execution.json"),
            canonicalBytes({
                schemaVersion: "1.0",
                workspaceId: id(99),
                runId: id(10),
                caseExecutionId: id(11),
                caseVersionId: id(1),
                assetSourceHash: source.sourceHash,
                environmentVersionId: id(12),
                environment: {
                    schemaVersion: "1.0",
                    baseURL: "http://127.0.0.1",
                    apiBaseURL: "http://127.0.0.1",
                    allowedOrigins: ["http://127.0.0.1"],
                    locale: "en",
                    timezone: "UTC",
                    roles: [
                        {
                            roleKey: "reader",
                            authAdapterVersionId: id(13),
                            secretRef: "business",
                            secretVersionId: id(14),
                            allowedIdentityIds: ["reader"],
                        },
                    ],
                },
                roleKey: "reader",
                browser: "chromium",
                variables: {},
                secretVersions: [{ secretRef: "business", versionId: id(14) }],
                authAdapters: [
                    {
                        workspaceId: id(99),
                        versionId: id(13),
                        configuration: {
                            kind: "HTTP_BEARER",
                            identityPath: "/identity",
                            identityPointer: "/id",
                        },
                        contentHash: sha256(
                            canonicalBytes({
                                kind: "HTTP_BEARER",
                                identityPath: "/identity",
                                identityPointer: "/id",
                            }),
                        ),
                    },
                ],
                namespace: "current",
                attemptNo: 1,
            }),
        );

        assert.deepEqual(await invoke("TEST"), { kind: "READY" });
        assert.deepEqual(JSON.parse(await readFile(bundlePath, "utf8")), bundle);

        // After replacing the artifact digest, TEST must reject; after replacing the input digest, VALIDATE should
        // return a diagnostic localized to the field.
        await writeFile(bundlePath, canonicalBytes({ ...bundle, sourceHash: "0".repeat(64) }));
        await assert.rejects(invoke("TEST"), { code: 1, stderr: /COMPILED_PROVENANCE_MISMATCH/ });
        await writeFile(sourcePath, canonicalBytes({ ...source, sourceHash: "0".repeat(64) }));
        const failure = await invoke("VALIDATE");
        assert.equal(failure.businessOutcome, "ERROR");
        assert.equal(failure.failureCode, "SOURCE_HASH_MISMATCH");
        assert.equal(failure.diagnostics[0].path, "/sourceHash");
    },
);
