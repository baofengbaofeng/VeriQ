import type { Page } from "@playwright/test";
import type { PlatformComponents } from "@veriq/contracts";

/**
 * The standalone business fixture simulates the delivery receipt observed by the browser, keeping the
 * observation stream from interfering with assertions about business writes.
 */
export function acknowledgeBrowserAudit(page: Page) {
    return page.route("**/api/v1/audit/ui-events", async (route) => {
        const body = route.request().postDataJSON() as PlatformComponents["schemas"]["UiAuditBatch"];
        await route.fulfill({ json: { data: { accepted: body.events.map(({ id }) => id) } } });
    });
}
