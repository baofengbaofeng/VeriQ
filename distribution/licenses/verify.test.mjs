// Pin the supplemental notice to the package files compared between the two
// npm tarballs. The verification job uses only the frozen pnpm installation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "../..");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

test("the supplemental MIT notice matches the compared react-remove-scroll-bar payload", () => {
    const name = "react-remove-scroll-bar";
    const version = "2.3.8";
    const extra = json(join(import.meta.dirname, "supplements.json"))["pkg:npm/" + name + "@" + version];
    assert.equal(extra.directory, name);
    const dir = join(import.meta.dirname, "upstream", name);
    const comparison = json(join(dir, "comparison.json"));
    assert.equal(comparison.package, name);
    assert.equal(comparison.licenseSha256, digest(join(dir, "LICENSE")));
    const lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
    assert.ok(
        lock.includes(
            "  " + name + "@" + version + ":\n    resolution: {integrity: " + comparison.tarballs[version] + "}",
        ),
    );
    const modules = join(root, "node_modules/.pnpm");
    const installed = readdirSync(modules).filter((entry) => entry.startsWith(name + "@"));
    assert.ok(installed.length > 0);
    for (const entry of installed) {
        const pkg = join(modules, entry, "node_modules", name);
        const meta = json(join(pkg, "package.json"));
        assert.deepEqual([meta.name, meta.version, meta.license], [name, version, "MIT"]);
        const files = readdirSync(pkg, { recursive: true, withFileTypes: true });
        const hashes = {};
        for (const file of files) {
            if (file.isDirectory()) continue;
            assert.ok(file.isFile());
            const path = join(file.parentPath, file.name);
            const relative = path.slice(pkg.length + 1).replaceAll("\\", "/");
            if (relative !== "package.json") hashes[relative] = digest(path);
        }
        assert.deepEqual(hashes, comparison.identicalPayloadSha256);
    }
});
