import type { Page } from "@playwright/test";
import type { PlatformComponents } from "@veriq/contracts";

/**
 * 独立业务夹具模拟浏览器观察的送达回执，不让观察流干扰业务写入的断言。
 */
export function acknowledgeBrowserAudit(page: Page) {
    return page.route("**/api/v1/audit/ui-events", async (route) => {
        const body = route.request().postDataJSON() as PlatformComponents["schemas"]["UiAuditBatch"];
        await route.fulfill({ json: { data: { accepted: body.events.map(({ id }) => id) } } });
    });
}
