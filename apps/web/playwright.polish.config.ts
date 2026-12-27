import { defineConfig } from "@playwright/test";

// Isolated component and HTTP fixtures. The business installation and its database are never started here.
const port = Number(process.env.VERIQ_POLISH_PORT ?? "5198");
const baseURL = "http://127.0.0.1:" + port;
export default defineConfig({
    testDir: "../../tests/e2e/browser/polish",
    projects: [
        { name: "polish", testMatch: "**/*.audit.ts" },
        {
            name: "http-dataset",
            testDir: "../../tests/e2e/browser/components",
            testMatch: "interactions.spec.ts",
            grep: /HTTP (tree detail|version pickers|dataset read-only|request |parameter,|TABLE fields|TREE fields)/,
        },
    ],
    workers: 1,
    retries: 0,
    timeout: 120000,
    outputDir: "test-results/polish/run",
    reporter: [["list"], ["html", { outputFolder: "test-results/polish/report", open: "never" }]],
    updateSnapshots: "none",
    snapshotPathTemplate: "{testDir}/snapshots/{platform}/{arg}{ext}",
    use: {
        baseURL,
        locale: "en-US",
        reducedMotion: "reduce",
        actionTimeout: 8000,
        viewport: { width: 1280, height: 800 },
        ...(process.env.VERIQ_TEST_CHROMIUM
            ? { launchOptions: { executablePath: process.env.VERIQ_TEST_CHROMIUM } }
            : {}),
    },
    webServer: {
        command: "node node_modules/vite/bin/vite.js --strictPort --host 127.0.0.1 --port " + port,
        url: baseURL + "/component-preview",
        reuseExistingServer: false,
    },
});
