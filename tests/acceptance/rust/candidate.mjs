// Check the development evidence separately from earlier platform baselines.
import assert from "node:assert/strict";
import { createHash, verify } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
const json = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const record = json("tests/acceptance/rust/candidate.json");
const products = json("distribution/products.json");
const [folder, key] = process.argv.slice(2);
assert.equal(Boolean(folder), Boolean(key), "Use archive directory and trusted public key together");
async function hash(path) {
    const h = createHash("sha256");
    for await (const data of createReadStream(path)) h.update(data);
    return h.digest("hex");
}
assert.equal(record.release, "BLOCKED");
assert.match(record.functionalBase, /^[0-9a-f]{40}$/);
assert.equal(record.buildInputs.server, record.functionalBase);
assert.deepEqual(Object.keys(record.buildInputs).sort(), Object.keys(products).sort());
assert.match(record.audit.commit, /^[0-9a-f]{40}$/);
assert.deepEqual(record.audit.lockfiles, record.lockfiles);
for (const revision of Object.values(record.buildInputs)) assert.match(revision, /^[0-9a-f]{40}$/);
for (const test of record.tests.observability.tests) assert.ok(statSync(join(root, test)).isFile());
assert.deepEqual(Object.keys(record.lockfiles).sort(), [
    "Cargo.lock",
    "apps/desktop/src-tauri/Cargo.lock",
    "pnpm-lock.yaml",
]);
const idle = record.tests.supervisorIdle;
assert.equal(idle.test, "tests/stability/supervisor-idle.test.mjs");
assert.ok(idle.samples >= 20 && idle.sampledMs >= 9000);
assert.ok(idle.peakKiB > 0 && idle.peakKiB <= 20 * 1024);
assert.ok(record.tests.worker.some((test) => test.startsWith("F05 ")));
assert.equal(record.tests.lostCommitReply.fault, "F18");
for (const entry of [idle, record.tests.lostCommitReply]) assert.ok(statSync(join(root, entry.test)).isFile());
for (const test of record.tests.workerSkipped) assert.ok(!record.tests.worker.includes(test));
for (const path of ["workspace", "mysql", "tauri"]) assert.ok(record.tests.rust[path] > 0);
assert.deepEqual(Object.keys(record.archives).sort(), Object.keys(products).sort());
if (folder) assert.equal(await hash(key), record.publicKeySha256);
for (const [kind, product] of Object.entries(products)) {
    const info = record.archives[kind];
    assert.equal(info.archive, basename(info.archive));
    assert.equal(info.archive, `veriq-${kind}-${product.version}-linux-x64.tar.gz`);
    assert.deepEqual(info.roles, product.roles);
    assert.deepEqual(info.legacyDependencies, []);
    assert.ok(
        info.legacyFiles.every((p) => p === "engines/node_modules/playwright-core/lib/server/electron/loader.js"),
    );
    assert.match(info.sha256, /^[0-9a-f]{64}$/);
    if (!folder) continue;
    const file = join(folder, info.archive);
    assert.equal(statSync(file).size, info.bytes);
    assert.equal(await hash(file), info.sha256);
    assert.equal(await hash(file + ".sig"), info.signature);
    const checksum = readFileSync(file + ".sha256");
    assert.equal(checksum.toString(), info.sha256 + "  " + info.archive + "\n");
    assert.ok(verify(null, checksum, readFileSync(key), readFileSync(file + ".sig")));
}
for (const [file, digest] of Object.entries(record.lockfiles)) assert.equal(await hash(join(root, file)), digest);
const panels = json("tests/visual/desktop/concurrency/inventory.json");
assert.equal(record.tests.simulatedConcurrency, Object.keys(panels.inventory).length);
assert.equal(record.tests.dualApi.length, 118);
assert.equal(record.tests.s3.length, 11);
console.log("Candidate records checked", folder ? "with four signed archives" : "without archive payloads");
