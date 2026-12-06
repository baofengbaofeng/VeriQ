import { readFile } from "node:fs/promises";
import type { Browser } from "@playwright/test";

/**
 * The report and viewer tests share an actual, synthetic Playwright recording.
 */
export async function recordTestTrace(browser: Browser, path: string): Promise<Buffer> {
    const context = await browser.newContext();
    try {
        await context.tracing.start({ screenshots: true, snapshots: true });
        const recorded = await context.newPage();
        await recorded.setContent("<button onclick=\"this.textContent = 'Recorded result'\">Record action</button>");
        await recorded.getByRole("button", { name: "Record action" }).click();
        await context.tracing.stop({ path });
        return await readFile(path);
    } finally {
        await context.close();
    }
}
