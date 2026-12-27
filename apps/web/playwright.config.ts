import { defineConfig } from "@playwright/test";
const webPort = Number(process.env.VERIQ_TEST_WEB_PORT ?? "5173");
const origin = "http://127.0.0.1:" + webPort;
export default defineConfig({
    testDir: "../../tests/e2e/browser",
    projects: [
        { name: "installation", testMatch: "**/journeys/00-auth.spec.ts" },
        {
            name: "browser",
            // The polish command runs the inventory's node:test suite in its own process.
            testIgnore: [
                "**/interactions.spec.ts",
                "**/journeys/00-auth.spec.ts",
                "**/polish/surface-inventory.test.mjs",
            ],
            dependencies: ["installation"],
        },
    ],
    workers: 1,
    retries: 0,
    // The runner clears this directory. Preserve component, polish and manual review evidence.
    outputDir: "test-results/browser",
    use: {
        actionTimeout: 20_000,
        screenshot: "only-on-failure",
        viewport: { width: 1280, height: 800 },
        baseURL: origin,
        ...(process.env.VERIQ_TEST_CHROMIUM
            ? { launchOptions: { executablePath: process.env.VERIQ_TEST_CHROMIUM } }
            : {}),
    },
    // The test installation owns MySQL, object storage and the API. Never
    // initialize a database or load test credentials in a browser process.
    webServer: {
        command:
            "node ../../tests/e2e/browser/support/prepare-editor-agent.mjs && " +
            "node node_modules/vite/bin/vite.js --strictPort --port " +
            webPort,
        url: origin,
        reuseExistingServer: false,
    },
});
