import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");

// Keep the aggregate connection budget and the per-role defaults aligned with the server.
const connections = {
    control: "crates/server/control/src/pools.rs",
    configuration: "VERIQ_MYSQL_POOLS",
    defaults: { api: 12, runtime: 6, transfer: 3, ai: 3 },
};
const limits = readFileSync(join(root, connections.control), "utf8");
assert.ok(limits.includes(connections.configuration));
for (const [lane, limit] of Object.entries(connections.defaults)) {
    assert.ok(limits.includes(lane + ": " + limit + ","));
}
assert.equal(
    Object.values(connections.defaults).reduce((sum, n) => sum + n, 0),
    24,
);

// Require every MySQL revision in both startup and disaster recovery.
const recovery = readFileSync(join(root, "tests/integration/distributed/recovery.sh"), "utf8");
const manifest = readFileSync(join(root, "crates/server/control/src/maintenance.rs"), "utf8");
const migrations = readdirSync(join(root, "database/mysql/migrations")).sort();
assert.ok(migrations.length > 0);
assert.ok(manifest.includes("const MIGRATIONS: [(i64, &str); " + migrations.length + "]"));
for (const [i, migration] of migrations.entries()) {
    assert.ok(migration.startsWith(String(i + 1).padStart(4, "0") + "_"), migration);
    const path = "database/mysql/migrations/" + migration + "/up.sql";
    assert.ok(manifest.includes(path), path);
    assert.ok(recovery.includes(path.slice("database/mysql/".length, -4)), path);
    assert.ok(readFileSync(join(root, path), "utf8").trim());
}
assert.ok(
    manifest.includes("87d56c94233075467cd416c1b80d9a4e89aa6a8634af0f98753d9fc268c10686"),
    "Review the schema fingerprint when upgrading",
);
const installer = readFileSync(join(root, "deploy/standalone/install-oracle.sh"), "utf8");
assert.ok(
    installer.includes("c5e97765e633ad02597b8274c35efe5c10bd249a3285e34ee58fa7b318243225"),
    "Oracle installer checksum",
);
const admitted = readFileSync(join(root, "apps/desktop/src-tauri/src/operations.rs"), "utf8")
    .split("const ALLOWED:")[1]
    .split("];")[0];
assert.equal(admitted.match(/"[A-Za-z0-9]+"/g).length, 150);
const names = admitted.match(/"[A-Za-z0-9]+"/g);
assert.deepEqual(names, [...new Set(names)].sort(), "Host binary search requires a sorted, unique catalog");
assert.ok(names.includes('"putAttachmentChunk"'));
