import { requirePresent } from "@veriq/contracts/required";
import "../scripts/runtime-payload-inputs.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
    parseAssetsObservationInput,
    scanObservedSnapshots,
    ASSET_SOURCES,
} from "../scripts/runtime-assets-observation.ts";
import { ArchiveTransaction } from "../scripts/runtime-payload-transaction.ts";
import { assetsFixture, tinyAssets, fact, syntheticCollectorEvidence } from "./fixtures/runtime-assets.ts";
import { runZipCloseChild } from "./support/zip-close-child.ts";

/**
 * These positive cases call only the scan segment actually used by the top level and feed it tiny
 * snapshots with independent digests, so they exercise real CRC, layout, and original modes without
 * claiming official admission passed. The ordinary member directory in the default transaction
 * must remain empty, proving the scan performs no implicit extraction or link creation.
 */
async function* once(bytes: Uint8Array) {
    yield bytes;
}
for (const arch of ["x64", "arm64"] as const)
    test(`production snapshot helper observes ${arch} layout without extraction`, async () =>
        assetsFixture(async (f) => {
            const tx = new ArchiveTransaction(f.root, f.output, "scan");
            await tx.initialize();
            try {
                const [node, chrome] = tinyAssets(arch);
                const refs = [
                    await tx.write("snapshots/node.tar.gz", once(node)),
                    await tx.write("snapshots/chrome.zip", once(chrome)),
                ] as const;
                const result = await scanObservedSnapshots(tx, arch, refs);
                assert.equal(result.archives[0].snapshot.sha256, fact("node", node).sha256);
                assert.equal(result.archives[0].fileCount, 1);
                assert.equal(result.archives[1].linkCount, 2);
                assert.equal(result.chromeLayout.bundleDirectoryObserved, true);
                assert.equal(result.chromeLayout.executableFileObserved, true);
                assert.equal(result.chromeLayout.allowedLinksCandidate.length, 1);
                assert.equal(result.chromeLayout.outsideFrameworkLinks.length, 1);
                assert.equal(result.chromeLayout.status, "REQUIRES_LAYOUT_REVIEW");
                const modes = JSON.parse(await readFile(join(tx.scratch, "evidence/zip-modes.json"), "utf8"));
                assert.equal(modes.entries.length, 5);
                assert.equal(
                    modes.entries.every((e: { state: string }) => e.state === "EXPLICIT_UNIX"),
                    true,
                );
                assert.deepEqual(await readdir(join(tx.scratch, "trees/chrome")), []);
                assert.deepEqual(await readdir(join(tx.scratch, "trees/node")), []);
                await tx.audit();
            } finally {
                assert.equal(await tx.cleanup(), "CONFIRMED");
            }
        }));
test("source manifest has exactly twenty unique actual host keys", () => {
    assert.equal(ASSET_SOURCES.length, 20);
    assert.equal(new Set(ASSET_SOURCES.map((s) => s.path)).size, 20);
    assert.ok(ASSET_SOURCES.some((source) => source.path === "packages/contracts/src/required.ts"));
});
for (const bytes of [
    Buffer.from("{}"),
    Buffer.from("null"),
    Buffer.from([0xff]),
    Buffer.from('{"schemaVersion":1,"extra":true}'),
])
    test(`strict observation input rejects malformed ${bytes.toString("hex")}`, () =>
        assert.throws(() => parseAssetsObservationInput(bytes)));
for (const args of [
    [],
    ["--assets", "relative"],
    ["--unknown", "/tmp/input"],
    ["--assets", "/tmp/input", "--assets", "/tmp/again"],
])
    test(`observer CLI rejects flags ${JSON.stringify(args)}`, () => {
        const child = spawnSync(
            process.execPath,
            ["--import", "tsx", "scripts/observe-macos-runtime-assets.mjs", ...args],
            { encoding: "utf8" },
        );
        assert.equal(child.status, 1);
        assert.equal(child.stdout, "");
        assert.match(child.stderr, /PAYLOAD_INPUT_INVALID phase=INPUTS cleanup=NOT_NEEDED/);
    });

/**
 * The metadata regression uses a real six-hundred-mode input and an independent Ref digest; when
 * the file is atomically replaced after the initial read, the old reader must retain the earlier
 * identity and reject. The snapshot is still copied through the actual transaction, so reopening the
 * new path and getting the same bytes cannot override the evidence of source change.
 */
test("private metadata binds independent Ref then snapshots and detects replacement", async () =>
    assetsFixture(async (f) => {
        const { InputReader } = await import("../scripts/runtime-payload-tree.ts"),
            { readAssetMetadata } = await import("../scripts/runtime-assets-observation.ts"),
            { writeFile, rename } = await import("node:fs/promises");
        const reader = new InputReader(f.root, undefined, []);
        await reader.initialize();
        const bytes = await readAssetMetadata(reader, f.source.evidence, 1024 ** 2);
        const tx = new ArchiveTransaction(f.root, f.output, "metadata");
        await tx.initialize();
        try {
            await tx.observeRefs([f.source.evidence]);
            await tx.snapshot(f.source.evidence, "evidence/source.json");
            await reader.finish();
            await tx.finishSources();
            await tx.audit();
            await writeFile(join(f.root, "evidence/replacement"), bytes, { mode: 0o600 });
            await rename(join(f.root, "evidence/replacement"), join(f.root, "evidence/source.json"));
            await assert.rejects(reader.finish(), { code: "PAYLOAD_SOURCE_CHANGED" });
            await assert.rejects(tx.finishSources(), { code: "PAYLOAD_SOURCE_CHANGED" });
        } finally {
            await tx.cleanup();
        }
    }));

/**
 * A replacement between the initial read and transaction registration must not let the later new
 * identity be treated by default as the earliest source; the reader's original observation must
 * close out together with the new transaction registration. Even if the new file has exactly the
 * same bytes, length, and digest, source consistency must be rejected because the original inode and
 * parent directory changed.
 */
test("metadata replacement between initial read and registration remains rejected", async () =>
    assetsFixture(async (f) => {
        const { InputReader } = await import("../scripts/runtime-payload-tree.ts"),
            { readAssetMetadata } = await import("../scripts/runtime-assets-observation.ts"),
            { writeFile, rename } = await import("node:fs/promises");
        const reader = new InputReader(f.root, undefined, []);
        await reader.initialize();
        const bytes = await readAssetMetadata(reader, f.source.evidence, 1024 ** 2);
        await writeFile(join(f.root, "evidence/replacement"), bytes, { mode: 0o600 });
        await rename(join(f.root, "evidence/replacement"), join(f.root, "evidence/source.json"));
        const tx = new ArchiveTransaction(f.root, f.output, "replace");
        await tx.initialize();
        try {
            await tx.observeRefs([f.source.evidence]);
            await assert.rejects(reader.finish(), { code: "PAYLOAD_SOURCE_CHANGED" });
        } finally {
            await tx.cleanup();
        }
    }));

/**
 * DOS and missing type fields must retain their original public numeric values rather than being
 * recorded as default Unix permissions, and a corrupt CRC should be rejected during real member
 * reading; this only modifies the public test header of the tiny ZIP to construct rejection and
 * fallback facts, without inventing a ZIP parser in the product.
 */
