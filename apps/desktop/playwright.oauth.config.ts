import { defineConfig } from "@playwright/test";

/**
 * The employee OAuth suite starts only this task's loopback authorization service and an independent Electron
 * profile; it does not invoke the existing installation acceptance fixture that clears the shared database.
 */
export default defineConfig({
    testDir: "../../tests/e2e/desktop",
    testMatch: ["oauth.e2e.ts", "operation-audit.e2e.ts"],
    workers: 1,
    retries: 0,
    timeout: 60000,
    outputDir: process.env.VERIQ_DESKTOP_EVIDENCE
        ? `${process.env.VERIQ_DESKTOP_EVIDENCE}/oauth-results`
        : "../.superpowers/employee-oauth/e2e-results",
    reporter: [["line"]],
});
