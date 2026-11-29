/**
 * 临时查询清理只跟踪当前页面在同一测试源创建的真实回执，页面销毁前释放自己的标识，不扫描或删除其它窗口的工作副本。
 */
import { expect, type Page, type Response, type Route } from "@playwright/test";
import { withCleanup } from "./case-profile-cleanup.js";

/**
 * 创建回执由独立的真实 HTTP 响应读取完整字节后登记，再原样交给浏览器，避免导航清除浏览器响应正文后丢失已经提交的查询。
 */
export async function installTemporaryQueryCleanup(page: Page, origin: string) {
    const contexts = new Map<string, Record<string, string>>();
    const pending = new Set<Promise<void>>();
    const failures: unknown[] = [];
    const uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
    const creation = new RegExp(`^/api/v1/workspaces/${uuid}/table-queries$`);
    const matches = (url: URL) => url.origin === origin && creation.test(url.pathname);
    const observed = (response: Response) => {
        if (response.request().method() === "DELETE" && response.ok()) contexts.delete(response.url());
    };
    const handler = async (route: Route) => {
        const outgoing = route.request();
        if (outgoing.method() !== "POST") return route.fallback();
        const task = (async () => {
            const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
            await withCleanup(
                async () => {
                    const body = await response.body();
                    if (response.ok()) {
                        const receipt = JSON.parse(body.toString("utf8"));
                        expect(receipt.data.id).toEqual(expect.any(String));
                        expect(receipt.data.id).toMatch(new RegExp(`^${uuid}$`));
                        contexts.set(outgoing.url() + "/" + encodeURIComponent(receipt.data.id), {
                            Origin: origin,
                            "X-CSRF-Token": outgoing.headers()["x-csrf-token"] ?? "",
                        });
                    }
                    if (!outgoing.failure()) await route.fulfill({ response, body });
                },
                async () => response.dispose(),
            );
        })();
        pending.add(task);
        try {
            await task;
        } catch (failure) {
            failures.push(failure);
            throw failure;
        } finally {
            pending.delete(task);
        }
    };
    await page.route(matches, handler);
    page.on("response", observed);
    let closing: Promise<void> | undefined;
    const close = async () => {
        while (pending.size) {
            const outcomes = await Promise.allSettled(pending);
            for (const outcome of outcomes)
                if (outcome.status === "rejected" && !failures.includes(outcome.reason)) failures.push(outcome.reason);
        }
        await page.unroute(matches, handler);
        page.off("response", observed);
        for (const [url, headers] of contexts) {
            try {
                const closed = await page.request.delete(url, { headers });
                expect([204, 404, 410], await closed.text()).toContain(closed.status());
            } catch (failure) {
                failures.push(failure);
            }
        }
        if (failures.length)
            throw new AggregateError(failures, "Temporary query receipt or cleanup failed", { cause: failures[0] });
    };
    return () => (closing ??= close());
}
