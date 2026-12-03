/**
 * Browser selection acceptance launches the test browser through the real fixture and checks its actual version; by
 * default it must equal the version declared by the locked Playwright metadata,
 * preventing the development machine's system Chromium from silently replacing the official gate's runtime input.
 * An explicit VERIQ_TEST_CHROMIUM remains a portable override available to operators.
 * When an override is present, only successful actual launch is verified, without claiming it equals the official
 * distribution.
 * This test adds no cancellation timeout and does not change the worker count of the full suite.
 */
import { expect, test } from "vitest";
import { pinnedChromiumVersion } from "./browser-metadata.js";
import { fixture } from "./helpers.js";

test("uses the pinned browser unless an explicit executable override is supplied", async () => {
    const expectedVersion = pinnedChromiumVersion();
    const current = await fixture();
    try {
        const browser = current.page.context().browser();
        if (!browser) throw new Error("Browser fixture returned no browser");
        const version = browser.version();
        expect(version).toBeTruthy();
        if (!process.env.VERIQ_TEST_CHROMIUM) expect(version).toBe(expectedVersion);
    } finally {
        await current.close();
    }
});
