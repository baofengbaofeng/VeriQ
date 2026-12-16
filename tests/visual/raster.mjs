// Investigate UI05 raster differences without masking any pixels or replacing
// the baseline. A reference match is evidence for review, never a waiver.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [output, candidate, ...references] = process.argv.slice(2);
assert(
    output && candidate && references.length >= 2,
    "Supply fresh output, candidate and at least two original captures",
);
const baseline = fileURLToPath(new URL("./web/baseline/", import.meta.url));
const require = createRequire(new URL("../../apps/web/package.json", import.meta.url));
// Use the PNG decoder from the same pinned Playwright installation as capture.mjs.
const { PNG } = require(join(dirname(require.resolve("playwright-core/package.json")), "lib/utilsBundle.js"));
const directories = [baseline, candidate, ...references];
const manifests = await Promise.all(
    directories.map(async (dir) => JSON.parse(await readFile(join(dir, "inventory.json"), "utf8"))),
);
const [gold] = manifests;
const states = ["language-menu-en-light-1280-1x"];
for (const profile of ["en-light-1280-1x", "zh-dark-1440-1x", "zh-light-1024-1x", "en-dark-1280-2x"]) {
    states.push("login-" + profile, "runtimes-" + profile);
}
for (const entry of manifests.slice(1)) {
    assert.deepEqual(entry.environment, gold.environment);
    assert.deepEqual(Object.keys(entry.inventory).sort(), [...states].sort());
}
await mkdir(output);
const results = {};
for (const name of states) {
    const item = gold.inventory[name];
    const captures = await Promise.all(
        directories.map(async (dir, index) => {
            const info = manifests[index].inventory[name];
            assert.equal(info.interaction, item.interaction, name);
            assert.equal(info.structure, item.structure, name);
            const verify = async (extension, hash) => {
                const bytes = await readFile(join(dir, name + extension));
                assert.equal(createHash("sha256").update(bytes).digest("hex"), hash, name);
                return bytes;
            };
            await verify(".txt", info.structure);
            return PNG.sync.read(await verify(".png", info.png));
        }),
    );
    const [original, actual, ...samples] = captures;
    const { width, height } = original;
    for (const png of captures) assert.deepEqual([png.width, png.height], [width, height]);
    const diff = new PNG({ width, height });
    diff.data.fill(0);
    let changed = 0;
    let unseen = 0;
    let maxDelta = 0;
    const pixels = [];
    for (let i = 0; i < original.data.length; i += 4) {
        const before = original.data.readUInt32BE(i);
        const after = actual.data.readUInt32BE(i);
        if (before === after) continue;
        changed++;
        const seen = samples.some((image) => image.data.readUInt32BE(i) === after);
        if (!seen) unseen++;
        for (let c = i; c < i + 4; c++) maxDelta = Math.max(maxDelta, Math.abs(original.data[c] - actual.data[c]));
        // Amber indicates an exact RGBA value seen at this coordinate in an
        // original capture. Red indicates a difference unique to the candidate.
        diff.data.writeUInt32BE(seen ? 0xffa000ff : 0xe00000ff, i);
        if (pixels.length < 256) pixels.push([(i / 4) % width, Math.floor(i / 4 / width), before, after, seen]);
    }
    results[name] = {
        structure: item.structure,
        hashes: manifests.map((doc) => doc.inventory[name].png),
        changed,
        unseen,
        maxDelta,
        pixels,
    };
    if (changed) await writeFile(join(output, name + ".png"), PNG.sync.write(diff), { flag: "wx" });
}
const data = { environment: gold.environment, results };
await writeFile(join(output, "review.json"), JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
for (const [name, { changed, unseen, maxDelta }] of Object.entries(results)) {
    if (!changed) continue;
    console.log(name, { changed, unseen, maxDelta });
    process.exitCode = 1;
}
