import { requirePresent } from "@veriq/contracts/required";
import { symlink, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { verifyRuntimePayloadInputs as verify, RuntimePayloadError } from "../scripts/runtime-payload-inputs.ts";
import { fixture, type model, bytes, rehashPackages } from "./fixtures/runtime-payload.ts";
/**
 * Graph counterexamples always retain real package files and correct outer digests, changing only the relation
 * records that need checking; without per-declaration edge coverage, instance identity, resolution ownership, or bin
 * package ownership checks, these inputs are wrongly accepted.
 */
const failure = (e: unknown) => e instanceof RuntimePayloadError;
const changes: Record<string, (f: ReturnType<typeof model>) => void> = {
    missingEdge: (f: ReturnType<typeof model>) => f.graph.edges.pop(),
    duplicateEdge: (f: ReturnType<typeof model>) => f.graph.edges.push({ ...requirePresent(f.graph.edges[0]) }),
    wrongVersion: (f: ReturnType<typeof model>) => (requirePresent(f.graph.instances[0]).version = "9.0.0"),
    wrongPackageHash: (f: ReturnType<typeof model>) =>
        (requirePresent(f.graph.instances[0]).ownTreeSha256 = "f".repeat(64)),
    binWrongOwner: (f: ReturnType<typeof model>) => (requirePresent(f.graph.bins[0]).owner = "p2"),
    resolutionWrongOwner: (f: ReturnType<typeof model>) =>
        (requirePresent(f.graph.resolutionProof.resolutions[0]).to = "p5"),
    missingRootBinding: (f: ReturnType<typeof model>) => f.graph.rootBindings.pop(),
    missingImportReceipt: (f: ReturnType<typeof model>) => requirePresent(f.receipts.entries.outputs[0]).imports.pop(),
};
for (const [name, change] of Object.entries(changes))
    test(`static graph rejects ${name}`, async () =>
        fixture(async (f) => {
            change(f);
            await assert.rejects(verify(await f.save(), f.expected, { inputRoot: f.root }), failure);
        }));

/**
 * Every bin declared by a package must have an explicit ownership plan, and deleting the entire bins array must not
 * make an actual CLI entry disappear from review; this test retains the bin declaration of tsx's real package.json
 * and requires rejection when the plan is missing.
 */
test("package-declared bins cannot disappear from the graph", async () =>
    fixture(async (f) => {
        f.graph.bins = [];
        await assert.rejects(
            verify(await f.save(), f.expected, { inputRoot: f.root }),
            (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_BIN_UNSUPPORTED",
        );
    }));

/**
 * optional overrides an ordinary dependency, and a missing optional peer and an npm alias's original requested
 * text are preserved separately; the two peer contexts remain distinct instances, and the test requires a valid
 * selection to succeed while rejecting missing or swapped decision evidence.
 */
test("optional overrides optional peers and npm alias edges stay explicit", async () =>
    fixture(async (f) => {
        f.put(
            "trees/dependencies/entry/node_modules/peer-lib/package.json",
            bytes({
                name: "peer-lib",
                version: "1.0.0",
                dependencies: { host: "overridden" },
                optionalDependencies: { host: "*" },
                peerDependencies: { missing: "*" },
                peerDependenciesMeta: { missing: { optional: true } },
            }),
        );
        const edge = requirePresent(f.graph.edges[0]);
        edge.kind = "optional";
        f.graph.edges.push({
            from: "p2",
            alias: "missing",
            kind: "optional-peer",
            requested: "*",
            to: null,
            absence: "OPTIONAL_PEER_ABSENT",
        });
        f.receipts.dependencies.optionalDecisions = [
            { from: "p2", alias: "host", action: "include", evidence: requirePresent(f.recipe.tools[0]).evidence },
            {
                from: "p2",
                alias: "missing",
                action: "absent-optional-peer",
                evidence: requirePresent(f.recipe.tools[0]).evidence,
            },
        ];
        f.put(
            "trees/dependencies/execution/node_modules/peer-lib/package.json",
            bytes({
                name: "peer-lib",
                version: "1.0.0",
                dependencies: { aliasHost: "npm:host@2.0.0" },
            }),
        );
        requirePresent(f.graph.edges[1]).alias = "aliasHost";
        requirePresent(f.graph.edges[1]).requested = "npm:host@2.0.0";
        requirePresent(f.graph.edges[1]).kind = "dependency";
        requirePresent(f.graph.resolutionProof.resolutions[1]).specifier = "aliasHost";
        rehashPackages(f);
        const report = await verify(await f.save(), f.expected, { inputRoot: f.root });
        assert.equal(report.trees.dependencies.receipt.graph.instances.filter((p) => p.name === "peer-lib").length, 2);
        f.receipts.dependencies.optionalDecisions.pop();
        await assert.rejects(verify(await f.save(), f.expected, { inputRoot: f.root }), failure);
    }));

/**
 * The original bin alias may be an explicitly recorded logical link, but it may only point to the real original
 * target under the same owner, and the read stage does not follow it; after a correct link passes, swapping the
 * target must be rejected by the alias mapping check.
 */
test("bin sourceAlias logical link is checked without dereferencing", async () =>
    fixture(async (f) => {
        const bin = requirePresent(f.graph.bins[0]);
        bin.sourceAlias = bin.aliasPath;
        f.inventories.dependencies.directories.push("node_modules/.bin");
        f.inventories.dependencies.links.push({
            path: bin.aliasPath,
            target: "../tsx/dist/loader.mjs",
        });
        const b = await f.save();
        await symlink("../tsx/dist/loader.mjs", join(f.root, f.recipe.dependencies.root, bin.aliasPath));
        assert.equal((await verify(b, f.expected, { inputRoot: f.root })).trees.dependencies.linkCount, 1);
        await rm(join(f.root, f.recipe.dependencies.root, bin.aliasPath));
        requirePresent(f.inventories.dependencies.links[0]).target = "../unowned";
        const bad = await f.save();
        await symlink("../unowned", join(f.root, f.recipe.dependencies.root, bin.aliasPath));
        await assert.rejects(verify(bad, f.expected, { inputRoot: f.root }), failure);
    }));

/**
 * The third-party native bin uses an independent check declaration rather than squeezing into the two product
 * outputs, and the target bytes are ordinary synthetic data that is never executed; a success report must list the
 * check record and actual evidence, while a swapped architecture or minOS is rejected.
 */
test("third party native bins bind inspection hash arch minOS and evidence", async () =>
    fixture(async (f) => {
        f.add(
            "dependencies",
            "node_modules/esbuild/package.json",
            bytes({ name: "esbuild", version: "0.27.3", bin: { esbuild: "bin/esbuild" } }),
        );
        const target = f.add(
            "dependencies",
            "node_modules/esbuild/bin/esbuild",
            "synthetic native bin; not executable\n",
            493,
        );
        f.graph.instances.push({
            id: "p6",
            root: "node_modules/esbuild",
            name: "esbuild",
            version: "0.27.3",
            lockSnapshot: "esbuild@0.27.3",
            packageJson: { sizeBytes: 0, sha256: "0".repeat(64) },
            ownTreeSha256: "0".repeat(64),
        });
        f.put(
            "trees/dependencies/node_modules/tsx/package.json",
            bytes({
                name: "tsx",
                version: "4.23.15",
                bin: { tsx: "dist/loader.mjs" },
                dependencies: { esbuild: "0.27.3" },
            }),
        );
        f.graph.edges.push({
            from: "p1",
            alias: "esbuild",
            kind: "dependency",
            requested: "0.27.3",
            to: "p6",
            absence: null,
        });
        f.graph.resolutionProof.resolutions.push({
            from: "p1",
            consumer: "node_modules/tsx/package.json",
            specifier: "esbuild",
            resolvedFile: target.path,
            to: "p6",
        });
        rehashPackages(f);
        const inspection = {
            schemaVersion: 1,
            kind: "NATIVE_BIN_INSPECTION",
            platform: "darwin",
            arch: "x64",
            path: target.path,
            sha256: target.sha256,
            minimumOs: "14.0",
            inspectionEvidence: requirePresent(f.recipe.tools[0]).evidence,
        };
        const inspectionRef = f.put("evidence/esbuild-inspection.json", bytes(inspection));
        f.graph.bins.push({
            owner: "p6",
            name: "esbuild",
            aliasPath: "node_modules/.bin/esbuild",
            sourceAlias: null,
            targetPath: target.path,
            targetSha256: target.sha256,
            launcher: "native",
            inspection: inspectionRef,
        });
        const report = await verify(await f.save(), f.expected, { inputRoot: f.root });
        assert.ok(report.checkedEvidence.some((r) => r.path === inspectionRef.path));
        assert.ok(report.pending.includes("TARGET_EXECUTION_AND_PROVENANCE"));
        for (const change of [
            { minimumOs: "15.0.1" },
            { arch: "arm64" },
            { sha256: "f".repeat(64) },
            { unexpected: "secret" },
        ]) {
            const ref = f.put(inspectionRef.path, bytes({ ...inspection, ...change }));
            requirePresent(f.graph.bins[1]).inspection = ref;
            await assert.rejects(verify(await f.save(), f.expected, { inputRoot: f.root }), failure);
        }
    }));

/**
 * Static source uses a sixteen-MiB single-file budget independent of JSON, and a declaration over the limit must be
 * rejected before the actual member body is read; the fixture changes only the declared length of a small file and
 * does not generate a large file that would waste the shared workspace's remaining disk.
 */
test("AST declarations above sixteen MiB reject before physical body read", async () =>
    fixture(async (f) => {
        requirePresent(f.inventories.entries.files[0]).sizeBytes = 16 * 1024 ** 2 + 1;
        await assert.rejects(
            verify(await f.save(), f.expected, { inputRoot: f.root }),
            (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_LIMIT",
        );
    }));

/**
 * A JS file must not hide actual external imports by declaring its role as asset, and the asset's empty imports must
 * still match the fact of its parseable code; new files and inventory digests are all really bound, avoiding
 * attributing rejection to a missing file or hash error.
 */
test("JavaScript assets cannot hide literal imports", async () =>
    fixture(async (f) => {
        f.add("entries", "hidden.js", 'import "unbound-package";\n');
        f.receipts.entries.outputs.push({ path: "hidden.js", kind: "asset", imports: [] });
        await assert.rejects(
            verify(await f.save(), f.expected, { inputRoot: f.root }),
            (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_GRAPH_MISMATCH",
        );
    }));

/**
 * The complete production closure does not allow physically isolated packages without references, and a bin cannot
 * establish a new root by itself; this case provides all correct package bytes and digests and omits only the
 * relation reachable from the root consumer along dependency edges, which a naive endpoint check cannot detect.
 */
test("physical package instances must be reachable from consumers", async () =>
    fixture(async (f) => {
        f.add("dependencies", "node_modules/orphan/package.json", bytes({ name: "orphan", version: "1.0.0" }));
        f.graph.instances.push({
            id: "p6",
            root: "node_modules/orphan",
            name: "orphan",
            version: "1.0.0",
            lockSnapshot: "orphan@1.0.0",
            packageJson: { sizeBytes: 0, sha256: "0".repeat(64) },
            ownTreeSha256: "0".repeat(64),
        });
        rehashPackages(f);
        await assert.rejects(
            verify(await f.save(), f.expected, { inputRoot: f.root }),
            (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_GRAPH_MISMATCH",
        );
    }));

/**
 * Although the npm original archive graph does not verify package bodies, it must not contain self-reported isolated
 * instances or lack an explicit npm-cli root consumer; the test requires only that internal declarations close, and
 * the fixed ARCHIVE and npm content pending must remain after a valid sample succeeds.
 */
test("npm declaration graph requires reachable instances and explicit npm-cli root", async () => {
    for (const orphan of [true, false])
        await fixture(async (f) => {
            const graph = f.nodeReceipt.npmGraph;
            if (orphan)
                graph.instances.push({
                    ...requirePresent(graph.instances[0]),
                    id: "p2",
                    root: "npm/node_modules/orphan",
                    name: "orphan",
                    lockSnapshot: `node-archive:${f.recipe.node.file.sha256}:node_modules/orphan`,
                });
            else {
                graph.rootBindings = [];
                graph.resolutionProof.resolutions = [];
            }
            await assert.rejects(
                verify(await f.save(), f.expected, { inputRoot: f.root }),
                (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_GRAPH_MISMATCH",
            );
        });
});

/**
 * The complete AST distinguishes static export, literal dynamic import, and pseudo-imports inside string comments,
 * while retaining the non-literal runtime loading boundary; a real relative target must be in the inventory with an
 * accurate dynamic marker, and the test does not execute these synthetic modules.
 */
test("AST checks literal exports dynamic imports and ignores comment strings", async () =>
    fixture(async (f) => {
        f.add(
            "entries",
            "chunk.js",
            'export {value} from "./sub.js"; await import("./sub.js"); const text="import(never)"; const later=()=>i' +
                "mport(runtimePath);\n",
        );
        f.add("entries", "sub.js", "export const value=1;\n");
        f.receipts.entries.outputs.push(
            {
                path: "chunk.js",
                kind: "chunk",
                imports: [
                    { specifier: "./sub.js", kind: "relative", target: "sub.js", dynamic: false },
                    { specifier: "./sub.js", kind: "relative", target: "sub.js", dynamic: true },
                ],
            },
            { path: "sub.js", kind: "chunk", imports: [] },
        );
        await verify(await f.save(), f.expected, { inputRoot: f.root });
        requirePresent(requirePresent(f.receipts.entries.outputs[2]).imports[1]).dynamic = false;
        await assert.rejects(verify(await f.save(), f.expected, { inputRoot: f.root }), failure);
    }));

/**
 * The combined AST budget covers the entry and eight execution members rather than allocating sixty-four MiB to each
 * file independently; the test changes only the declared lengths of nine small files and rewrites the inventory
 * evidence, requiring a stable LIMIT report before the actual content size mismatch.
 */
test("AST cumulative declarations share sixty-four MiB budget", async () =>
    fixture(async (f) => {
        for (const file of f.inventories.execution.files) file.sizeBytes = 16 * 1024 ** 2;
        const b = f.seal();
        for (const ref of [f.recipe.execution.inventory, f.recipe.execution.buildReceipt])
            await writeFile(join(f.root, ref.path), requirePresent(f.data.get(ref.path)));
        await assert.rejects(
            verify(b, f.expected, { inputRoot: f.root }),
            (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_LIMIT",
        );
    }));
