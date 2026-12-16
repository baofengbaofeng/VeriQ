import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
const root = fileURLToPath(new URL("../", import.meta.url));
const engineInventory = resolve(
    root,
    process.env.VERIQ_TEST_ENGINE_INVENTORY ?? ".superpowers/cache/t11/release/inventory.json",
);
const namedSpecs = process.argv.filter((arg) => arg.endsWith(".spec.ts"));
const editorSuite =
    namedSpecs.length === 0 ||
    namedSpecs.some(
        (arg) =>
            arg.includes("case-publish") ||
            arg.includes("ai.spec") ||
            arg.includes("bundles.spec") ||
            arg.includes("execution-plans.spec"),
    );
const webPort = Number(process.env.VERIQ_TEST_WEB_PORT ?? "5173");
const origin = "http://127.0.0.1:" + webPort;
export default defineConfig({
    testDir: "../../tests/e2e/browser",
    projects: [
        { name: "installation", testMatch: "**/journeys/00-auth.spec.ts" },
        {
            name: "browser",
            testIgnore: ["**/interactions.spec.ts", "**/journeys/00-auth.spec.ts"],
            dependencies: ["installation"],
        },
    ],
    workers: 1,
    retries: 0,
    outputDir: "../.superpowers/cache/t02/browser-results",
    use: {
        actionTimeout: 20_000,
        screenshot: "only-on-failure",
        viewport: { width: 1280, height: 800 },
        baseURL: origin,
        ...(process.env.VERIQ_TEST_CHROMIUM
            ? { launchOptions: { executablePath: process.env.VERIQ_TEST_CHROMIUM } }
            : {}),
    },
    webServer: [
        {
            command:
                (editorSuite ? "node tests/e2e/browser/support/prepare-editor-agent.mjs && " : "") +
                (process.env.VERIQ_TEST_DYLD_LIBRARY_PATH ? 'DYLD_LIBRARY_PATH="$VERIQ_TEST_DYLD_LIBRARY_PATH" ' : "") +
                "UV_CACHE_DIR=/tmp/veriq-t02-uv uv run --project srv --frozen --no-sync " +
                "python srv/tests/auth/browser_server.py",
            env: editorSuite
                ? {
                      VERIQ_TEST_ENGINE_INVENTORY: engineInventory,
                  }
                : {},
            cwd: "..",
            timeout: 120_000,
            url: "http://127.0.0.1:" + (process.env.VERIQ_TEST_API_PORT ?? "8888") + "/api/v1/setup",
            reuseExistingServer: false,
        },
        {
            command: "node node_modules/vite/bin/vite.js --port " + webPort,
            url: origin,
            reuseExistingServer: false,
        },
    ],
});
