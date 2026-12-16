/**
 * The real component regression starts its own development server and verifies drawer interaction with
 * production components and styles, introducing no database, engine, or full business initialization.
 * Output is isolated to an ignored cache directory so continuous integration can retain screenshots, traces,
 * and structured results on failure.
 * The main business configuration explicitly excludes the cases corresponding to this file, so this config is
 * the only browser entry for this component slice.
 */
import { defineConfig } from "@playwright/test";

const webPort = Number(process.env.VERIQ_TEST_WEB_PORT ?? process.env.VERIQ_INTERACTIONS_PORT ?? "5173");
const origin = "http://127.0.0.1:" + webPort;
export default defineConfig({
    testDir: "../../tests/e2e/browser/components",
    testMatch: "interactions.spec.ts",
    workers: 1,
    retries: 0,
    outputDir: "../.superpowers/cache/r02-web-components/results",
    reporter: [["list"], ["junit", { outputFile: "../.superpowers/cache/r02-web-components/junit.xml" }]],
    use: {
        baseURL: origin,
        launchOptions: { executablePath: process.env.VERIQ_TEST_CHROMIUM },
        channel: process.env.VERIQ_BROWSER_CHANNEL,
        viewport: { width: 1280, height: 800 },
        actionTimeout: 5_000,
        screenshot: "only-on-failure",
        trace: "retain-on-failure",
    },
    webServer: {
        command: "node node_modules/vite/bin/vite.js --host 127.0.0.1 --port " + webPort,
        url: origin + "/tests/interaction-fixture.html",
        reuseExistingServer: false,
    },
});
