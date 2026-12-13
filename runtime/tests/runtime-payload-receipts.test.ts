import { requirePresent } from "@veriq/contracts/required";
import { canonicalBytes } from "@veriq/contracts";
import assert from "node:assert/strict";
import test from "node:test";
import { verifyRuntimePayloadInputs as verify, RuntimePayloadError } from "../scripts/runtime-payload-inputs.ts";
import { fixture, model, bytes, hash, rebindSource, replaceEngineFile } from "./fixtures/runtime-payload.ts";
/**
 * Each receipt enters the formal entry after an independent digest update, and cross-record rejection must not
 * rely merely on a recipe hash mismatch; these counterexamples cover concrete constraints on sources, build tools,
 * production definitions, and the engine's original inventory.
 */
const failure = (e: unknown) => e instanceof RuntimePayloadError;
for (const kind of ["entries", "execution", "dependencies", "native", "engine"] as const)
    test(`receipt ${kind} source mismatch rejects`, async () =>
        fixture(async (f) => {
            f.receipts[kind].build.sourceBindingSha256 = "e".repeat(64);
            await assert.rejects(verify(await f.save(), f.expected, { inputRoot: f.root }), failure);
        }));
test("native test-only defines fail production admission", async () =>
    fixture(async (f) => {
        requirePresent(f.receipts.native.outputs[0]).defines.push("VERIQ_FAULT_INJECTION=1");
        await assert.rejects(verify(await f.save(), f.expected, { inputRoot: f.root }), failure);
    }));
test("engine raw inventory digest cannot substitute canonical selected entry digest", async () =>
    fixture(async (f) => {
        f.receipts.engine.entrySha256 = f.receipts.engine.inventory.sha256;
        await assert.rejects(verify(await f.save(), f.expected, { inputRoot: f.root }), failure);
    }));
test("node archive references and npm graph endpoints must close without claiming package verification", async () =>
    fixture(async (f) => {
        f.nodeReceipt.npmGraph.edges.push({
            from: "p1",
            alias: "missing",
            kind: "dependency",
            requested: "*",
            to: "p99",
            absence: null,
        });
        await assert.rejects(verify(await f.save(), f.expected, { inputRoot: f.root }), failure);
    }));

/**
 * The frozen production source set cannot be replaced by arbitrary bound source, and explicit product macros
 * cannot inject a new namespace or compilation mode; all Refs in these counterexamples can really be read, and only
 * a strict production-set comparison can block them.
 */
