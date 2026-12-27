// Playwright's --list enumerates parameterized tests without starting an installation or a browser.
// A separate list per configuration also exposes files silently lost to testMatch or testIgnore.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const configs = [
    ["web", "playwright.config.ts"],
    ["web", "playwright.interactions.config.ts"],
    ["web", "playwright.polish.config.ts"],
    ["desktop", "playwright.config.ts"],
];

// Use each application's pinned compiler and optional-property rules. Web and
// desktop tests run outside the application source trees checked by pnpm check.
for (const [app, project] of [
    ["web", "tsconfig.json"],
    ["desktop", "tsconfig.desktop.json"],
]) {
    const compiler = createRequire(resolve(root, "../../apps", app, "package.json")).resolve("typescript/bin/tsc");
    execFileSync(process.execPath, [compiler, "--project", join(root, project)], { stdio: "inherit" });
}

function list(app, config) {
    const cwd = resolve(root, "../../apps", app);
    const cli = createRequire(join(cwd, "package.json")).resolve("@playwright/test/cli");
    const env = { ...process.env };
    // Keep the discovery result in memory even when CI persists normal run reports.
    for (const key of Object.keys(env)) if (key.startsWith("PLAYWRIGHT_JSON_OUTPUT_")) delete env[key];
    const output = execFileSync(process.execPath, [cli, "test", "-c", config, "--list", "--reporter=json"], {
        cwd,
        env,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
    });
    const report = JSON.parse(output);
    assert.deepEqual(report.errors, []);
    return report;
}

function owner(file) {
    if (file.startsWith("desktop/")) return "desktop";
    if (file.endsWith(".audit.ts")) return "polish";
    if (file === "browser/components/interactions.spec.ts") return "interactions";
    if (file === "browser/journeys/00-auth.spec.ts") return "installation";
    return "browser";
}

function* specs(suite) {
    yield* suite.specs ?? [];
    for (const child of suite.suites ?? []) yield* specs(child);
}

const expected = new Set(
    ["browser", "desktop"].flatMap((folder) =>
        readdirSync(join(root, folder), { recursive: true })
            .filter((path) => /\.(?:spec|audit|test)\.[cm]?[jt]sx?$/.test(path))
            .map((path) => folder + "/" + path.split(sep).join("/")),
    ),
);
// This suite uses node:test and runs independently in test:polish.
expected.delete("browser/polish/surface-inventory.test.mjs");
const seen = new Set();
const directories = new Set();
const counts = new Map();
for (const [app, config] of configs) {
    const report = list(app, config);
    const fallback = app === "desktop" ? "desktop" : "interactions";
    for (const project of report.config.projects) {
        assert(!directories.has(project.outputDir), "Overlapping output directories across configurations");
        counts.set(project.name || fallback, 0);
    }
    for (const project of report.config.projects) directories.add(project.outputDir);
    for (const suite of report.suites) {
        // Generated cases may report a helper's source location. Ownership follows the entry file.
        const path = relative(root, resolve(report.config.rootDir, suite.file)).split(sep).join("/");
        for (const spec of specs(suite))
            for (const test of spec.tests) {
                const group = test.projectName || fallback;
                // The polish configuration repeats a targeted subset of the interaction suite.
                if (group === "http-dataset") assert.equal(owner(path), "interactions");
                else {
                    assert.equal(owner(path), group, path);
                    seen.add(path);
                }
                assert.equal(test.expectedStatus, "passed", path + " · " + spec.title);
                counts.set(group, counts.get(group) + 1);
            }
    }
}
assert.deepEqual(seen, expected, "Check E2E files missing from discovery or owned by the wrong suite");
for (const [group, count] of counts) {
    assert(count > 0, "Empty E2E project " + group);
    console.log(group, count);
}
// Playwright deletes each run's output directory, including any sibling suite nested below it.
for (const folder of directories)
    for (const other of directories) assert(!other.startsWith(folder + sep), "Nested Playwright output " + other);
