import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { inventory } from "./engine.generated.ts";

export function engineId(platform: string, arch: string) {
    return inventory.targets.find((t) => t.platform === platform && t.nodeArch === arch)?.id;
}
export const engine = engineId(process.platform, process.arch);

interface BrowserBuild {
    name: string;
    revision: string;
    browserVersion: string;
}
export function compatible(node: string, versions: string[], browsers: BrowserBuild[], headless: boolean) {
    const name = headless ? "chromium-headless-shell" : "chromium";
    const build = browsers.find((b) => b.name === name);
    return (
        !!engine &&
        node.split(".")[0] === String(inventory.node) &&
        versions.length === 3 &&
        versions.every((v) => v === inventory.playwright) &&
        build?.revision === String(inventory.chromium) &&
        build.browserVersion === inventory.browserVersion
    );
}

export function installed(headless: boolean) {
    try {
        const test = createRequire(import.meta.url).resolve("@playwright/test/package.json");
        const runner = createRequire(test).resolve("playwright/package.json");
        const core = createRequire(runner).resolve("playwright-core/package.json");
        const versions = [test, runner, core].map((path) => JSON.parse(readFileSync(path, "utf8")).version);
        const builds = JSON.parse(readFileSync(join(dirname(core), "browsers.json"), "utf8"));
        return compatible(process.versions.node, versions, builds.browsers, headless);
    } catch {
        return false;
    }
}
