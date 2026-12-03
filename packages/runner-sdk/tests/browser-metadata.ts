import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * Resolves the actually used browser metadata from the same Playwright test dependency, so the workspace's
 * dependency hoisting does not decide the version check result.
 */
export function pinnedChromiumVersion(): string {
    const require = createRequire(import.meta.url);
    const testRequire = createRequire(require.resolve("@playwright/test/package.json"));
    const playwrightRequire = createRequire(testRequire.resolve("playwright/package.json"));
    const root = dirname(playwrightRequire.resolve("playwright-core/package.json"));
    const metadata = JSON.parse(readFileSync(join(root, "browsers.json"), "utf8"));
    const version = metadata.browsers.find((entry: { name: string }) => entry.name === "chromium")?.browserVersion;
    if (typeof version !== "string" || !version) throw new Error("Pinned Chromium version unavailable");
    return version;
}