for (const scenario of ["dos", "missing", "crc", "path", "outside"] as const)
    test(`snapshot scanner concrete ${scenario} observation`, async () =>
        assetsFixture(async (f) => {
            const { zipBytes, tarBytes } = await import("./fixtures/runtime-payload-archives.ts");
            const tx = new ArchiveTransaction(f.root, f.output, "modes");
            await tx.initialize();
            try {
                let [node, chrome] = tinyAssets();
                if (scenario === "dos" || scenario === "missing") {
                    chrome = zipBytes([{ path: "chrome-mac-x64/LICENSE", body: "tiny" }]);
                    const central = chrome.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
                    if (scenario === "dos") chrome[central + 5] = 0;
                    chrome.writeUInt32LE(0, central + 38);
                }
                if (scenario === "crc") {
                    chrome = zipBytes([{ path: "chrome-mac-x64/LICENSE", body: "tiny" }], 0);
                    const body = chrome.indexOf(Buffer.from("tiny"));
                    chrome[body] = 0x58;
                }
                if (scenario === "path") node = tarBytes([{ path: "../escape", body: "tiny" }]);
                if (scenario === "outside") chrome = zipBytes([{ path: "chrome-mac-x64/LICENSE", body: "tiny" }]);
                const refs = [
                    await tx.write("snapshots/node.tar.gz", once(node)),
                    await tx.write("snapshots/chrome.zip", once(chrome)),
                ] as const;
                if (scenario === "crc" || scenario === "path")
                    await assert.rejects(scanObservedSnapshots(tx, "x64", refs), {
                        code: scenario === "crc" ? "PAYLOAD_ARCHIVE_CRC" : "PAYLOAD_PATH",
                    });
                else {
                    const result = await scanObservedSnapshots(tx, "x64", refs);
                    assert.equal(result.chromeLayout.bundleDirectoryObserved, false);
                    assert.equal(result.chromeLayout.executableFileObserved, false);
                    assert.equal(result.chromeLayout.missingOrDosModeEntries, scenario === "outside" ? 0 : 1);
                    const raw = JSON.parse(await readFile(join(tx.scratch, "evidence/zip-modes.json"), "utf8"));
                    if (scenario !== "outside") {
                        assert.equal(raw.entries[0].rawMode, 0);
                        assert.equal(raw.entries[0].state, "MISSING_OR_DOS");
                    }
                }
            } finally {
                await tx.cleanup();
            }
        }));

/**
 * The pure-parse positive case for fixed official input checks only the declared contract and deep
 * freezing, without reading or fabricating any official archive body; each negative case changes just
 * one declaration to prove unknown fields, old versions, wrong paths, and digests are explicitly
 * rejected before asynchronous file reading begins.
 */
test("official input declaration strictly parses and freezes without archive success claim", async () => {
    const { OFFICIAL_ASSETS } = await import("../scripts/runtime-assets-observation.ts");
    const input = {
        schemaVersion: 1,
        kind: "MAC_RUNTIME_ASSETS_OBSERVATION_INPUT",
        arch: "x64",
        nodeVersion: "24.22.1",
        chromeVersion: "158.0.8127.18",
        playwrightVersion: "1.65.0",
        revision: "1254",
        source: {
            commit: "a".repeat(40),
            evidence: { path: "evidence/source.json", sizeBytes: 1, sha256: "a".repeat(64) },
        },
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
        fetchEvidence: { path: "evidence/fetch.json", sizeBytes: 1, sha256: "c".repeat(64) },
    };
    const parsed = parseAssetsObservationInput(Buffer.from(JSON.stringify(input)));
    assert.ok(Object.isFrozen(parsed));
    assert.ok(Object.isFrozen(parsed.node));
    for (const changed of [
        { ...input, extra: true },
        { ...input, nodeVersion: "24.0.0" },
        { ...input, node: { ...input.node, sha256: "0".repeat(64) } },
        { ...input, source: { ...input.source, extra: true } },
        { ...input, node: { ...input.node, path: "snapshots/node.tar.gz" } },
    ])
        assert.throws(() => parseAssetsObservationInput(Buffer.from(JSON.stringify(changed))));
});

/**
 * After the real scan segment, the publication regression directly consumes the original
 * transaction publication boundary, injecting two facts: a final-path audit failure and an uncertain
 * cleanup of the committed lock. The test does not call the top-level official success entry, and
 * still requires committed content to be fully retained while clearly distinguishing
 * COMMIT_UNCONFIRMED from committed plus INCOMPLETE.
 */
for (const scenario of ["final-audit", "cleanup"] as const)
    test(`observed tiny snapshots retain uncertain publication ${scenario}`, async () =>
        assetsFixture(async (f) => {
            const tx = new ArchiveTransaction(f.root, f.output, "publish");
            await tx.initialize();
            const [node, chrome] = tinyAssets();
            const refs = [
                await tx.write("snapshots/node.tar.gz", once(node)),
                await tx.write("snapshots/chrome.zip", once(chrome)),
            ] as const;
            await scanObservedSnapshots(tx, "x64", refs);
            const original = tx.audit.bind(tx);
            if (scenario === "final-audit")
                tx.audit = async (root) => {
                    if (root === tx.directory) tx.fail("PAYLOAD_SOURCE_CHANGED");
                    return original(root);
                };
            else {
                const publish = tx.publish.bind(tx);
                tx.publish = async () => {
                    tx.noteCloseFailure();
                    return publish();
                };
            }
            if (scenario === "final-audit")
                await assert.rejects(tx.publish(), {
                    code: "PAYLOAD_COMMIT_UNCONFIRMED",
                    cleanup: "INCOMPLETE",
                });
            else assert.equal(await tx.publish(), "INCOMPLETE");
            assert.equal(tx.committed, true);
            assert.ok((await readdir(tx.directory)).includes("snapshots"));
            assert.equal(await tx.cleanup(), "INCOMPLETE");
        }));

/**
 * The regression directly executes the production inline Node collector segment extracted by the
 * mature YAML parser, checking the real GITHUB_OUTPUT, final file set, and digests without simulating
 * an upload service. The sparse-limit fixture creates files only within a directory owned by this
 * test, one at a time; actual allocation first checks the budget, and the fixture is finally removed
 * only after all resources are closed.
 */
