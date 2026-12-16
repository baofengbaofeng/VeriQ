import { defineConfig } from "@playwright/test";

/**
 * Electron tests run with a single worker and never retry automatically; database composition scenarios additionally
 * hold the repository-wide shared flock. Failures keep screenshots and logs; output goes to a private task evidence
 * directory rather than into product source or masquerading as target-OS installation acceptance.
 */
export default defineConfig({
    globalSetup: "../../tests/e2e/desktop/desktop-setup.ts",
    testDir: "../../tests/e2e/desktop",
    testMatch: ["desktop.spec.ts", "desktop-agent-panel.spec.ts"],
    workers: 1,
    retries: 0,
    timeout: 60000,
    outputDir: process.env.VERIQ_DESKTOP_EVIDENCE
        ? `${process.env.VERIQ_DESKTOP_EVIDENCE}/playwright-results`
        : "../.superpowers/sdd/veriq-1/evidence/t19/playwright-results",
    reporter: process.env.VERIQ_DESKTOP_EVIDENCE
        ? [["line"], ["json", { outputFile: `${process.env.VERIQ_DESKTOP_EVIDENCE}/gui-results.json` }]]
        : [["line"]],
});
