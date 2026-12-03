import type { APIResponse, Page, Route } from "@playwright/test";

/**
 * 对有限的真实文本响应保留状态和正文，再将同一上游回包交给浏览器，避免导航或取消后调试协议回收正文。
 */
export async function captureTextResponse(
    page: Page,
    method: "GET" | "POST",
    matches: (url: URL) => boolean,
    trigger: () => Promise<unknown>,
) {
    const captured = Promise.withResolvers<{ status: number; contentType: string | undefined; body: string }>();
    let matched = false;
    const handler = async (route: Route) => {
        if (matched || route.request().method() !== method) {
            await route.fallback();
            return;
        }
        matched = true;
        let response: APIResponse | undefined;
        try {
            response = await route.fetch({ maxRedirects: 0 });
            const snapshot = {
                status: response.status(),
                contentType: response.headers()["content-type"],
                body: await response.text(),
            };
            await route.fulfill({ response });
            captured.resolve(snapshot);
        } catch (failure) {
            captured.reject(failure);
            await route.abort().catch(() => {});
        } finally {
            await response?.dispose();
        }
    };
    await page.route(matches, handler);
    try {
        const [response] = await Promise.all([captured.promise, trigger()]);
        return response;
    } finally {
        await page.unroute(matches, handler);
    }
}