for (const scenario of [
    "normal",
    "normal-truncated-log",
    "metadata-limit",
    "logs-limit",
    "metadata-aggregate-limit",
    "logs-aggregate-limit",
    "manifest-limit",
    "read-failure",
    "prefix-write-failure",
    "manifest-write-failure",
    "close-failure",
    "symlink",
    "fallback-failure",
    "fallback-close-failure",
    "existing-upload",
    "unit-missing",
    "unit-malformed",
    "unit-started",
    "unit-truncated",
    "unit-close-unknown",
    "unit-outcome-conflict",
    "unit-conclusion-conflict",
    "bootstrap-missing",
    "bootstrap-malformed",
    "bootstrap-close-unknown",
    "bootstrap-outcome-conflict",
    "bootstrap-conclusion-skipped",
    "bootstrap-diagnostic-conflict",
    "bootstrap-success-missing-receipt",
    "binding-missing",
    "observe-close-unknown",
] as const)
    test(`production inline evidence collector ${scenario}`, async (t) => {
        const { mkdtemp, mkdir, writeFile, open, lstat, statfs, rm, symlink } = await import("node:fs/promises");
        const { tmpdir } = await import("node:os"),
            { createHash } = await import("node:crypto"),
            { assetWorkflowSteps } = await import("./fixtures/runtime-assets.ts");
        const base = await mkdtemp(join(tmpdir(), "veriq-collector-")),
            root = join(base, "assets"),
            meta = join(root, "metadata"),
            output = join(base, "github-output");
        await mkdir(root, { mode: 0o700 });
        await mkdir(meta, { mode: 0o700 });
        await writeFile(output, "", { mode: 0o600 });
        try {
            const free = await statfs(base, { bigint: true });
            assert.ok(free.bavail * free.bsize > 40n * 1024n ** 2n);
            await writeFile(join(meta, "status.json"), JSON.stringify({ status: "OBSERVED" }), {
                mode: 0o600,
            });
            await writeFile(join(meta, "pnpm-install.log"), "small setup log", { mode: 0o600 });
            const existingSteps = Buffer.from(
                JSON.stringify([
                    {
                        step: "ACQUIRE",
                        status: "PASS",
                        code: null,
                        cleanup: "CONFIRMED",
                        actualBytes: null,
                    },
                    {
                        step: "OBSERVE",
                        status: "PASS",
                        code: null,
                        cleanup: "CONFIRMED",
                        actualBytes: null,
                    },
                ]),
            );
            await writeFile(join(meta, "steps.json"), existingSteps, { mode: 0o600 });
            const synthetic = await syntheticCollectorEvidence(root);
            const outcomeOverrides: Record<string, string> = {};
            const editJournal = async (path: string, changes: Record<string, unknown>) => {
                const bytes = synthetic.files[path];
                assert.ok(bytes);
                const journal = JSON.parse(bytes.toString("utf8"));
                await writeFile(join(meta, path), JSON.stringify({ ...journal, ...changes }), { mode: 0o600 });
            };
            if (scenario === "unit-missing") await rm(join(meta, "unit.json"));
            if (scenario === "bootstrap-missing") await rm(join(meta, "bootstrap/execution.json"));
            if (scenario === "unit-malformed") await writeFile(join(meta, "unit.json"), "{}", { mode: 0o600 });
            if (scenario === "bootstrap-malformed")
                await writeFile(join(meta, "bootstrap/execution.json"), "{", { mode: 0o600 });
            if (scenario === "unit-started") await editJournal("unit.json", { status: "STARTED" });
            if (scenario === "unit-truncated") await editJournal("unit.json", { truncated: true });
            if (scenario === "unit-close-unknown") await editJournal("unit.json", { closeConfirmed: false });
            if (scenario === "bootstrap-close-unknown")
                await editJournal("bootstrap/execution.json", { closeConfirmed: false });
            if (scenario === "unit-outcome-conflict") outcomeOverrides.UNIT_OUTCOME = "failure";
            if (scenario === "unit-conclusion-conflict") outcomeOverrides.UNIT_CONCLUSION = "failure";
            if (scenario === "bootstrap-outcome-conflict") outcomeOverrides.BOOTSTRAP_OUTCOME = "success";
            if (scenario === "bootstrap-conclusion-skipped") outcomeOverrides.BOOTSTRAP_CONCLUSION = "skipped";
            if (scenario === "bootstrap-diagnostic-conflict")
                await editJournal("bootstrap/execution.json", { code: "PAYLOAD_PATH" });
            if (scenario === "bootstrap-success-missing-receipt") {
                await editJournal("bootstrap/execution.json", {
                    status: "PASS",
                    exit: 0,
                    code: null,
                    phase: null,
                    cleanup: "CONFIRMED",
                });
                outcomeOverrides.BOOTSTRAP_OUTCOME = "success";
                await writeFile(
                    join(meta, "bootstrap/result.stdout.json"),
                    JSON.stringify({
                        kind: "NODE_NPM_SOURCE_TREE_RESULT",
                        committed: true,
                        cleanup: "CONFIRMED",
                        directory: join(root, "bootstrap/prepared"),
                    }),
                    { mode: 0o600 },
                );
            }
            if (scenario === "binding-missing") await rm(join(meta, "ci-process/binding-unit.json"));
            if (scenario === "observe-close-unknown") {
                const bytes = synthetic.files["ci-process/observe-executions.json"];
                assert.ok(bytes);
                const executions = JSON.parse(bytes.toString("utf8"));
                executions[1].closeConfirmed = false;
                await writeFile(join(meta, "ci-process/observe-executions.json"), JSON.stringify(executions), {
                    mode: 0o600,
                });
            }
            const retainedInputs = new Map<string, Buffer>();
            for (const path of Object.keys(synthetic.files)) {
                if (
                    (scenario === "unit-missing" && path === "unit.json") ||
                    (scenario === "bootstrap-missing" && path === "bootstrap/execution.json") ||
                    (scenario === "binding-missing" && path === "ci-process/binding-unit.json")
                )
                    continue;
                retainedInputs.set(path, await readFile(join(meta, path)));
            }
            if (scenario === "normal" || scenario === "normal-truncated-log") {
                await mkdir(join(meta, "nested/deep"), { recursive: true, mode: 0o700 });
                await writeFile(join(meta, "nested/deep/source.json"), "small committed source evidence", {
                    mode: 0o600,
                });
            }
            const sparse = async (name: string, bytes: number) => {
                const file = join(meta, name),
                    fd = await open(file, "wx", 0o600);
                try {
                    await fd.truncate(bytes);
                } finally {
                    await fd.close();
                }
                const info = await lstat(file, { bigint: true });
                assert.equal(info.size, BigInt(bytes));
                assert.ok(info.blocks * 512n <= 65536n);
            };
            let manifestExpected:
                | {
                      inputs: ReturnType<typeof fact>[];
                      inputMetadataBytes: number;
                      generatedMetadataBytes: number;
                      preManifestMetadataBytes: number;
                      manifestBytes: number;
                  }
                | undefined;
            if (scenario === "metadata-limit") {
                await sparse("a.json", 9 * 1024 ** 2);
                await sparse("b.json", 9 * 1024 ** 2);
            }
            if (scenario === "logs-limit") {
                await sparse("a.log", 4 * 1024 ** 2 + 1);
                await sparse("b.log", 4 * 1024 ** 2 + 1);
            }
            if (scenario === "metadata-aggregate-limit" || scenario === "logs-aggregate-limit") {
                const sizes = Array.from(
                    { length: scenario === "metadata-aggregate-limit" ? 5 : 3 },
                    () => (scenario === "metadata-aggregate-limit" ? 4 : 3) * 1024 ** 2,
                );
                for (const [index, size] of sizes.entries()) {
                    assert.ok(size <= 4 * 1024 ** 2);
                    await sparse(
                        `aggregate-${index}.${scenario === "metadata-aggregate-limit" ? "json" : "log"}`,
                        size,
                    );
                }
                assert.ok(
                    sizes.reduce((total, size) => total + size, 0) >
                        (scenario === "metadata-aggregate-limit" ? 16 : 8) * 1024 ** 2,
                );
            }
            if (scenario === "manifest-limit") {
                await rm(join(meta, "status.json"));
                // Quota arithmetic first binds all inputs and fixed generated bytes; after each filler file is
                // admitted separately, only adding the manifest itself exceeds the total metadata budget.
                const generated = Buffer.from(
                    JSON.stringify({
                        unit: { outcome: "success", conclusion: "success" },
                        bootstrap: { outcome: "failure", conclusion: "success" },
                    }),
                );
                const inputs = [
                    ...Object.entries(synthetic.files).map(([path, bytes]) => fact(path, bytes)),
                    fact("steps.json", existingSteps),
                    fact("pnpm-install.log", Buffer.from("small setup log")),
                ];
                let padding =
                    16 * 1024 ** 2 -
                    1 -
                    generated.length -
                    inputs
                        .filter((file) => !file.path.endsWith(".log"))
                        .reduce((total, file) => total + file.sizeBytes, 0);
                assert.ok(padding > 0);
                for (let index = 0; padding > 0; index++) {
                    const size = Math.min(padding, 4 * 1024 ** 2),
                        path = `manifest-pad-${index}.json`;
                    await sparse(path, size);
                    inputs.push(fact(path, Buffer.alloc(size)));
                    padding -= size;
                }
                assert.ok(inputs.every((file) => file.sizeBytes <= 4 * 1024 ** 2));
                const inputMetadataBytes = inputs
                    .filter((file) => !file.path.endsWith(".log"))
                    .reduce((total, file) => total + file.sizeBytes, 0);
                const preManifestMetadataBytes = inputMetadataBytes + generated.length;
                const files = [...inputs, fact("ci-step-outcomes.json", generated)].sort((a, b) =>
                    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
                );
                const manifestBytes = Buffer.byteLength(
                    JSON.stringify({
                        source: "a".repeat(40),
                        arch: "x64",
                        collection: "FULL",
                        files,
                        truncations: [],
                    }),
                );
                assert.equal(preManifestMetadataBytes, 16 * 1024 ** 2 - 1);
                assert.ok(preManifestMetadataBytes + manifestBytes > 16 * 1024 ** 2);
                manifestExpected = {
                    inputs,
                    inputMetadataBytes,
                    generatedMetadataBytes: generated.length,
                    preManifestMetadataBytes,
                    manifestBytes,
                };
            }
            if (scenario === "normal-truncated-log") {
                await rm(join(meta, "pnpm-install.log"));
                await sparse("pnpm-install.log", 1024 ** 2);
            }
            if (scenario === "existing-upload")
                await writeFile(join(root, "upload"), "outside sentinel", { mode: 0o600 });
            if (scenario === "prefix-write-failure") {
                await rm(join(meta, "pnpm-install.log"));
                await sparse("pnpm-install.log", 1024 ** 2);
            }
            if (scenario === "symlink" || scenario === "fallback-failure" || scenario === "fallback-close-failure")
                await symlink(join(base, "outside-unread"), join(meta, "foreign.json"));
            const steps = assetWorkflowSteps(join(base, "uv-cache"));
            const collector = steps.find(
                (step) => step.id === "collect" || step.name === "Bound dependency logs and preserve setup failures",
            );
            assert.equal(typeof collector?.run, "string");
            const code = (requirePresent(collector).run as string).match(
                /node --input-type=module <<'JS'\n([\s\S]*?)\nJS/,
            )?.[1];
            assert.ok(code);
            // The phase probe observes the source-directory recheck after the trailing evidence is closed;
            // all calls still delegate to the real file system without replacing verification results.
            const prefix =
                `import fixIO from "node:fs"; import { syncBuiltinESMExports as fixSync } from "node:module";
const fixOpen = fixIO.promises.open; let fixUsed = false; const fixSourceOpens = []; const fixSourceReads = {};
const fixManifests = []; const fixLstat = fixIO.promises.lstat;
let fixEvidenceClosed = false; let fixCompleteEvidenceChecks = 0;
fixIO.promises.lstat = async (path,...args) => {
    if (fixEvidenceClosed && String(path) === process.env.ASSET_ROOT+"/metadata") fixCompleteEvidenceChecks++;
    return fixLstat(path,...args);
};
process.on("exit",()=>process.stdout.write(JSON.stringify({sourceOpens:fixSourceOpens,sourceReads:fixSourceReads,
manifestAttempts:fixManifests,completeEvidenceChecks:fixCompleteEvidenceChecks})+` +
                `"\\n"));
fixIO.promises.open = async (path, ...args) => {
    const name = String(path); if (name.startsWith(process.env.ASSET_ROOT+"/metadata/")) fixSourceOpens.push(name);
    if (${JSON.stringify(scenario)} === "fallback-failure" && name.includes(".upload-build-")) throw Object.assign(E` +
                `rror("CONTROLLED_IO"), {code:"EIO"});
    if (name.endsWith("/manifest.json") && (args[0] & fixIO.constants.O_WRONLY)) {
        const parent = name.slice(0,-14); fixManifests.push({full:fixIO.existsSync(parent+"/unit.json"),
        failure:fixIO.existsSync(parent+"/failure.json")});
    }
    if (${JSON.stringify(scenario)} === "manifest-write-failure" && name.endsWith("/manifest.json") && !fixUsed) { f` +
                `ixUsed=true; throw Object.assign(Error("CONTROLLED_IO"), {code:"EIO"}); }
    const handle = await fixOpen(path,...args);
    if (name.includes(".upload-build-") && name.endsWith("/bootstrap/prepare.log") && !(args[0] & 3)) {
        const close = handle.close.bind(handle); handle.close=async()=>{await close();fixEvidenceClosed=true;};
    }
    if (name.startsWith(process.env.ASSET_ROOT+"/metadata/")) { const read = handle.read.bind(handle); handle.read=a` +
                `sync(...values)=>{fixSourceReads[name]=(fixSourceReads[name]??0)+values[2];return read(...values);}; }
    if (${JSON.stringify(scenario)} === "read-failure" && name.endsWith("/metadata/status.json")) handle.read=async(` +
                `)=>{throw Object.assign(Error("CONTROLLED_READ"),{code:"EIO"});};
    if (${JSON.stringify(scenario)} === "prefix-write-failure" && name.includes(".upload-build-") && name.endsWith("` +
                `/pnpm-install.log")) handle.write=async()=>{throw Object.assign(Error("CONTROLLED_PREFIX_WRITE"),` +
                `{code:"EIO"});};
    if (${JSON.stringify(scenario)} === "close-failure" && name.endsWith("/metadata/status.json")) { const close = ` +
                `handle.close.bind(handle); handle.close=async()=>{await close();` +
                `throw Object.assign(Error("CONTROLLED_CLOSE"),{code:"EIO"});}; }
    if (${JSON.stringify(scenario)} === "fallback-close-failure" && name.endsWith("/failure.json")) {
        const close = handle.close.bind(handle); handle.close=async()=>{await close();
        throw Object.assign(Error("CONTROLLED_FALLBACK_CLOSE"),{code:"EIO"});};
    }
    return handle;
}; fixSync();\n`;
            const result = spawnSync(process.execPath, ["--input-type=module"], {
                input: prefix + code,
                encoding: "utf8",
                timeout: 15000,
                maxBuffer: 65536,
                env: {
                    ...process.env,
                    ...synthetic.env,
                    ...outcomeOverrides,
                    ASSET_ROOT: root,
                    GITHUB_OUTPUT: output,
                    GITHUB_SHA: "a".repeat(40),
                    EXPECTED_ARCH: "x64",
                    BIND_OUTCOME: "success",
                    NODE_SETUP_OUTCOME: "success",
                    DEPENDENCIES_OUTCOME: "success",
                    ORCHESTRATION_OUTCOME: "success",
                },
            });
            const markers = await readFile(output, "utf8");
            assert.equal(result.signal, null);
            assert.equal(result.error, undefined);
            for (const [path, bytes] of retainedInputs) assert.deepEqual(await readFile(join(meta, path)), bytes);
            assert.deepEqual(await readFile(join(meta, "steps.json")), existingSteps);
            if (
                scenario === "fallback-failure" ||
                scenario === "fallback-close-failure" ||
                scenario === "existing-upload"
            ) {
                assert.notEqual(result.status, 0);
                assert.equal(markers, "");
                if (scenario === "existing-upload")
                    assert.equal(await readFile(join(root, "upload"), "utf8"), "outside sentinel");
                else await assert.rejects(lstat(join(root, "upload")), { code: "ENOENT" });
                if (scenario === "fallback-close-failure") {
                    assert.match(result.stderr, /ARTIFACT_COLLECTION_UNCONFIRMED ready=false cleanup=INCOMPLETE/);
                    const drafts = (await readdir(root)).filter((name) => name.startsWith(".upload-build-"));
                    assert.equal(drafts.length, 1);
                    const draft = drafts[0];
                    assert.ok(draft);
                    const failure = JSON.parse(await readFile(join(root, draft, "failure.json"), "utf8"));
                    assert.equal(failure.code, "ARTIFACT_BOUNDARY");
                    assert.equal(failure.cleanup, "CONFIRMED");
                    assert.equal(failure.steps[1].status, "NOT_RUN");
                }
                return;
            }
            const trace = JSON.parse(result.stdout.trim()) as {
                sourceOpens: string[];
                sourceReads: Record<string, number>;
                manifestAttempts: { full: boolean; failure: boolean }[];
                completeEvidenceChecks: number;
            };
            if (scenario === "manifest-limit") {
                assert.ok(trace.sourceOpens.length > 0, "manifest budget must be checked after source reads");
                assert.ok(manifestExpected);
                assert.deepEqual(
                    trace.sourceOpens.sort(),
                    manifestExpected.inputs.map((file) => join(meta, file.path)).sort(),
                );
                for (const file of manifestExpected.inputs) {
                    assert.equal(trace.sourceReads[join(meta, file.path)] ?? 0, file.sizeBytes);
                }
                assert.equal(trace.completeEvidenceChecks, 1);
                assert.deepEqual(trace.manifestAttempts, [{ full: false, failure: true }]);
                assert.doesNotMatch(markers, /^collection=FULL$/m);
                const { inputs, ...budget } = manifestExpected;
                t.diagnostic(JSON.stringify({ scenario, inputFiles: inputs.length, ...budget }));
            }
            if (scenario === "manifest-write-failure") {
                assert.deepEqual(trace.manifestAttempts, [
                    { full: true, failure: false },
                    { full: false, failure: true },
                ]);
            }
            if (scenario === "metadata-limit" || scenario === "logs-limit" || scenario.endsWith("aggregate-limit")) {
                assert.deepEqual(trace.sourceOpens, []);
                assert.equal(trace.completeEvidenceChecks, 0);
            }
            assert.match(markers, /^ready=true$/m, result.stderr);
            assert.match(markers, new RegExp(`^upload_root=${root}/upload$`, "m"));
            const uploaded = join(root, "upload"),
                names = await readdir(uploaded),
                manifest = JSON.parse(await readFile(join(uploaded, "manifest.json"), "utf8")) as {
                    files: { path: string; sizeBytes: number; sha256: string }[];
                };
            let metadataBytes = 0,
                logBytes = 0;
            const walk = async (dir: string) => {
                for (const name of await readdir(dir)) {
                    const path = join(dir, name),
                        info = await lstat(path);
                    assert.ok(!info.isSymbolicLink());
                    if (info.isDirectory()) await walk(path);
                    else {
                        assert.ok(info.isFile());
                        const bytes = await readFile(path);
                        if (name.endsWith(".log")) logBytes += bytes.length;
                        else metadataBytes += bytes.length;
                    }
                }
            };
            await walk(uploaded);
            assert.ok(metadataBytes <= 16 * 1024 ** 2);
            assert.ok(logBytes <= 8 * 1024 ** 2);
            for (const file of manifest.files) {
                const bytes = await readFile(join(uploaded, file.path));
                assert.equal(bytes.length, file.sizeBytes);
                assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
            }
            const upload = steps.find((step) => step.id === "metadata_upload");
            assert.equal(
                upload?.if,
                "always() && steps.collect.outputs.ready == 'true' && steps.collect.outputs.upload_root == format('{" +
                    "0}/upload', env.ASSET_ROOT)",
            );
            assert.equal((upload?.with as Record<string, unknown>)?.path, `\${{ env.ASSET_ROOT }}/upload/`);
            assert.equal((upload?.with as Record<string, unknown>)?.["if-no-files-found"], "error");
            assert.match(
                markers,
                new RegExp(
                    `^manifest_sha256=${createHash("sha256")
                        .update(await readFile(join(uploaded, "manifest.json")))
                        .digest("hex")}$`,
                    "m",
                ),
            );
            if (scenario === "normal" || scenario === "normal-truncated-log") {
                assert.equal(result.status, 0, result.stderr);
                assert.ok(names.includes("status.json"));
                assert.match(markers, /^collection=FULL$/m);
                assert.deepEqual(
                    names.sort(),
                    [
                        "bootstrap",
                        "ci-process",
                        "ci-step-outcomes.json",
                        "manifest.json",
                        "nested",
                        "pnpm-install.log",
                        "source.json",
                        "status.json",
                        "steps.json",
                        "unit.json",
                        "unit.stderr.log",
                        "unit.stdout.log",
                    ].sort(),
                );
                assert.deepEqual(
                    manifest.files.map((f) => f.path).sort(),
                    [
                        ...Object.keys(synthetic.files),
                        "ci-step-outcomes.json",
                        "nested/deep/source.json",
                        "pnpm-install.log",
                        "status.json",
                        "steps.json",
                    ].sort(),
                );
                for (const [path, bytes] of Object.entries(synthetic.files)) {
                    assert.deepEqual(await readFile(join(uploaded, path)), bytes);
                    assert.deepEqual(await readFile(join(meta, path)), bytes);
                }
                assert.deepEqual(await readFile(join(uploaded, "steps.json")), existingSteps);
                if (scenario === "normal-truncated-log") {
                    assert.equal(trace.sourceReads[join(meta, "pnpm-install.log")], 32700);
                    const log = await readFile(join(uploaded, "pnpm-install.log"), "utf8");
                    assert.match(log, /LOG_TRUNCATED: hash binds retained prefix only/);
                    assert.equal((await lstat(join(meta, "pnpm-install.log"))).size, 1024 ** 2);
                }
            } else {
                assert.notEqual(result.status, 0);
                assert.deepEqual(names.sort(), ["failure.json", "manifest.json"]);
                const failure = JSON.parse(await readFile(join(uploaded, "failure.json"), "utf8"));
                assert.equal(failure.status, "FAIL");
                assert.equal(failure.cleanup, scenario === "close-failure" ? "INCOMPLETE" : "CONFIRMED");
                assert.equal(
                    failure.code,
                    scenario.endsWith("limit")
                        ? "ARTIFACT_LIMIT"
                        : scenario === "symlink"
                          ? "ARTIFACT_BOUNDARY"
                          : "ARTIFACT_IO",
                );
                assert.equal(
                    failure.reason,
                    scenario.startsWith("unit-") ||
                        scenario.startsWith("bootstrap-") ||
                        scenario === "binding-missing" ||
                        scenario === "observe-close-unknown"
                        ? "MISSING_EXECUTION_EVIDENCE"
                        : null,
                );
                if (scenario === "close-failure") {
                    assert.ok((await readdir(root)).some((name) => name.startsWith(".upload-build-")));
                    assert.doesNotMatch(markers, /^collection=FULL$/m);
                }
                assert.equal(failure.steps[0].status, "FAIL");
                assert.equal(failure.steps[1].status, "NOT_RUN");
                assert.match(markers, /^collection=FAILURE$/m);
            }
        } finally {
            await rm(base, { recursive: true, force: true });
        }
    });

