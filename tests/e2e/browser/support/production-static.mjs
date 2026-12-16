/**
 * This script serves only as the browser driver for the real production static integration test, connecting
 * to the HTTPS application started by the Python test and using actual Vite artifacts; it does not start
 * Vite, replace authentication, or add a Node runtime dependency to the control service.
 * The HTTPS certificate is generated temporarily by the test, so the browser ignores certificate trust
 * errors only in this isolated context.
 * Secure Cookie, SameSite, and same-origin CSRF still follow real browser rules.
 * Accounts come from initialization of the isolated test database; it does not read or output private
 * deployment configuration.
 */
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";

// The target origin is passed in after the Python test binds a random HTTPS port; the script accepts only
// this test instance's complete origin. No real platform address is hardcoded, and it does not read device
// or official release credentials. Fixed accounts are already created in the dedicated test database.
// Browser exit is handled by finally, so assertion failures leave no test process behind.
const origin = process.argv[2];
const browser = await chromium.launch({
    executablePath: process.env.VERIQ_TEST_CHROMIUM,
});
try {
    // The isolated context ignores only trust-chain errors of the temporary test certificate; the page still
    // loads over HTTPS and enforces real Cookie security rules. This is not disabling Origin checks or
    // downgrading official configuration to development mode. Unlike development proxy tests, there is no Vite
    // service here.
    // Each script instance starts with empty Cookie storage and cannot borrow a previous sign-in state.
    // English locators must not depend on the preferred language of the host's browser.
    const context = await browser.newContext({ ignoreHTTPSErrors: true, colorScheme: "light", locale: "en-US" });
    const page = await context.newPage();
    // Visit the registered sign-in path directly to verify the server's deep-link entry, then wait for the
    // actual frontend and session probe to finish before filling the form; do not inject a fake user into the
    // page, simulate routes, or intercept API responses. Form actions use existing stable accessible-name
    // locators. Automatic waiting comes from Playwright visibility assertions, adding no fixed delays.
    await page.goto(`${origin}/login`);
    const titleWithoutWorkspace = "VeriQ · Reproducible verification, reliable software quality.";
    await expect(page).toHaveTitle(titleWithoutWorkspace);
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await page.getByRole("textbox", { name: "Email" }).fill("admin@example.com");
    await page.getByLabel("Password").fill("Long password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toBeVisible();
    await expect(page).toHaveTitle(titleWithoutWorkspace);
    // After successful sign-in, verify the session Cookie the browser actually stores; Secure, HttpOnly, and
    // Strict must all be preserved. Reading flags only from the HTTP response string is insufficient to prove
    // the real page can use that session.
    // Do not output Cookie values or the complete Cookie object.
    // The temporary certificate affects only trust checks, not these Cookie attributes.
    const cookies = await context.cookies();
    const session = cookies.find((cookie) => cookie.name === "veriq_session");
    assert.ok(session?.secure && session.httpOnly && session.sameSite === "Strict");
    // Fully navigate then refresh the execution plan path, so the second load goes through the production
    // Rust static file service. Page visibility also proves the entry, JS, CSS, and authenticated API can work together on
    // the same origin.
    // With no Workspace it should still show the plan page's real empty state.
    // Do not create plans, execute jobs, or call external services.
    const profile = page.getByRole("button", { name: "Administrator", exact: true });
    const darkMode = page.getByRole("menuitemradio", { name: "Dark theme", exact: true });
    await profile.press("Enter");
    await page.getByRole("menuitem", { name: "Theme", exact: true }).press("ArrowRight");
    await expect(darkMode).toHaveAttribute("aria-checked", "false");
    await darkMode.press("Enter");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.goto(`${origin}/execution-plans`);
    // Defer delivery of the real entry module to observe the theme before first paint; after assertions,
    // continue the original request and use the normal page to verify authentication is still valid.
    const moduleUrl = await page.locator('script[type="module"]').getAttribute("src");
    const held = page.waitForRequest(new URL(moduleUrl, origin).href, { timeout: 15_000 });
    const resume = Promise.withResolvers();
    await page.route(
        new URL(moduleUrl, origin).href,
        async (route) => {
            await resume.promise;
            await route.continue();
        },
        { times: 1 },
    );
    const committed = page.reload({ waitUntil: "commit" });
    try {
        await Promise.all([held, committed]);
        await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
        await expect(page.locator("#root")).toBeEmpty();
    } finally {
        resume.resolve();
    }
    await expect(page.getByRole("heading", { name: "Execution plans" })).toBeVisible();
    await expect(page).toHaveTitle(titleWithoutWorkspace);
    await profile.press("Enter");
    await page.getByRole("menuitem", { name: "Theme", exact: true }).press("ArrowRight");
    await expect(darkMode).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    // Request the entry with the same browser context and verify no-cache, avoiding the page appearing
    // successful from previous client state; the service must keep the revalidation semantics for every
    // refresh of the entry.
    // The entry request does not admit any unknown path.
    // The error matrix below specifically checks the fallback boundary.
    const entry = await context.request.get(`${origin}/execution-plans`);
    assert.equal(entry.status(), 200);
    assert.equal(entry.headers()["cache-control"], "no-cache");
    // Request an unknown public API, internal API, missing script, and unknown page separately; with Accept
    // HTML they must still return a real JSON 404. This prevents the frontend entry from masking API spelling
    // or resource publication errors.
    // This context is already signed in, so errors cannot pass merely by anonymous permission denial.
    // Each request checks status and Content-Type independently.
    for (const path of ["/api/v1/missing", "/internal/v1/missing", "/assets/missing.js", "/unknown-page"]) {
        const response = await context.request.get(`${origin}${path}`, {
            headers: { Accept: "text/html" },
        });
        assert.equal(response.status(), 404);
        assert.ok(response.headers()["content-type"].startsWith("application/json"));
    }
    // The script URL comes from the actual Vite output page rather than a preset test file name, checking the
    // content-fingerprinted asset really released with this build; file bytes are still served by the same
    // production port.
    // Long-term caching applies only to fingerprinted assets.
    // Do not use Vite development scripts or browser network response mocks.
    const asset = await page.locator('script[type="module"]').getAttribute("src");
    const script = await context.request.get(`${origin}${asset}`);
    assert.equal(script.status(), 200);
    assert.equal(script.headers()["cache-control"], "public, max-age=31536000, immutable");
    // Send a sign-out request missing the CSRF header using the real signed-in Cookie; even with a correct
    // Origin it must be rejected. Adding production statics must not weaken existing browser write-operation
    // protection.
    // Do not perform a successful sign-out, keeping the session state observable for later diagnostics.
    // This asserts a security boundary and does not treat a script 404 as permission verification.
    const denied = await context.request.post(`${origin}/api/v1/auth/logout`, {
        headers: { Origin: origin },
        data: {},
    });
    assert.equal(denied.status(), 403);
    await context.close();
    // Diagnostics output only fixed English conclusions, containing no URL parameters, credentials, or
    // database configuration; the Python test shows captured assertion errors only when the subprocess fails,
    // so environment faults and product behavior failures are clearly distinguished.
    // Successful output does not imply wheel or no-Node release acceptance.
    // The script only proves the combined behavior of this real frontend and the production HTTPS application.
    console.log("Production HTTPS login, deep refresh, JSON 404, cache and CSRF checks passed");
} finally {
    await browser.close();
}
