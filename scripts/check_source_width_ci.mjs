/**
 * Report the entire source inventory, including immutable SQL. A migration
 * already applied to a database must retain its exact bytes. CI pins that
 * history separately so a new migration cannot inherit its width debt.
 * The strict local check continues to report every violation as an error.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkSources, MAX_COLUMNS } from "./line_width.mjs";

const versionCount = 55;
const manifestDigest = "952ac968936c9fbc38cb74f720c4623dca98afbd2d2b6953a9a20490dbfc3c35";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Reproduce the byte sequence used by crates/server/control/build.rs.
// Version one joins six inputs with one additional LF between each pair.
export function frozenInputs(root) {
    const folder = "database/mysql/";
    const rows = readFileSync(join(root, folder, "versions.tsv"), "utf8").split("\n").slice(0, versionCount);
    if (sha256(rows.join("\n") + "\n") !== manifestDigest) {
        throw new Error("Released migration manifest changed");
    }
    const paths = new Set();
    for (const row of rows) {
        const [version, digest, ...files] = row.split("\t");
        const sql = files.map((file) => readFileSync(join(root, folder, file), "utf8")).join("\n");
        if (sha256(sql) !== digest) throw new Error("Released SQL changed at version " + version);
        for (const file of files) paths.add(folder + file);
    }
    return paths;
}

// Never log source text. A file name alone cannot qualify a new input as frozen.
export function reportWidth(root, report = console.log) {
    const released = frozenInputs(root);
    const violations = checkSources(root);
    let immutable = 0;
    for (const [path, line, columns] of violations) {
        const frozen = released.has(path);
        if (frozen) immutable++;
        const reason = frozen ? "immutable migration" : "source";
        report(path + ":" + line + " (" + reason + ") " + columns + " columns exceed " + MAX_COLUMNS);
    }
    report("Overlong lines " + violations.length + ", including " + immutable + " in released SQL");
    return violations.length - immutable;
}

if (import.meta.main) {
    const errors = reportWidth(resolve(import.meta.dirname, ".."));
    if (errors) process.exitCode = 1;
}