/**
 * The new scenarios execute the same collector used by the actual workflow, simulating setup
 * failure, an empty evidence root, started-but-missing steps, and existing formal steps.
 * Synthesizing NOT_RUN is allowed only when the real workflow clearly proves orchestration did not
 * run, and every new byte must be independently observable in the final set, manifest digest, and
 * fixed budget.
 */
for (const scenario of [
    "setup-logs-only",
    "setup-empty",
    "setup-bind-failure",
    "setup-node-failure",
    "missing-unknown",
    "missing-started",
    "missing-cancelled",
    "missing-skipped-no-failure",
    "invalid-existing",
    "existing-valid",
    "setup-added-quota",
    "setup-bootstrap-skipped",
] as const)
    test(`production setup evidence collector ${scenario}`, async () => {
        const { mkdtemp, mkdir, writeFile, lstat, statfs, open, rm } = await import("node:fs/promises");
        const { tmpdir } = await import("node:os"),
            { createHash } = await import("node:crypto"),
            { assetWorkflowSteps } = await import("./fixtures/runtime-assets.ts");
        const base = await mkdtemp(join(tmpdir(), "veriq-setup-evidence-")),
            root = join(base, "assets"),
            meta = join(root, "metadata"),
            output = join(base, "outputs");
        await mkdir(root, { mode: 0o700 });
        await mkdir(meta, { mode: 0o700 });
        await writeFile(output, "", { mode: 0o600 });
        try {
            const space = await statfs(base, { bigint: true });
            assert.ok(space.bavail * space.bsize > 40n * 1024n ** 2n);
            const originalSteps = Buffer.from(
                ' [\n  {"step":"ACQUIRE","status":"FAIL","code":"PAYLOAD_IO","cleanup":"INCOMPLETE","actualBytes":3}' +
                    ',\n  {"step":"OBSERVE","status":"NOT_RUN","code":null,"cleanup":null,"actualBytes":null}\n ]\n',
            );
            if (scenario === "setup-logs-only") {
                await writeFile(join(meta, "pnpm-install.log"), "installation failed", {
                    mode: 0o600,
                });
                await writeFile(join(meta, "os.log"), "ProductVersion: 15.7", { mode: 0o600 });
            }
            if (scenario === "invalid-existing") await writeFile(join(meta, "steps.json"), "[]", { mode: 0o600 });
            if (scenario === "existing-valid")
                await writeFile(join(meta, "steps.json"), originalSteps, { mode: 0o600 });
            if (scenario === "setup-added-quota") {
                const path = join(meta, "large.json"),
                    fd = await open(path, "wx", 0o600);
                try {
                    await fd.truncate(16 * 1024 ** 2 - 1);
                } finally {
                    await fd.close();
                }
                assert.ok((await lstat(path, { bigint: true })).blocks * 512n <= 65536n);
            }
            const outcomes = {
                BIND_OUTCOME: "success",
                NODE_SETUP_OUTCOME: "success",
                DEPENDENCIES_OUTCOME: "failure",
                ORCHESTRATION_OUTCOME: "skipped",
                UNIT_OUTCOME: "skipped",
                UNIT_CONCLUSION: "skipped",
                BOOTSTRAP_OUTCOME: "success",
                BOOTSTRAP_CONCLUSION: "success",
            };
            if (scenario === "setup-empty" || scenario === "setup-bind-failure")
                Object.assign(outcomes, {
                    BIND_OUTCOME: "failure",
                    NODE_SETUP_OUTCOME: "skipped",
                    DEPENDENCIES_OUTCOME: "skipped",
                });
            if (scenario === "setup-node-failure")
                Object.assign(outcomes, {
                    NODE_SETUP_OUTCOME: "failure",
                    DEPENDENCIES_OUTCOME: "skipped",
                });
            if (scenario === "setup-bootstrap-skipped")
                Object.assign(outcomes, { BOOTSTRAP_OUTCOME: "skipped", BOOTSTRAP_CONCLUSION: "skipped" });
            if (scenario === "missing-unknown")
                Object.assign(outcomes, {
                    BIND_OUTCOME: "",
                    NODE_SETUP_OUTCOME: "",
                    DEPENDENCIES_OUTCOME: "",
                    ORCHESTRATION_OUTCOME: "",
                });
            if (scenario === "missing-started" || scenario === "existing-valid")
                Object.assign(outcomes, {
                    DEPENDENCIES_OUTCOME: "success",
                    ORCHESTRATION_OUTCOME: "failure",
                });
            if (scenario === "missing-cancelled")
                Object.assign(outcomes, {
                    DEPENDENCIES_OUTCOME: "success",
                    ORCHESTRATION_OUTCOME: "cancelled",
                });
            if (scenario === "missing-skipped-no-failure") Object.assign(outcomes, { DEPENDENCIES_OUTCOME: "success" });
            const synthetic = scenario === "existing-valid" ? await syntheticCollectorEvidence(root, true) : null;
            const steps = assetWorkflowSteps(join(base, "uv-cache")),
                collector = steps.find((step) => step.id === "collect");
            const code = (requirePresent(collector).run as string).match(
                /node --input-type=module <<'JS'\n([\s\S]*?)\nJS/,
            )?.[1];
            assert.ok(code);
            const trace =
                `import setupIO from "node:fs"; import {syncBuiltinESMExports as setupSync} from "node:mo` +
                `dule"; const setupOpen=setupIO.promises.open;let setupSourceOpens=0;setupIO.promises.open=async(pa` +
                `th,...args)=>{if(String(path).startsWith(process.env.ASSET_ROOT+"/metadata/"))setupSourceOpens++;r` +
                `eturn setupOpen(path,...args);};setupSync();process.on("exit",()=>process.stdout.write(JSON.string` +
                `ify({sourceOpens:setupSourceOpens})+"\\n"));\n`;
            const result = spawnSync(process.execPath, ["--input-type=module"], {
                input: trace + code,
                encoding: "utf8",
                timeout: 15000,
                maxBuffer: 65536,
                env: {
                    ...process.env,
                    ...outcomes,
                    ...synthetic?.env,
                    GITHUB_RUN_ID: "123",
                    GITHUB_RUN_ATTEMPT: "1",
                    GITHUB_WORKSPACE: join(root, "synthetic-checkout"),
                    ASSET_ROOT: root,
                    GITHUB_OUTPUT: output,
                    GITHUB_SHA: "a".repeat(40),
                    EXPECTED_ARCH: "x64",
                },
            });
            const markers = await readFile(output, "utf8");
            assert.match(markers, /^ready=true$/m, result.stderr);
            assert.match(markers, new RegExp(`^upload_root=${root}/upload$`, "m"));
            const uploaded = join(root, "upload"),
                manifestBytes = await readFile(join(uploaded, "manifest.json")),
                manifest = JSON.parse(manifestBytes.toString("utf8")) as {
                    files: { path: string; sizeBytes: number; sha256: string }[];
                };
            let metadataBytes = manifestBytes.length,
                logBytes = 0;
            for (const file of manifest.files) {
                const bytes = await readFile(join(uploaded, file.path));
                assert.equal(bytes.length, file.sizeBytes);
                assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
                if (file.path.endsWith(".log")) logBytes += bytes.length;
                else metadataBytes += bytes.length;
            }
            assert.ok(metadataBytes <= 16 * 1024 ** 2);
            assert.ok(logBytes <= 8 * 1024 ** 2);
            assert.match(
                markers,
                new RegExp(`^manifest_sha256=${createHash("sha256").update(manifestBytes).digest("hex")}$`, "m"),
            );
            if (
                scenario.startsWith("missing-") ||
                scenario === "invalid-existing" ||
                scenario === "setup-added-quota" ||
                scenario === "setup-bootstrap-skipped"
            ) {
                assert.notEqual(result.status, 0);
                assert.match(markers, /^collection=FAILURE$/m);
                assert.deepEqual((await readdir(uploaded)).sort(), ["failure.json", "manifest.json"]);
                const failure = JSON.parse(await readFile(join(uploaded, "failure.json"), "utf8"));
                assert.equal(failure.status, "FAIL");
                assert.ok(failure.steps.every((s: { step: string }) => s.step !== "ACQUIRE" && s.step !== "OBSERVE"));
                if (scenario === "setup-added-quota") {
                    assert.equal(failure.code, "ARTIFACT_LIMIT");
                    assert.equal(JSON.parse(result.stdout).sourceOpens, 0);
                } else assert.equal(failure.reason, "MISSING_EXECUTION_EVIDENCE");
            } else {
                assert.equal(result.status, 0, result.stderr);
                assert.match(markers, /^collection=FULL$/m);
                const bytes = await readFile(join(uploaded, "steps.json"));
                assert.ok(manifest.files.some((file) => file.path === "steps.json" && file.sizeBytes === bytes.length));
                if (scenario === "existing-valid") {
                    assert.deepEqual(bytes, originalSteps);
                    assert.deepEqual(await readFile(join(meta, "steps.json")), originalSteps);
                } else {
                    const facts = JSON.parse(bytes.toString("utf8"));
                    assert.deepEqual(
                        facts.map((s: { step: string; status: string }) => [s.step, s.status]),
                        [
                            ["SETUP", "FAIL"],
                            ["ACQUIRE", "NOT_RUN"],
                            ["OBSERVE", "NOT_RUN"],
                        ],
                    );
                    assert.equal(facts[0].code, "PAYLOAD_IO");
                    assert.equal(facts[0].cleanup, "NOT_NEEDED");
                    assert.equal(facts[1].code, null);
                    assert.equal(facts[2].code, null);
                    for (const [path, step] of [
                        ["unit.json", "UNIT"],
                        ["bootstrap/execution.json", "BOOTSTRAP"],
                    ] as const) {
                        assert.deepEqual(JSON.parse(await readFile(join(uploaded, path), "utf8")), {
                            step,
                            status: "NOT_RUN",
                            reason: "SETUP_FAILED",
                            admitted: false,
                            closeConfirmed: null,
                            truncated: false,
                            timedOut: false,
                            exit: null,
                            signal: null,
                            elapsedMs: 0,
                            code: null,
                            phase: null,
                            cleanup: null,
                            argv: null,
                            cwd: null,
                            error: null,
                        });
                        await assert.rejects(lstat(join(meta, path)), { code: "ENOENT" });
                    }
                    assert.deepEqual(JSON.parse(await readFile(join(uploaded, "ci-step-outcomes.json"), "utf8")), {
                        unit: { outcome: "skipped", conclusion: "skipped" },
                        bootstrap: { outcome: "success", conclusion: "success" },
                    });
                    await assert.rejects(lstat(join(meta, "steps.json")), { code: "ENOENT" });
                }
            }
            const env = requirePresent(collector).env as Record<string, string>;
            assert.equal(env.ORCHESTRATION_OUTCOME, `\${{ steps.observe.outcome }}`);
            assert.equal(env.BIND_OUTCOME, `\${{ steps.bind.outcome }}`);
            assert.equal(env.NODE_SETUP_OUTCOME, `\${{ steps.node_setup.outcome }}`);
            assert.equal(env.DEPENDENCIES_OUTCOME, `\${{ steps.dependencies.outcome }}`);
            assert.ok(steps.some((step) => step.id === "bind"));
            assert.ok(steps.some((step) => step.id === "node_setup"));
            assert.ok(steps.some((step) => step.id === "dependencies"));
            const upload = steps.find((step) => step.id === "metadata_upload");
            assert.equal(
                requirePresent(upload).if,
                "always() && steps.collect.outputs.ready == 'true' && steps.collect.outputs.upload_root == format('{" +
                    "0}/upload', env.ASSET_ROOT)",
            );
            assert.equal(
                (requirePresent(upload).with as Record<string, unknown>).path,
                `\${{ env.ASSET_ROOT }}/upload/`,
            );
        } finally {
            await rm(base, { recursive: true, force: true });
        }
    });

