import { loadRenderer } from "./assets.mjs";

/**
 * The source workbench deliberately hides enrollment. Render the same compiled renderer in
 * Chromium against one fixed, read-only state projection for the installed-only controls.
 * There is no live device, host permission or installation acceptance in this scenario.
 */
export async function deviceFixture({ root, playwright, environment, capture, clock, profiles }) {
    const profile = profiles[0];
    const browser = await playwright.chromium.launch({
        executablePath: process.env.VERIQ_TEST_BROWSER || "/usr/bin/chromium",
    });
    environment.rendererFixtureBrowser = browser.version();
    try {
        const page = await browser.newPage({
            viewport: { width: profile.width, height: profile.height },
            timezoneId: "UTC",
            locale: "en-US",
            colorScheme: "light",
            reducedMotion: "reduce",
        });
        await page.clock.setFixedTime(new Date(clock));
        await page.addInitScript(() => {
            localStorage.setItem("veriq.language", "en");
            localStorage.setItem("veriq.theme", "light");
            window.veriq = {
                state: async () => ({
                    origin: "https://example.test",
                    version: "0.1.0",
                    tray: true,
                    agent: {
                        node: "24",
                        pid: 10001,
                        active: null,
                        online: false,
                        historyCount: 0,
                        bundleCount: 0,
                        headedAvailable: false,
                        browser: { available: false, source: "system" },
                    },
                }),
            };
        });
        await loadRenderer(page, root, "out-source/renderer");
        await page.getByRole("button", { name: "Sign in with browser" }).waitFor();
        await page.getByRole("button", { name: "Desktop tools" }).click();
        const enroll = page.getByRole("button", { name: /Enroll device/ });
        await enroll.scrollIntoViewIfNeeded();
        await capture(page, profile, "device", "Renderer fixture: unbound offline device");
        await enroll.press("Enter");
        await page.getByRole("dialog", { name: "Device enrollment" }).waitFor();
        await capture(page, profile, "enroll", "Renderer fixture: open enrollment with Enter");
    } finally {
        await browser.close();
    }
}
