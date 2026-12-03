import { chromium } from "@playwright/test";

/**
 * Physical tests by default obtain the Chromium path from Runtime's locked Playwright installation, while an
 * explicit override is still checked for the actual version by the distribution self-check.
 */
export function chromiumForTest(): string {
    return process.env.VERIQ_TEST_CHROMIUM || chromium.executablePath();
}