/**
 * The normalization regression first makes a real snapshot scan produce a rejection with head-side
 * facts, then hands it to the formal failure exit to clean up the transaction and replace the
 * exception object. Only the selected first-error diagnostic may be retained with the new object;
 * the public two-argument entry and original error fields cannot change because of the diagnostic
 * extension.
 */
test("archive rejection normalization follows real cleanup without public API changes", async () => {
    const { mkdtemp, mkdir, rm, statfs } = await import("node:fs/promises"),
        { tmpdir } = await import("node:os"),
        { RuntimePayloadError } = await import("../scripts/runtime-payload-inputs.ts"),
        { assetFailure, observeMacRuntimeAssets } = await import("../scripts/runtime-assets-observation.ts"),
        { archiveRejectionLine } = await import("../scripts/runtime-payload-archive.ts"),
        { tarBytes } = await import("./fixtures/runtime-payload-archives.ts");
    const base = await mkdtemp(join(tmpdir(), "veriq-normalized-rejection-"));
    const input = join(base, "input"),
        output = join(base, "output");
    await mkdir(input, { mode: 0o700 });
    await mkdir(output, { mode: 0o700 });
    const tx = new ArchiveTransaction(input, output, "observed");
    try {
        const free = await statfs(base);
        assert.ok(free.bavail * free.bsize > 40 * 1024 ** 2);
        await tx.initialize();
        tx.phase = "INTAKE";
        const [, chrome] = tinyAssets();
        const refs = [
            await tx.write(
                "snapshots/node.tar.gz",
                once(tarBytes([{ path: "node-v24.22.1-darwin-x64/item", type: "FIFO" }])),
            ),
            await tx.write("snapshots/chrome.zip", once(chrome)),
        ] as const;
        let original: InstanceType<typeof RuntimePayloadError> | undefined;
        await assert.rejects(scanObservedSnapshots(tx, "x64", refs), (error: unknown) => {
            assert.ok(error instanceof RuntimePayloadError);
            original = error;
            return true;
        });
        assert.ok(original);
        const selected = original;
        const line = archiveRejectionLine(selected);
        assert.ok(line);
        await assert.rejects(assetFailure(tx, selected), (normalized: unknown) => {
            assert.ok(normalized instanceof RuntimePayloadError);
            assert.notEqual(normalized, selected);
            assert.equal(normalized.code, selected.code);
            assert.equal(normalized.causeCode, selected.causeCode);
            assert.equal(normalized.cleanup, "CONFIRMED");
            assert.equal(normalized.phase, "INTAKE");
            assert.equal(archiveRejectionLine(normalized), line);
            assert.deepEqual(Object.keys(normalized), Object.keys(selected));
            return true;
        });
        assert.deepEqual(await readdir(output), []);
        assert.equal(observeMacRuntimeAssets.length, 2);
    } finally {
        await tx.cleanup();
        await rm(base, { recursive: true, force: true });
    }
});

