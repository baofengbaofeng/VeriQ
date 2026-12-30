import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { inventory } from "./engine.generated.ts";

/**
 * Resolve the inventory key for the platform and Node architecture as a pair. An unsupported pair has
 * no fallback ID and cannot participate in the READY handshake.
 */
export function engineId(platform: string, arch: string) {
    return inventory.targets.find((t) => t.platform === platform && t.nodeArch === arch)?.id;
}
/**
 * Identify the Worker build target advertised to the supervisor. Local dependency and browser checks
 * still run at activation.
 */
export const engine = engineId(process.platform, process.arch);

/**
 * Fields read from the installed Playwright browser inventory. The package revision identifies the
 * distribution and the browser version is compared again with the launched process.
 */
interface BrowserBuild {
    name: string;
    revision: string;
    browserVersion: string;
}
/**
 * Require the pinned Node major, all three Playwright package versions and the selected browser
 * distribution to agree with the generated inventory. A matching full browser cannot stand in for a
 * mismatched headless shell.
 */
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

/**
 * Follow the dependency chain used by this Worker from the test package through the runner to its core
 * package. Resolving all three from the working directory could inspect unrelated copies in a workspace
 * with several installations.
 */
export function installed(headless: boolean) {
    try {
        const test = createRequire(import.meta.url).resolve("@playwright/test/package.json");
        const runner = createRequire(test).resolve("playwright/package.json");
        const core = createRequire(runner).resolve("playwright-core/package.json");
        const versions = [test, runner, core].map((path) => JSON.parse(readFileSync(path, "utf8")).version);
        const builds = JSON.parse(readFileSync(join(dirname(core), "browsers.json"), "utf8"));
        return compatible(process.versions.node, versions, builds.browsers, headless);
    } catch {
        // A missing or unreadable manifest leaves compatibility unknown. Fail before launching a browser or
        // evaluating any case code.
        return false;
    }
}
