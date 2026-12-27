/**
 * Compare the lossless PNG and the accessible tree, keyboard focus and measured boxes separately.
 * Compare all visible regions and reject extra files or missing scenarios.
 */
import { readFile, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { checkInventory, scenarioPlan } from "./scenarios.mjs";

const [target, directory, original, ...extra] = process.argv.slice(2);
if (!["panel", "web"].includes(target) || !directory || !original || extra.length)
    throw Error("Usage: node tests/visual/compare.mjs panel|web <capture> <independent capture>");
if ((await realpath(original)) === (await realpath(directory))) throw Error("Use two distinct capture directories");
const manifest = async (dir) => JSON.parse(await readFile(join(dir, "inventory.json"), "utf8"));
const expected = await manifest(original);
const actual = await manifest(directory);
if (!expected.captureId || !actual.captureId || expected.captureId === actual.captureId)
    throw Error("Independent capture IDs required");
const plan = await scenarioPlan(target);
for (const capture of [expected, actual]) {
    checkInventory(plan.expected, capture.inventory);
    const { platform, fonts, system, kernel, architecture, browser, playwright, clock, timezone } = capture.environment;
    if (
        !["linux", "darwin"].includes(platform) ||
        !system ||
        !kernel ||
        !architecture ||
        !browser ||
        !playwright ||
        !clock ||
        timezone !== "UTC"
    )
        throw Error("Missing platform or browser evidence");
    const roles = ["cjk", "latin", "mono", "outfit"];
    if (platform === "darwin") roles.push("system", "arial");
    for (const role of roles) {
        if (!/^[0-9a-f]{64}$/.test(fonts?.[role])) throw Error(`Missing font fingerprint: ${role}`);
    }
}
const changes = [];
if (!isDeepStrictEqual(expected.environment, actual.environment))
    changes.push("Environment, font or native lifecycle mismatch");
const files = new Set(["inventory.json"]);
for (const [name, entry] of Object.entries(expected.inventory)) {
    if (!/^[a-z0-9-]+$/.test(name)) throw Error("Invalid snapshot name");
    if (typeof entry.interaction !== "string" || !entry.interaction.trim())
        throw Error(`Missing interaction for ${name}`);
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
for (const root of [original, directory]) {
    if (!isDeepStrictEqual(new Set(await readdir(root)), files)) changes.push(`File inventory changed in ${root}`);
}
if (changes.length) throw Error([...new Set(changes)].join("\n"));
console.log(`${target}: ${Object.keys(expected.inventory).length} identical UI snapshots`);
