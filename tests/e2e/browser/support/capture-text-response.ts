import type { APIResponse, Page, Route } from "@playwright/test";

/**
 * Retain the status and body of a bounded real text response, then hand the same upstream response back to
 * the browser, avoiding the debug protocol reclaiming the body after navigation or cancellation.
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
