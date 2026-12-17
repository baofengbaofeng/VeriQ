/**
 * Check the display width of every physical source line, including generated contracts, imports and comments.
 * The generator and checker share the same column calculation and never need a syntax parser to evaluate width.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { displayWidth, maximumWidth as MAX_COLUMNS } from "../packages/contracts/scripts/display-width.ts";
import { inventory } from "./source_inventory.mjs";

export { displayWidth, MAX_COLUMNS };

/**
 * Width checks include source with unknown comment syntax and all generated files.
 */
export function sourcePaths(root) {
    return inventory(root).map(({ path }) => path);
}

/**
 * Return each overlong line as a path, one-based line number and column count without retaining source text.
 * Only file newlines split lines. Embedded Unicode separators and form feeds consume columns like other characters.
 */
export function checkSources(root) {
    const violations = [];
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const path of sourcePaths(root)) {
        const lines = decoder.decode(readFileSync(join(root, path))).split(/\r\n?|\n/);
        for (const [index, line] of lines.entries()) {
            const columns = displayWidth(line);
            if (columns > MAX_COLUMNS) violations.push([path, index + 1, columns]);
        }
    }
    return violations;
}

function main() {
    const usage = "Usage: node scripts/line_width.mjs [--root directory]";
    let values;
    try {
        ({ values } = parseArgs({ options: { root: { type: "string" }, help: { type: "boolean", short: "h" } } }));
    } catch {
        console.error(usage);
        return 2;
    }
    if (values.help) {
        console.log(usage);
        return 0;
    }
    let violations;
    try {
        violations = checkSources(resolve(values.root ?? join(import.meta.dirname, "..")));
    } catch {
        // A failed scan is distinct from an ordinary violation. Keep parser and Git diagnostics private.
        console.error("Source display-width check could not read the repository.");
        return 2;
    }
    for (const [path, line, columns] of violations) {
        console.log(`${path}:${line}: display width ${columns} exceeds ${MAX_COLUMNS} columns`);
    }
    if (violations.length) {
        console.log(`Source display-width check failed: ${violations.length} overlong lines.`);
        return 1;
    }
    console.log(`Source display-width check passed: all source lines are within ${MAX_COLUMNS} columns.`);
    return 0;
}

if (import.meta.main) process.exitCode = main();
