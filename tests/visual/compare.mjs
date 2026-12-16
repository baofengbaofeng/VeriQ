/**
 * Compare the lossless PNG and the accessible tree, keyboard focus and measured boxes separately.
 * Nothing is masked. A new entry may only ship after its exact bounds have been reviewed under UI05.
 */
import { readFile, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

const [target, directory, reference, ...extra] = process.argv.slice(2);
if (!directory || extra.length || !(target === "panel" ? !reference : target === "web" && reference))
    throw Error("Usage: node tests/visual/compare.mjs panel <capture> | web <capture> <independent capture>");
const original = target === "panel" ? fileURLToPath(new URL("./desktop/concurrency", import.meta.url)) : reference;
if ((await realpath(original)) === (await realpath(directory))) throw Error("Use two distinct capture directories");
const manifest = async (dir) => JSON.parse(await readFile(join(dir, "inventory.json"), "utf8"));
const expected = await manifest(original);
const actual = await manifest(directory);
const count = target === "panel" ? 17 : 52;
if (Object.keys(expected.inventory).length !== count) throw Error(`Expected ${count} ${target} states`);
const changes = [];
if (!isDeepStrictEqual(expected.environment, actual.environment))
    changes.push("Environment, font or native lifecycle mismatch");
const files = new Set(["inventory.json"]);
for (const [name, entry] of Object.entries(expected.inventory)) {
    if (!/^[a-z0-9-]+$/.test(name)) throw Error("Invalid snapshot name");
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
for (const root of [original, directory]) {
    if (!isDeepStrictEqual(new Set(await readdir(root)), files)) changes.push(`File inventory changed in ${root}`);
}
if (changes.length) throw Error([...new Set(changes)].join("\n"));
console.log(`${target}: ${Object.keys(expected.inventory).length} identical UI snapshots`);
