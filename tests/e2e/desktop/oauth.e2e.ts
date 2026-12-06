import { test, expect, _electron } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startOAuthIssuer } from "../../../desktop/tests/support/oauth-issuer";

/**
 * The real local Electron starts host authorization through the isolated preload, and the authorization browser
 * navigation is driven by an HTTP server exclusive to the test; PKCE and signature verification are not replaced.
 */
for (const language of ["zh", "en"] as const) {
    test(`desktop browser sign-in protects credentials (${language})`, async () => {
        const issuer = await startOAuthIssuer();
        const profile = await mkdtemp(join(tmpdir(), "veriq-oauth-gui-"));
        const electron = await _electron.launch({
            args: [resolve("out-source/main/index.js")],
            executablePath: process.env.VERIQ_TEST_ELECTRON,
            chromiumSandbox: true,
            env: { ...process.env, VERIQ_DESKTOP_PROFILE: profile, VERIQ_SOURCE_CONTROL_ORIGIN: issuer.origin },
        });
        try {
            await electron.evaluate(({ shell }) => {
                shell.openExternal = async (url: string) => {
                    await fetch(url);
                };
            });
            const page = await electron.firstWindow();
            await page.getByRole("combobox").first().selectOption(language);
            await expect(page.getByRole("button", { name: /使用浏览器登录|Sign in with browser/ })).toBeVisible();
            await expect(page.locator('input[type="password"]')).toHaveCount(0);
            await page.getByRole("button", { name: /使用浏览器登录|Sign in with browser/ }).click();
            await expect(page.getByRole("dialog")).toBeVisible();
            await expect(page.getByRole("dialog")).toContainText(/已登录|Signed in/, { timeout: 30000 });
            const state = await page.evaluate(() => window.veriq.state());
            expect(state.user?.user.email).toBe("employee@example.com");
            expect(JSON.stringify(state)).not.toMatch(/access-refreshed|refresh-rotated|csrfToken/);
            expect(issuer.counters().refreshes).toBe(1);
            await page.screenshot({ path: test.info().outputPath("oauth-signed-in.png"), fullPage: true });
            await page.evaluate(() => window.veriq.logout());
            expect(issuer.counters().revoked).toBe(1);
            expect((await page.evaluate(() => window.veriq.state())).user).toBeUndefined();
        } finally {
            await electron.close();
            await issuer.close();
            await rm(profile, { recursive: true, force: true });
        }
    });
}
