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
assert.equal(
    hash(versions.slice(0, 47).join("\n") + "\n"),
    "eb02ecc72ef28dbcbd7db0d28dad5dbca059c00095c63d3bc6600ba74dfd310d",
);
assert.equal(
    hash(versions.slice(0, 49).join("\n") + "\n"),
    "fb656c0c5af7d2e5596bed11b4b402dbe0ff057d4b42b8f0c706f477433da2b4",
);
assert.equal(versions.length, migrations.length);
assert.ok(recovery.includes("database/mysql/versions.tsv"));
const legacyTables = new Set(["effective_memberships"]);
for (const [i, row] of versions.entries()) {
    const [version, checksum, ...paths] = row.split("\t");
    assert.equal(version, String(i + 1));
    assert.ok(migrations[i].startsWith(version.padStart(4, "0") + "_"));
    assert.deepEqual(paths, [
        "migrations/" + migrations[i] + "/up.sql",
        ...(i === 0 ? ["assets.sql", "intelligence.sql", "identity.sql", "delivery.sql", "plans.sql"] : []),
    ]);
    const sql = paths.map((path) => readFileSync(join(mysql, path), "utf8")).join("\n");
    assert.equal(hash(sql), checksum);
    for (const [, name] of sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)/gi)) {
        if (i < 49) legacyTables.add(name);
        else assert.match(name, /^veriq_(?!veriq_)[a-z][a-z0-9_]*$/);
    }
    if (version === "50") {
        const pairs = [...sql.matchAll(/^    (\w+) TO (\w+)[,;]$/gm)].map(([, from, to]) => [from, to]);
        assert.deepEqual(
            pairs.sort(),
            [...legacyTables].sort().map((name) => [name, "veriq_" + name]),
        );
        assert.match(sql, /SQL SECURITY INVOKER VIEW veriq_effective_memberships AS/);
    }
}
const manifest = readFileSync(join(root, "crates/server/control/src/migrations.rs"), "utf8");
assert.ok(
    manifest.includes("effe69ceac9f61d676a4881db1e00ead6b74b223d1261c8545956917b0501d87") &&
        manifest.includes("d5dc1bd65084bc3a49d7b931dc6dc5b8a6817341819dcc38d82ad9094340a783"),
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
assert.equal(admitted.match(/"[A-Za-z0-9]+"/g).length, 164);
const names = admitted.match(/"[A-Za-z0-9]+"/g);
assert.deepEqual(names, [...new Set(names)].sort(), "Host binary search requires a sorted, unique catalog");
assert.ok(names.includes('"listHttpDatasetConnections"'));
assert.ok(names.includes('"putAttachmentChunk"'));
assert.ok(names.includes('"getAgentWorkspaceForm"'));
assert.ok(names.includes('"listResourceVersionOptions"'));
assert.ok(names.includes('"getResourceVersionOption"'));