/**
 * The output regression invokes the finite reporting function actually used by the CLI in an
 * independent host Node subprocess, and verifies the primary-error exit code with closed pipes and
 * asynchronous write errors. The subprocess has no official-source disguise or target program, and
 * observation is limited to the original public line order, a single event, and empty standard
 * output.
 */
for (const failure of ["none", "sync", "async"] as const) {
    test(`archive rejection CLI emitter preserves primary outcome on ${failure} output`, () => {
        const source =
            `
import { RuntimePayloadError } from "./scripts/runtime-payload-inputs.ts";
import { attachArchiveRejection, emitArchiveFailure } from "./scripts/runtime-payload-archive.ts";
const error = new RuntimePayloadError("PAYLOAD_ARCHIVE_UNSUPPORTED", null, "CONFIRMED", { phase: "INTAKE", candidate` +
            `Directory: null });
attachArchiveRejection(error, { archive: "node", stage: "TAR_FRAME", reason: "TAR_ENTRY_TYPE" });
if (${JSON.stringify(failure)} === "sync") process.stderr.write = () => { throw Error("CLOSED_PIPE"); };
if (${JSON.stringify(failure)} === "async") process.stderr.write = () => { queueMicrotask(() => process.stderr.emit(` +
            `"error", Error("CLOSED_PIPE"))); return false; };
emitArchiveFailure(error, 17);
`;
        const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
            encoding: "utf8",
        });
        assert.equal(child.status, 17);
        assert.equal(child.stdout, "");
        if (failure === "none") {
            const lines = child.stderr.trim().split("\n");
            assert.equal(lines.length, 2);
            assert.equal(lines[0], "PAYLOAD_ARCHIVE_UNSUPPORTED phase=INTAKE cleanup=CONFIRMED");
            assert.equal(JSON.parse(requirePresent(lines[1])).reason, "TAR_ENTRY_TYPE");
        } else assert.equal(child.stderr, "");
    });
}

