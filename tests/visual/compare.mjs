/**
 * Compare the lossless PNG and the accessible tree, keyboard focus and measured boxes separately.
 * Nothing is masked. A new entry may only ship after its exact bounds have been reviewed under UI05.
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

const [target, directory] = process.argv.slice(2);
if (!["web", "web-control", "desktop", "panel"].includes(target) || !directory)
    throw Error("Usage: node tests/visual/compare.mjs web|web-control|desktop|panel <capture directory>");
const path = target === "panel" ? "desktop/concurrency" : `${target}/baseline`;
const original = fileURLToPath(new URL(target === "web-control" ? "./web/baseline" : `./${path}`, import.meta.url));
const manifest = async (dir) => JSON.parse(await readFile(join(dir, "inventory.json"), "utf8"));
const expected = await manifest(original);
const actual = await manifest(directory);
// The Rust transport probe checks exactly nine unchanged references. Never
// modify the full baseline or infer the required subset from candidate output.
const subset = target === "web-control";
if (subset) {
    const keys = ["language-menu-en-light-1280-1x"];
    for (const profile of ["en-light-1280-1x", "zh-dark-1440-1x", "zh-light-1024-1x", "en-dark-1280-2x"]) {
        keys.push(`login-${profile}`, `runtimes-${profile}`);
    }
    expected.inventory = Object.fromEntries(keys.map((key) => [key, expected.inventory[key]]));
}
const changes = [];
if (!isDeepStrictEqual(expected.environment, actual.environment))
    changes.push("Environment, font or native lifecycle mismatch");
const files = new Set(["inventory.json"]);
for (const [name, entry] of Object.entries(expected.inventory)) {
    if (actual.inventory[name]?.interaction !== entry.interaction) changes.push(`${name} interaction changed`);
    for (const type of ["png", "structure"]) {
        const filename = name + (type === "png" ? ".png" : ".txt");
        files.add(filename);
        for (const root of [original, directory]) {
            const bytes = await readFile(join(root, filename));
            const digest = createHash("sha256").update(bytes).digest("hex");
            if (digest !== entry[type] || digest !== actual.inventory[name]?.[type])
                changes.push(`${filename} changed or does not match the inventory`);
        }
    }
}
if (!isDeepStrictEqual(new Set(Object.keys(expected.inventory)), new Set(Object.keys(actual.inventory))))
    changes.push("Scenario inventory changed");
for (const root of subset ? [directory] : [original, directory]) {
    if (!isDeepStrictEqual(new Set(await readdir(root)), files)) changes.push(`File inventory changed in ${root}`);
}
if (changes.length) throw Error([...new Set(changes)].join("\n"));
console.log(`${target}: ${Object.keys(expected.inventory).length} identical UI snapshots`);
