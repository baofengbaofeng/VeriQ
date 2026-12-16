import { defineConfig } from "@playwright/test";
/**
 * The standalone browser mounts only the real desktop components and uses controlled delayed IPC, does not start
 * the platform, database or native maintenance, and saves results separately in this task's temporary directory.
 */
export default defineConfig({
    testDir: "../../../tests/e2e/desktop",
    testMatch: "renderer-feedback.spec.ts",
    workers: 1,
    retries: 0,
    outputDir: "/private/tmp/veriq-console-consistency/desktop-browser-results",
    reporter: "list",
    use: {
        baseURL: "http://127.0.0.1:5278",
        viewport: { width: 1280, height: 800 },
        launchOptions: { executablePath: process.env.VERIQ_TEST_CHROMIUM },
    },
    webServer: {
        cwd: new URL("..", import.meta.url).pathname,
        command: "pnpm exec vite --config tests/renderer-feedback.vite.ts",
        url: "http://127.0.0.1:5278/tests/renderer-feedback.html",
        reuseExistingServer: false,
    },
});
