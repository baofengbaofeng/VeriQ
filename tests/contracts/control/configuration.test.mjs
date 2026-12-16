import { createHash } from "node:crypto";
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
const mysql = join(root, "database/mysql");
const versions = readFileSync(join(mysql, "versions.tsv"), "utf8").trimEnd().split("\n");
const migrations = readdirSync(join(mysql, "migrations")).sort();
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
// Independently pinned from the original 47 include_str inputs and separators.
assert.equal(hash(versions.slice(0, 47).join("\n") + "\n"), "eb02ecc72ef28dbcbd7db0d28dad5dbca059c00095c63d3bc6600ba74dfd310d");
assert.equal(versions.length, migrations.length);
assert.ok(recovery.includes("database/mysql/versions.tsv"));
for (const [i, row] of versions.entries()) {
    const [version, checksum, ...paths] = row.split("\t");
    assert.equal(version, String(i + 1));
    assert.ok(migrations[i].startsWith(version.padStart(4, "0") + "_"));
    assert.deepEqual(paths, [
        "migrations/" + migrations[i] + "/up.sql",
        ...(i === 0 ? ["assets.sql", "intelligence.sql", "identity.sql", "delivery.sql", "plans.sql"] : []),
    ]);
    assert.equal(hash(paths.map((path) => readFileSync(join(mysql, path), "utf8")).join("\n")), checksum);
}
const manifest = readFileSync(join(root, "crates/server/control/src/maintenance.rs"), "utf8");
assert.ok(
    manifest.includes("00e07f2e61366ad73187342b2474b14be2bb121673c392cc2f68e39f47f93603"),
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
