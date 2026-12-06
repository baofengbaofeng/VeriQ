import { expect, type _electron } from "../../../desktop/tests/fixtures";

type DesktopPage = Awaited<ReturnType<Awaited<ReturnType<typeof _electron.launch>>["firstWindow"]>>;

/**
 * Select-control DOM events do not wait for React's asynchronous membership check, so the test must observe the
 * host's real authorization scope and the page finishing busy before issuing later cloud operations.
 *
 * Do not call internal selection methods directly or bypass workspace guards; all re-login, recovery, and
 * new-enrollment entry points share the real UI selection path.
 */
export async function selectDesktopWorkspace(page: DesktopPage, workspaceId: string): Promise<void> {
    const select = page.getByLabel("平台工作区 / Platform workspace");
    await expect(select.locator(`option[value="${workspaceId}"]`)).toHaveCount(1);
    await select.selectOption(workspaceId);
    await expect.poll(async () => (await page.evaluate(() => window.veriq.state())).workspace?.id).toBe(workspaceId);
    await expect(page.getByRole("status").filter({ hasText: /^(正在读取…|Loading…)$/ })).toHaveCount(0);
    await expect(select).toHaveValue(workspaceId);
}