test("native exact production source and macro sets are mandatory", async () => {
    for (const change of [
        (f: Parameters<Parameters<typeof fixture>[0]>[0]) => {
            requirePresent(f.receipts.native.outputs[0]).sourceFiles = [
                requirePresent(f.sourceBinding.files.find((x) => x.path.endsWith("producer.mjs"))),
            ];
        },
        (f: Parameters<Parameters<typeof fixture>[0]>[0]) => {
            requirePresent(f.receipts.native.outputs[0]).defines.push("CUSTOM_NAMESPACE=other");
        },
        (f: Parameters<Parameters<typeof fixture>[0]>[0]) => {
            requirePresent(f.receipts.native.outputs[1]).defines.push("NAPI_VERSION=9");
        },
    ])
        await fixture(async (f) => {
            change(f);
            await assert.rejects(
                verify(await f.save(), f.expected, { inputRoot: f.root }),
                (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_NATIVE_INPUT_INVALID",
            );
        });
});

/**
 * Each external document and every nested DTO that actually appears are mutated with a missing field and an
 * unknown field, while the outer Ref digest is recomputed at the same time; source documents also update the
 * independent expected value and each Build binding, preventing a structural error from being masked by an early
 * digest mismatch.
 */
test("all receipt kinds and nested DTOs reject missing and unknown fields", async () => {
    const seed = model();
    let exercised = 0;
    for (const [docPath, document] of seed.docs) {
        const locations: (string | number)[][] = [];
        const visit = (v: unknown, path: (string | number)[]) => {
            if (Array.isArray(v)) {
                if (v.length) visit(v[0], [...path, 0]);
            } else if (v && typeof v === "object") {
                locations.push(path);
                for (const [key, child] of Object.entries(v)) visit(child, [...path, key]);
            }
        };
        visit(document, []);
        for (const location of locations)
            for (const action of ["missing", "unknown"]) {
                await fixture(async (f) => {
                    const copy = structuredClone(f.docs.get(docPath));
                    f.docs.set(docPath, copy);
                    let target: unknown = copy;
                    for (const key of location) target = (target as Record<string | number, unknown>)[key];
                    const value = target as Record<string, unknown>;
                    if (action === "missing") delete value[requirePresent(Object.keys(value)[0])];
                    else value.unexpected = "secret";
                    let input = await f.save();
                    if (docPath === f.recipe.source.binding.path) {
                        f.expected.sourceBindingSha256 = f.recipe.source.binding.sha256;
                        for (const receipt of Object.values(f.receipts))
                            receipt.build.sourceBindingSha256 = f.recipe.source.binding.sha256;
                        input = await f.save();
                    }
                    if (docPath === f.recipe.chromeLayout.path)
                        f.expected.chromeLayoutSha256 = f.recipe.chromeLayout.sha256;
                    await assert.rejects(
                        verify(input, f.expected, { inputRoot: f.root }),
                        (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_INPUT_INVALID",
                        `${docPath}:${location.join(".")}:${action}`,
                    );
                    exercised++;
                });
            }
    }
    assert.ok(exercised > 100);
});

/**
 * A missing reference or a swapped kind must not pass because other fields are similar, and source or tool
 * declarations must also remain closed; these inputs rebind the original recipe bytes and check that blocking
 * truly comes from document reading or the cross-record contract.
 */
test("receipt kinds missing refs tools and archive layout bindings reject", async () => {
    for (const change of [
        (f: ReturnType<typeof model>) => {
            f.recipe.entries.buildReceipt = f.recipe.execution.buildReceipt;
        },
        (f: ReturnType<typeof model>) => {
            requirePresent(f.recipe.tools[0]).evidence = {
                ...requirePresent(f.recipe.tools[0]).evidence,
                path: "evidence/missing.txt",
            };
        },
        (f: ReturnType<typeof model>) => {
            f.chromeReceipt.layoutSha256 = "f".repeat(64);
        },
        (f: ReturnType<typeof model>) => {
            requirePresent(f.nodeReceipt.npmGraph.instances[0]).lockSnapshot = "other-archive";
        },
        (f: ReturnType<typeof model>) => {
            f.receipts.execution.build.toolNames = ["node", "pnpm"];
        },
    ])
        await fixture(async (f) => {
            change(f);
            await assert.rejects(verify(await f.save(), f.expected, { inputRoot: f.root }), failure);
        });
});

/**
 * dependencies.json must match the dependency list of the selected original inventory entry, not merely satisfy the
 * file digest; the test updates all physical bytes, file Refs, and entry digests in sync and preserves only the
 * content-list difference, requiring the engine consistency layer to reject it explicitly.
 * 。
 */
test("engine dependencies JSON must match original inventory dependencies", async () =>
    fixture(async (f) => {
        const update = (path: string, content: Buffer) => {
            f.put(`trees/engine/${path}`, content);
            const fact = requirePresent(f.inventories.engine.files.find((x) => x.path === path));
            fact.sizeBytes = content.length;
            fact.sha256 = hash(content);
            return { path, sizeBytes: fact.sizeBytes, sha256: fact.sha256 };
        };
        const changed = update("dependencies.json", bytes([]));
        Object.assign(requirePresent(f.receipts.engine.files.find((x) => x.path === "dependencies.json")), changed);
        const raw = bytes(f.engineInventory);
        f.receipts.engine.inventory = update("inventory.json", raw) as typeof f.receipts.engine.inventory;
        f.receipts.engine.entrySha256 = hash(canonicalBytes(f.engineInventory.engines[0]));
        await assert.rejects(
            verify(await f.save(), f.expected, { inputRoot: f.root }),
            (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_ENGINE_INPUT_INVALID",
        );
    }));

/**
 * source package.json belongs to the one-MiB category, and the body must not be read first just because the source
 * copy's generic JSON limit is wider; all outer source digests are rebound, the real file is still two bytes, and the
 * category declaration must fail first without degenerating into a length or hash error.
 */
test("fix1 source package manifest declaration rejects before body read", async () =>
    fixture(async (f) => {
        const file = f.put("packages/oversize/package.json", "{}");
        file.sizeBytes = 1024 ** 2 + 1;
        f.sourceBinding.files.push(file);
        rebindSource(f);
        await assert.rejects(
            verify(await f.save(), f.expected, { inputRoot: f.root }),
            (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_LIMIT",
        );
    }));

/**
 * The old engine package and lock bodies never passed through the smaller category limit, and these two real bounded
 * files may be accepted when all digests are correct; the test uses valid JSON whitespace padding and binds the
 * inventory in sync, requiring an explicit rejection after the fix rather than an accidental failure from a
 * declaration mismatch.
 */
for (const [path, limit] of [
    ["package.json", 1024 ** 2],
    ["package-lock.json", 4 * 1024 ** 2],
] as const)
    test(`fix1 rebound oversize engine ${path} is rejected`, async () =>
        fixture(async (f) => {
            replaceEngineFile(f, path, Buffer.from("{}" + " ".repeat(limit - 1)));
            await assert.rejects(
                verify(await f.save(), f.expected, { inputRoot: f.root }),
                (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_LIMIT",
            );
        }));

/**
 * The same real regular source copy may be reused by multiple tools and build evidence, and a source read does not
 * exempt independent admission of the later evidence role; the complete entry still returns only one exact
 * checkedEvidence, and a billing record must not be mistaken for a success fact not yet read.
 */
test("fix1 full verifier accepts small source-first evidence reuse once", async () =>
    fixture(async (f) => {
        const ref = requirePresent(f.recipe.tools[0]).evidence;
        f.sourceBinding.files.push({ ...ref });
        rebindSource(f);
        const report = await verify(await f.save(), f.expected, { inputRoot: f.root });
        assert.equal(report.checkedEvidence.filter((file) => file.path === ref.path).length, 1);
        assert.deepEqual(
            report.checkedEvidence.find((file) => file.path === ref.path),
            ref,
        );
    }));

/**
 * The smaller JSON category applies only to known source and tree members, while ordinary binary sources and archive
 * roles retain the two-GiB limit; here a small file's large declaration exposes a length mismatch, and if the JSON
 * limit were wrongly applied it would report LIMIT prematurely.
 */
test("fix1 binary source and archive roles retain their larger ceiling", async () => {
    await fixture(async (f) => {
        const file = f.put("packages/source.bin", "small binary source");
        file.sizeBytes = 4 * 1024 ** 2 + 1;
        f.sourceBinding.files.push(file);
        rebindSource(f);
        await assert.rejects(
            verify(await f.save(), f.expected, { inputRoot: f.root }),
            (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_TREE_MISMATCH",
        );
    });
    await fixture(async (f) => {
        f.recipe.source.archive = f.put("archives/opaque-source.json", "small opaque archive");
        f.recipe.source.archive.sizeBytes = 4 * 1024 ** 2 + 1;
        await assert.rejects(
            verify(await f.save(), f.expected, { inputRoot: f.root }),
            (e: unknown) => e instanceof RuntimePayloadError && e.code === "PAYLOAD_TREE_MISMATCH",
        );
    });
});
