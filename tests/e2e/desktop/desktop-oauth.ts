import { expect, type _electron } from "../../../apps/desktop/tests/fixtures";

type Desktop = Awaited<ReturnType<typeof _electron.launch>>;
type DesktopPage = Awaited<ReturnType<Desktop["firstWindow"]>>;

/**
 * Acceptance replaces the system browser process with a fixture HTTP driver.
 *
 * It still uses real host PKCE, loopback callback, and platform OAuth authentication; the page receives neither
 * passwords nor tokens.
 */
export async function signInDesktop(electron: Desktop, page: DesktopPage): Promise<void> {
    await electron.evaluate(({ shell }) => {
        shell.openExternal = async (url: string) => {
            await fetch(url);
        };
    });
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    await page.getByRole("button", { name: /使用浏览器登录|Sign in with browser/ }).click();
    await expect(page.getByRole("dialog")).toContainText(/已登录|Signed in/);
    await page
        .getByRole("dialog")
        .getByRole("button", { name: /确定|OK/ })
        .click();
    await expect
        .poll(async () => (await page.evaluate(() => window.veriq.state())).user?.user.email)
        .toBe("desktop-admin@example.com");
    await page.getByRole("button", { name: /本机工具|Desktop tools/ }).click();
}
