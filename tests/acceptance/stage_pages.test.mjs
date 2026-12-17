/**
 * Exercise the actual Pages entry point in a checkout containing public and private material.
 * Every file has distinctive bytes so substitutions or accidental copies are visible.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import { writeSource } from "./comment_audit_support.mjs";

const catalog = "guides/browser/catalog.json";
const article = "guides/browser/login.html";
const publicFiles = [
    "assets/branding/veriq-logo.svg",
    "assets/site/home.css",
    "assets/site/home.js",
    "assets/site/copy.js",
    "assets/screenshots/dashboard-en-light.svg",
    "assets/screenshots/dashboard-en-dark.svg",
    "assets/screenshots/dashboard-zh-light.svg",
    "assets/screenshots/dashboard-zh-dark.svg",
    "apps/web/src/styles/fonts/outfit-latin.woff2",
    "apps/web/src/styles/fonts/OFL.txt",
    "assets/site/theme.js",
    "index.html",
    "guides/index.html",
    "guides/index.js",
    "guides/guide.js",
    "guides/guide.css",
    catalog,
    article,
].sort();

function checkout(t) {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "veriq-pages-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const privateFiles = ["guides/browser/draft.html", "guides/desktop/index.html", "assets/screenshots/private.svg"];
    for (const path of [...publicFiles, ...privateFiles]) writeSource(root, path, path);
    writeSource(root, catalog, JSON.stringify([{ pages: [{ id: "login" }] }]));
    return root;
}

function stage(root, ...args) {
    const script = resolve(import.meta.dirname, "../../scripts/stage_pages.mjs");
    return spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8" });
}

function assertRejected(root) {
    const result = stage(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Cannot stage Pages/);
    assert.equal(existsSync(join(root, "_site")), false);
}

for (const output of [[], ["custom-site"]]) {
    test(`stage only cataloged public bytes in ${output[0] ?? "_site"}`, (t) => {
        const root = checkout(t);
        const result = stage(root, ...output);
        assert.equal(result.status, 0, result.stderr);
        const site = join(root, output[0] ?? "_site");
        const files = readdirSync(site, { recursive: true }).filter((path) => statSync(join(site, path)).isFile());
        assert.deepEqual(files.map((path) => path.split(sep).join("/")).sort(), publicFiles);
        assert.deepEqual(result.stdout.trim().split("\n"), publicFiles);
        for (const path of publicFiles)
            assert.deepEqual(readFileSync(join(site, path)), readFileSync(join(root, path)));
    });
}

// Missing and duplicate articles must prevent publication even when every other file is valid.
for (const ids of [["login", "login"], ["../login"], ["missing"], ["login\n"], [12], []]) {
    test(`reject invalid catalog ${JSON.stringify(ids)}`, (t) => {
        const root = checkout(t);
        writeSource(root, catalog, JSON.stringify([{ pages: ids.map((id) => ({ id })) }]));
        assertRejected(root);
    });
}

test("missing dashboard variant leaves no public or temporary output", (t) => {
    const root = checkout(t);
    unlinkSync(join(root, "assets/screenshots/dashboard-zh-dark.svg"));
    const before = readdirSync(root);
    assertRejected(root);
    assert.deepEqual(readdirSync(root), before);
});

// Valid bytes do not authorize a linked source file or ancestor, even when the link stays inside the checkout.
for (const path of [
    catalog,
    article,
    "guides/browser",
    "assets/site/home.css",
    "assets/screenshots",
    "apps/web/src/styles/fonts",
]) {
    test(`refuse links at ${path}`, (t) => {
        const root = checkout(t);
        const moved = join(root, "original");
        renameSync(join(root, path), moved);
        symlinkSync(moved, join(root, path), statSync(moved).isDirectory() ? "junction" : "file");
        assertRejected(root);
    });
}

test("preserve a stale output directory for inspection", (t) => {
    const root = checkout(t);
    const site = join(root, "_site");
    mkdirSync(site);
    writeFileSync(join(site, "leftover"), "old site");
    assert.equal(stage(root).status, 1);
    assert.deepEqual(readdirSync(site), ["leftover"]);
    assert.equal(readFileSync(join(site, "leftover"), "utf8"), "old site");
});

test("refuse an output directory with a linked parent", (t) => {
    const root = checkout(t);
    symlinkSync(join(root, "guides"), join(root, "linked"), "junction");
    assert.equal(stage(root, "linked/site").status, 1);
    assert.equal(existsSync(join(root, "guides/site")), false);
});
