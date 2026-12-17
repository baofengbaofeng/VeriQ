/**
 * Prepare the homepage and cataloged browser help as a single GitHub Pages upload.
 * The allowlist deliberately excludes draft articles, the desktop guides and unregistered screenshots.
 */

import {
    copyFileSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const catalog = "guides/browser/catalog.json";
const publicFiles = [
    "guides/index.html",
    catalog,
    "guides/guide.css",
    "guides/guide.js",
    "guides/index.js",
    "index.html",
    "assets/site/theme.js",
    "assets/site/home.js",
    "assets/site/copy.js",
    "assets/screenshots/dashboard-en-light.svg",
    "assets/screenshots/dashboard-en-dark.svg",
    "assets/screenshots/dashboard-zh-light.svg",
    "assets/screenshots/dashboard-zh-dark.svg",
    "apps/web/src/styles/fonts/outfit-latin.woff2",
    "apps/web/src/styles/fonts/OFL.txt",
    "assets/site/home.css",
    "assets/branding/veriq-logo.svg",
];

// Check each ancestor before descending so an ordinary file reached via a linked parent is also rejected.
// A missing destination is expected. Special nodes must never enter the copy or directory traversal.
function safePath(path) {
    const parent = dirname(path);
    if (parent !== path) safePath(parent);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info?.isSymbolicLink()) throw new Error("Unsafe linked release path");
    if (info && !info.isDirectory() && !info.isFile()) throw new Error("Unsafe special release path");
    return info;
}

function expectedFiles(source) {
    const path = join(source, catalog);
    safePath(path);
    const groups = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)));
    if (!Array.isArray(groups) || !groups.length) throw new Error("Invalid browser guide catalog");
    const expected = new Set(publicFiles);
    for (const group of groups) {
        if (!Array.isArray(group?.pages) || !group.pages.length) throw new Error("Invalid browser guide group");
        for (const page of group.pages) {
            const id = page?.id;
            if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,79}$/.test(id)) {
                throw new Error("Invalid browser guide identifier");
            }
            const article = `guides/browser/${id}.html`;
            if (expected.has(article)) throw new Error("Duplicate browser guide document");
            expected.add(article);
        }
    }
    return [...expected].sort();
}

// Include hidden files and validate directory names before descending. URL metacharacters can alter resolution.
function* stagedFiles(root, prefix = "") {
    for (const name of readdirSync(join(root, prefix))) {
        if (/[\\%?#:]/.test(name)) throw new Error("Unsafe release filename");
        const path = prefix + name;
        if (safePath(join(root, path)).isDirectory()) yield* stagedFiles(root, `${path}/`);
        else yield path;
    }
}

/**
 * Build beside the output so the final rename publishes one complete and verified tree.
 * Preserve any prior output for inspection and reclaim only the private staging directory on failure.
 */
export function stagePages(source, output) {
    source = resolve(source);
    output = resolve(output);
    if (safePath(output)) throw new Error(`Pages output already exists: ${output}`);
    const expected = expectedFiles(source);
    const temporary = mkdtempSync(join(dirname(output), ".veriq-pages-"));
    try {
        const site = join(temporary, "site");
        for (const name of expected) {
            const origin = join(source, name);
            safePath(origin);
            const target = join(site, name);
            mkdirSync(dirname(target), { recursive: true });
            copyFileSync(origin, target);
        }
        const actual = [...stagedFiles(site)].sort();
        if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) {
            throw new Error("Staged Pages inventory differs from the catalog and homepage files");
        }
        renameSync(site, output);
        return expected;
    } finally {
        rmSync(temporary, { recursive: true, force: true });
    }
}

function main() {
    const usage = "Usage: node scripts/stage_pages.mjs [output]";
    let args;
    try {
        args = parseArgs({ allowPositionals: true, options: { help: { type: "boolean", short: "h" } } });
    } catch {
        console.error(usage);
        return 2;
    }
    if (args.values.help) {
        console.log(usage);
        return 0;
    }
    if (args.positionals.length > 1) {
        console.error(usage);
        return 2;
    }
    try {
        console.log(stagePages(process.cwd(), args.positionals[0] ?? "_site").join("\n"));
        return 0;
    } catch (error) {
        console.error(`Cannot stage Pages: ${error.message}`);
        return 1;
    }
}

if (import.meta.main) process.exitCode = main();
