/**
 * Cross-check measured modules against the exact shipped runtime. Declared
 * types have no executable lines. An entry launched outside Vitest must
 * remain visible even when its in-process coverage is zero.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(import.meta.dirname, "..");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));

export function compare(directory, files, summary) {
    const expected = files.filter((file) => /\.(ts|mjs)$/.test(file) && !/\.d\.m?ts$/.test(file));
    const measured = Object.entries(summary)
        .filter(([key]) => key !== "total")
        .map(([key, data]) => {
            const path = relative(directory, key).split(sep).join("/");
            const { covered, total } = data.lines;
            assert.ok(Number.isInteger(covered) && covered >= 0 && Number.isInteger(total) && total >= covered, path);
            return { path, covered, total };
        });
    assert.deepEqual(measured.map(({ path }) => path).sort(), expected.sort(), "Runtime coverage inventory differs");
    return measured;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { runtimeFiles } = read(resolve(root, "distribution/products.json"));
    for (const name of ["compiler", "runner-sdk"]) {
        const directory = resolve(root, "packages", name);
        const output = process.argv[2] ? resolve(process.argv[2], name) : resolve(directory, "coverage");
        const files = compare(
            directory,
            runtimeFiles["@veriq/" + name],
            read(resolve(output, "coverage-summary.json")),
        );
        console.log(
            name,
            files.length,
            "measured modules",
            files.filter((row) => !row.covered),
        );
    }
}
