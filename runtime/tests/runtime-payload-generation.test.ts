import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import test from "node:test";
import { verifyRuntimePayloadInputs } from "../scripts/runtime-payload-inputs.ts";
import { bindGeneratorSources } from "../scripts/runtime-payload-generation.ts";
import { fixture } from "./fixtures/runtime-payload.ts";
import { stageModel } from "./fixtures/runtime-payload-stage.ts";

test("fixed twenty-one actual generator sources match original input copies", async () => {
    await fixture(
        async (f) => {
            const report = await verifyRuntimePayloadInputs(await f.save(), f.expected, {
                inputRoot: f.root,
            });
            const binding = await bindGeneratorSources(report, f.root);
            assert.equal(binding.files.length, 21);
            assert.ok(binding.files.some((file) => file.path === "packages/contracts/src/required.ts"));
            await binding.finish();
        },
        await stageModel(),
    );
});

// When the self-reported input copy and all build bindings are changed together to forged source, ordinary
// input verification can still pass while the actual generator binding must reject; this counterexample keeps
// real host files unwritten to the repository, proving source verification cannot trust merely consistent digest
// declarations within a recipe.
test("forged source copies and synchronized bindings cannot impersonate actual generator code", async () => {
    const value = await stageModel();
    const source = requirePresent(
        value.sourceBinding.files.find((file) => file.path.endsWith("runtime-payload-bins.ts")),
    );
    Object.assign(source, value.put(source.path, Buffer.from("export const forged = true;\n")));
    await fixture(async (f) => {
        const report = await verifyRuntimePayloadInputs(await f.save(), f.expected, {
            inputRoot: f.root,
        });
        await assert.rejects(bindGeneratorSources(report, f.root), {
            code: "PAYLOAD_SOURCE_CHANGED",
        });
    }, value);
});

// The exported source description must not leak a mutable URL object that could change the internal host read
// location, and the caller modifying the visible description must still bind the fixed actual source; the
// counterexample changes only an in-memory URL and restores it in finally, without touching real repository files
// or reading arbitrary caller paths.
test("caller cannot redirect fixed host sources through exported URL objects", async () => {
    const { GENERATOR_SOURCES } = await import("../scripts/runtime-payload-generation.ts");
    const descriptor: unknown = requirePresent(GENERATOR_SOURCES[0]).url;
    const original = descriptor instanceof URL ? descriptor.pathname : null;
    const value = await stageModel();
    try {
        if (descriptor instanceof URL) descriptor.pathname = "/unrelated-generator-source";
        await fixture(async (f) => {
            const report = await verifyRuntimePayloadInputs(await f.save(), f.expected, {
                inputRoot: f.root,
            });
            const binding = await bindGeneratorSources(report, f.root);
            await binding.finish();
        }, value);
    } finally {
        if (descriptor instanceof URL && original) descriptor.pathname = original;
    }
});

// The actual host re-read before completion simulates source changes by failing the controlled FileHandle read
// result, and real repository bytes are never written; initial binding must succeed while finish rejects a second
// differing content, so an implementation that checks only at generation start and misses the closing recheck
// cannot pass.
test("generator finish rejects changed host bytes without writing real repository", async (t) => {
    const { InputReader } = await import("../scripts/runtime-payload-tree.ts");
    const input = InputReader.prototype.input;
    let reads = 0;
    t.mock.method(
        InputReader.prototype,
        "input",
        async function (this: InstanceType<typeof InputReader>, path: string) {
            const content = await input.call(this, path);
            if (path === "runtime-payload-bins.ts" && ++reads === 2) return Buffer.concat([content, Buffer.from("\n")]);
            return content;
        },
    );
    try {
        await fixture(
            async (f) => {
                const report = await verifyRuntimePayloadInputs(await f.save(), f.expected, {
                    inputRoot: f.root,
                });
                const binding = await bindGeneratorSources(report, f.root);
                await assert.rejects(binding.finish(), { code: "PAYLOAD_SOURCE_CHANGED" });
                assert.equal(reads, 2);
            },
            await stageModel(),
        );
    } finally {
        t.mock.restoreAll();
    }
});