/**
 * The actual observation helper completes the Node snapshot before reading the Stored Chrome member
 * with original option bits, and the body digest and original mode must come from the mature scan
 * result. The tiny layout only yields the existing pending-review state and cannot use a
 * compatibility fix to claim the official source or a complete Runtime passed acceptance.
 */
test("production snapshot helper observes stored options without rewriting flags", async () =>
    assetsFixture(async (f) => {
        const { statfs, lstat } = await import("node:fs/promises"),
            { tarBytes, zipBytes } = await import("./fixtures/runtime-payload-archives.ts"),
            { crc32 } = await import("node:zlib");
        const free = await statfs(f.output);
        assert.ok(free.bavail * free.bsize > 40 * 1024 ** 2);
        const body = "s".repeat(2018),
            memberPath = "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            node = tarBytes([{ path: "node-v24.22.1-darwin-x64/bin/node", body: "tiny Node" }]),
            chrome = zipBytes([{ path: memberPath, body }], 0),
            central = chrome.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
        chrome.writeUInt16LE(4, 6);
        chrome.writeUInt16LE(4, central + 8);
        const original = Buffer.from(chrome);
        assert.ok(node.length <= 1024 ** 2 && chrome.length <= 1024 ** 2);
        assert.equal(chrome.readUInt32LE(central + 16), crc32(Buffer.from(body)));
        const tx = new ArchiveTransaction(f.root, f.output, "stored-scan");
        await tx.initialize();
        try {
            const refs = [
                await tx.write("snapshots/node.tar.gz", once(node)),
                await tx.write("snapshots/chrome.zip", once(chrome)),
            ] as const;
            const result = await scanObservedSnapshots(tx, "x64", refs);
            assert.equal(result.archives[0].fileCount, 1);
            assert.equal(result.archives[0].snapshot.sha256, fact("node", node).sha256);
            assert.equal(result.archives[1].fileCount, 1);
            assert.equal(result.archives[1].expandedBytes, body.length);
            assert.equal(result.archives[1].crc, "ZIP_EACH_ENTRY");
            assert.equal(result.archives[1].zipLocalDataRanges, "CHECKED");
            assert.equal(result.chromeLayout.status, "REQUIRES_LAYOUT_REVIEW");
            assert.equal(result.chromeLayout.executableFileObserved, true);
            const members = JSON.parse(await readFile(join(tx.scratch, "members/chrome.json"), "utf8"));
            assert.deepEqual(members.members, [
                {
                    path: memberPath,
                    kind: "file",
                    mode: 0o644,
                    sizeBytes: body.length,
                    sha256: fact("body", Buffer.from(body)).sha256,
                },
            ]);
            const modes = JSON.parse(await readFile(join(tx.scratch, "evidence/zip-modes.json"), "utf8"));
            assert.equal(modes.entries.length, 1);
            assert.equal(modes.entries[0].state, "EXPLICIT_UNIX");
            assert.equal(modes.entries[0].host, 3);
            assert.equal(modes.entries[0].rawMode, 0o100644);
            const snapshot = await readFile(join(tx.scratch, refs[1].path));
            assert.deepEqual(snapshot, original);
            assert.equal(snapshot.readUInt16LE(6), 4);
            assert.equal(snapshot.readUInt16LE(central + 8), 4);
            assert.deepEqual(await readdir(join(tx.scratch, "trees/chrome")), []);
            assert.deepEqual(await readdir(join(tx.scratch, "trees/node")), []);
            await tx.audit();
            const allocated = async (path: string): Promise<number> => {
                const info = await lstat(path);
                let total = info.blocks * 512;
                if (info.isDirectory())
                    for (const name of await readdir(path)) total += await allocated(join(path, name));
                return total;
            };
            assert.ok((await allocated(f.root)) + (await allocated(f.output)) <= 2 * 1024 ** 2);
        } finally {
            assert.equal(await tx.cleanup(), "CONFIRMED");
        }
    }));

