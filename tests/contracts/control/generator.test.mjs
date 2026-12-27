/**
 * Regenerate each consumer in an empty tree so stale output cannot satisfy the check.
 * Invalid wire shapes must fail before server bindings or a public route matrix are written.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "../../..");
const engines = "contracts/runtime/engines.json";
const claim = "contracts/schemas/runtime/v1/claim.schema.json";
const inputs = [
    "rust-toolchain.toml",
    ".prettierrc.json",
    "contracts/fixtures/preference-fields.json",
    "contracts/schemas/runtime/v1/upload.schema.json",
    "contracts/schemas/runtime/v1/upload-cursor.schema.json",
    "packages/contracts/openapi/platform.yaml",
    engines,
    claim,
];
const runtimeBindings = [
    "crates/contracts/worker/src/engine.rs",
    "packages/runner-worker/src/engine.generated.ts",
    "distribution/engines.generated.json",
];
const protocolBindings = [
    "crates/server/control/src/protocol.rs",
    "crates/server/control/src/routes.rs",
    "packages/contracts/src/generated/control-v1.ts",
    "packages/contracts/schemas/controlled-profiles.json",
    "contracts/openapi/v1/openapi.yaml",
];

const outputs = [...runtimeBindings, ...protocolBindings];

function fixture(t) {
    const cwd = mkdtempSync(join(tmpdir(), "veriq generator "));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const local = (name) => join(cwd, name);
    for (const path of [...inputs, ...outputs]) mkdirSync(dirname(local(path)), { recursive: true });
    for (const path of inputs) copyFileSync(join(root, path), local(path));
    return {
        local,
        run() {
            const program = join(root, "tools/contract-generator/generate.mjs");
            return spawnSync(process.execPath, [program], { cwd, encoding: "utf8" });
        },
        mutate(path, change) {
            const source = JSON.parse(readFileSync(local(path), "utf8"));
            change(source);
            writeFileSync(local(path), JSON.stringify(source));
        },
    };
}

test("a clean generation reproduces both bindings, engine inventory, settings and public routes", (t) => {
    const { local, run } = fixture(t);
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    for (const path of outputs) {
        assert.ok(readFileSync(local(path)).equals(readFileSync(join(root, path))), "Stale contract output in " + path);
    }
});

test("a new optional field cannot silently change the runtime claim representation", (t) => {
    const { local, run, mutate } = fixture(t);
    mutate(claim, (schema) => {
        schema.properties.futureField = { type: "string" };
    });
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Unsupported optional futureField/);
    for (const path of protocolBindings) assert.equal(existsSync(local(path)), false, path);
});

test("an engine target collision cannot publish ambiguous platform bindings", (t) => {
    const { local, run, mutate } = fixture(t);
    mutate(engines, ({ platforms }) => {
        platforms[1].target = platforms[0].target;
    });
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /ERR_ASSERTION/);
    for (const path of outputs) assert.equal(existsSync(local(path)), false, path);
});
