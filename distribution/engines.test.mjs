import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import products from "./products.json" with { type: "json" };
import { javascript } from "./release.mjs";
import { native, portable } from "./platform.mjs";

test("isolated products contain only pinned workspace files and resolve the same SDK in either order", (t) => {
    const root = fs.mkdtempSync(join(tmpdir(), "veriq-engines-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let baseline;
    for (const name of native.platform === "linux" ? ["server", "runtime", "desktop"] : ["runtime", "desktop"]) {
        const stage = join(root, name);
        const entries = products[name].packages;
        javascript(name === "desktop" ? entries.toReversed() : entries, stage, new Map());
        const digest = {};
        for (const [pkg, files] of Object.entries(products.runtimeFiles)) {
            const short = pkg.split("/")[1];
            const base = join(stage, "engines", entries.includes(short) ? "packages/" + short : "node_modules/" + pkg);
            const actual = fs
                .readdirSync(base, { recursive: true })
                .filter((path) => fs.statSync(join(base, path)).isFile());
            assert.deepEqual(actual.map(portable).sort(), [...files].sort());
            for (const path of files)
                digest[pkg + "/" + path] = createHash("sha256")
                    .update(fs.readFileSync(join(base, path)))
                    .digest("hex");
        }
        assert(!fs.existsSync(join(stage, "engines/packages/runner-sdk")));
        if (baseline) assert.deepEqual(digest, baseline);
        baseline = digest;
    }
});