/**
 * The real subprocess wraps only the single close callback of the exact owned snapshot and injects
 * EIO only after the actual system close succeeds; the parent waits for natural termination and
 * records the retained directory before removing its own fixture. The ten-second watchdog may only
 * declare failure and cannot settle on behalf of production.
 */
for (const scenario of ["normal", "close-eio"])
    test(`finite ZIP close observer ${scenario}`, async (t) => {
        const { mkdtemp, rm, lstat, readdir } = await import("node:fs/promises");
        const { tmpdir } = await import("node:os");
        const root = await mkdtemp(join(tmpdir(), "veriq-zip-close-"));
        try {
            const child = await runZipCloseChild(
                root,
                scenario,
                String.raw`
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, lstat, readdir, readFile, statfs } from "node:fs/promises";
import { join } from "node:path";
import { ArchiveTransaction } from "./scripts/runtime-payload-transaction.ts";
import { ArchiveScan, ArchiveBudget, archiveRejectionLine } from "./scripts/runtime-payload-archive.ts";
import { scanZip } from "./scripts/runtime-payload-zip.ts";
import { zipBytes } from "./tests/fixtures/runtime-payload-archives.ts";
import { hash } from "./tests/fixtures/runtime-payload.ts";
const root = process.env.VERIQ_ZIP_CLOSE_ROOT, scenario = process.env.VERIQ_ZIP_CLOSE_CASE;
const output = join(root, "output"), input = join(root, "input");
await mkdir(output, { mode: 0o700 });
await mkdir(input, { mode: 0o700 });
const space = await statfs(root, { bigint: true });
assert.ok(space.bavail * space.bsize > 40n * 1024n ** 2n);
const emit = (event, facts = {}) => console.log(JSON.stringify({ event, scenario, ...facts }));
process.on("unhandledRejection", error => { emit("UNHANDLED_REJECTION", { message: String(error) }); process.exitCod` +
                    `e = 91; });
let target, expected, captured, calls = 0, opens = 0, injected = false, primary, tx;
const controller = new AbortController();
const originalOpen = fs.open, originalClose = fs.close, originalRead = fs.read;
const identity = info => ({ dev: String(info.dev), ino: String(info.ino), size: String(info.size), nlink: String(inf` +
                    `o.nlink) });
const matches = info => info.isFile() && info.dev === expected.dev && info.ino === expected.ino && info.size === exp` +
                    `ected.size && info.nlink === 1n;
const restore = () => { fs.open = originalOpen; fs.close = originalClose; fs.read = originalRead; syncBuiltinESMExpo` +
                    `rts(); };
const install = (select, occurrence) => {
    fs.open = function(path, ...args) {
        if (!select(String(path)) || ++opens !== occurrence) return originalOpen.call(this, path, ...args);
        target = String(path);
        expected = fs.lstatSync(target, { bigint: true });
        assert.ok(expected.isFile() && expected.nlink === 1n && expected.size <= 1024n ** 2n);
        const callback = args.pop();
        return originalOpen.call(this, path, ...args, (error, fd) => {
            if (error) return callback(error, fd);
            assert.ok(matches(fs.fstatSync(fd, { bigint: true })));
            captured = fd;
            emit("CAPTURE", { path: target, fd, identity: identity(expected) });
            callback(null, fd);
        });
    };
    fs.close = function(fd, callback) {
        if (fd !== captured) return originalClose.call(this, fd, callback);
        assert.equal(++calls, 1);
        assert.ok(matches(fs.fstatSync(fd, { bigint: true })));
        originalClose(fd, error => {
            assert.ifError(error);
            restore();
            emit("ACTUAL_CLOSE", { calls, identity: identity(expected) });
            if (scenario.endsWith("normal")) callback(null);
            else { injected = true; callback(Object.assign(Error("OWNED_CLOSE_FAULT"), { code: "EIO" })); }
        });
    };
    fs.read = function(fd, ...args) {
        if (fd === captured && args[2] === 2018 && !injected && (scenario === "read-eio" || scenario === "cancel-eio` +
                    `")) {
            injected = true;
            if (scenario === "cancel-eio") controller.abort();
            else { queueMicrotask(() => args.at(-1)(Object.assign(Error("OWNED_READ_FAULT"), { code: "EIO" }))); ret` +
                    `urn; }
        }
        return originalRead.call(this, fd, ...args);
    };
    syncBuiltinESMExports();
};
const retain = async () => {
    assert.equal(hash(await readFile(target)), snapshotHash);
    const files = await readdir(output, { recursive: true });
    assert.ok(files.some(path => path.endsWith(".lock")));
    assert.ok(files.some(path => path.endsWith("snapshots/chrome.zip")));
    emit("RETAINED", { target, identity: identity(await lstat(target, { bigint: true })), files });
};
let snapshotHash;

const { tinyAssets } = await import("./tests/fixtures/runtime-assets.ts");
const { scanObservedSnapshots } = await import("./scripts/runtime-assets-observation.ts");
tx = new ArchiveTransaction(input, output, "candidate");
await tx.initialize();
const [node, chrome] = tinyAssets();
const refs = [];
for (const [path, bytes] of [["snapshots/node.tar.gz", node], ["snapshots/chrome.zip", chrome]]) refs.push(await tx.` +
                    `write(path, (async function*() { yield bytes; })()));
snapshotHash = refs[1].sha256;
const destination = join(tx.scratch, refs[1].path);
install(path => path === destination, 2);
emit("SETUP_RESOLVED");
try {
    const result = await scanObservedSnapshots(tx, "x64", refs);
    assert.equal(scenario, "normal");
    assert.equal(result.archives[1].fileCount, 3);
    assert.equal(await tx.cleanup(), "CONFIRMED");
    emit("SETTLED", { outcome: "success", cleanup: "CONFIRMED" });
} catch (error) {
    assert.equal(scenario, "close-eio");
    assert.equal(error.code, "PAYLOAD_IO");
    assert.equal(error.causeCode, "EIO");
    assert.equal(error.phase, "INTAKE");
    assert.equal(await tx.cleanup(), "INCOMPLETE");
    await retain();
    assert.ok(!(await readdir(tx.scratch, { recursive: true })).includes("evidence/zip-modes.json"));
    emit("SETTLED", { outcome: "rejected", code: error.code, causeCode: error.causeCode, phase: error.phase, cleanup` +
                    `: "INCOMPLETE" });
} finally { restore(); }
assert.equal(opens, 2);
assert.equal(calls, 1);
`,
            );
            const paths = ["", ...(await readdir(root, { recursive: true }))];
            const facts = await Promise.all(
                paths.map(async (path) => {
                    const info = await lstat(join(root, path));
                    return {
                        path,
                        allocatedBytes: info.blocks * 512,
                        ino: info.ino,
                        sizeBytes: info.size,
                    };
                }),
            );
            t.diagnostic(
                JSON.stringify({
                    scenario,
                    status: child.status,
                    signal: child.signal,
                    timedOut: child.timedOut,
                    stdout: child.stdout,
                    stderr: child.stderr,
                    retainedAfterExit: facts,
                }),
            );
            assert.ok(facts.reduce((sum, item) => sum + item.allocatedBytes, 0) <= 2 * 1024 ** 2);
            assert.equal(child.timedOut, undefined, `Fixture exceeded its ${child.timedOut} deadline`);
            assert.match(child.stdout, /SETUP_RESOLVED/);
            assert.doesNotMatch(child.stdout + child.stderr, /UNHANDLED_REJECTION/);
            assert.equal(child.status, 0, child.stdout + child.stderr);
            assert.equal(child.signal, null);
            assert.match(child.stdout, /SETTLED/);
            assert.equal(child.stderr, "");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
