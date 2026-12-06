import { expect, test } from "@playwright/test";
import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";

test("system administrators reach the real audit listing and apply server search", async ({ page }) => {
    await installed(page);
    await editorScope(page, `system-audit-${crypto.randomUUID()}`, null);
    await page.goto("/admin/audit");
    await expect(page.getByRole("table", { name: "Operation audit" })).toBeVisible();
    const search = page.locator('input[type="search"]').first();
    const loaded = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/v1/admin/audit" && url.searchParams.get("q") === "missing-system-event";
    });
    await search.fill("missing-system-event");
    const filtered = await loaded;
    expect(filtered.ok(), await filtered.text()).toBe(true);
    expect((await filtered.json()).data.total).toBe(0);
});
