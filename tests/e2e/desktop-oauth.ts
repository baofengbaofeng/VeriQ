import { expect, type _electron } from "../../apps/desktop/tests/fixtures";

type Desktop = Awaited<ReturnType<typeof _electron.launch>>;
type DesktopPage = Awaited<ReturnType<Desktop["firstWindow"]>>;

/**
 * 安装验收以夹具 HTTP 驱动替代系统浏览器进程，仍通过真实宿主 PKCE、回环回调和平台 OAuth 鉴权，页面不接收口令或令牌。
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
}
