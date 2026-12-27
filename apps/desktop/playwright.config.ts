import { defineConfig } from "@playwright/test";
const executablePath = process.env.VERIQ_TEST_CHROMIUM;
/**
 * The standalone browser mounts only the real desktop components and uses controlled delayed IPC, does not start
 * the platform, database or native maintenance, and saves results separately in the ignored desktop output directory.
 */
export default defineConfig({
    testDir: "../../tests/e2e/desktop",
    testMatch: ["renderer-feedback.spec.ts", "renderer-startup.spec.ts"],
    workers: 1,
    retries: 0,
    outputDir: "out/desktop-browser-results",
    reporter: "list",
    use: {
        baseURL: "http://127.0.0.1:5278",
        viewport: { width: 1280, height: 800 },
        launchOptions: executablePath ? { executablePath } : {},
    },
    webServer: {
        command: "pnpm exec vite --config tests/renderer-feedback.vite.ts",
        url: "http://127.0.0.1:5278/tests/renderer-feedback.html",
        reuseExistingServer: false,
    },
});
