import { currentSession } from "../support/control-session";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { PlatformComponents } from "@veriq/contracts";
import { installed } from "../support/install-console";

type Schemas = PlatformComponents["schemas"];

test("browser navigation audit retains a lost receipt across reload and remains deduplicated", async ({ page }) => {
    await installed(page);
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: /^(Sign in|登录)$/ }).click();
    await expect(page).toHaveURL(/\/account$/);
    const headers = {
        Origin: new URL(page.url()).origin,
        "X-CSRF-Token": (await currentSession(page.request)).csrfToken,
    };
    const email = `ui-audit-${randomUUID()}@example.test`;
    const password = "Browser audit password 123!";
    const created = await page.request.post("/api/v1/admin/users", {
        headers,
        data: { email, password, displayName: "Audit replay fixture", systemAdmin: true },
    });
    expect(created.status()).toBe(201);
    const actorId = (await created.json()).id as string;
    expect((await page.request.post("/api/v1/logout", { headers, data: {} })).ok()).toBe(true);
    await page.goto("/login");
    await page.getByRole("textbox", { name: /^(Email|邮箱)$/ }).fill(email);
    await page.locator('input[type="password"]').fill(password);
    await page.getByRole("button", { name: /^(Sign in|登录)$/ }).click();
    await expect(page).toHaveURL(/\/account$/);
    let observed: Schemas["UiAuditEvent"] | undefined;
    const sent: { eventId: string; trace: string | undefined }[] = [];
    await page.route("**/api/v1/audit/ui-events", async (route) => {
        const payload = route.request().postDataJSON() as Schemas["UiAuditBatch"];
        const event = observed
            ? payload.events.find(({ id }) => observed?.id === id)
            : payload.events.find(({ action }) => action === "viewWorkspaces");
        if (!event) return route.continue();
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        expect(Object.keys(event).sort()).toEqual(["action", "id", "occurredAt", "outcome"]);
        sent.push({ eventId: event.id, trace: route.request().headers()["x-trace-id"] });
        if (!observed) {
            observed = event;
            await route.abort();
            return;
        }
        await route.fulfill({ response });
    });
    await page.goto("/workspaces?transient=must-not-be-an-audit-field");
    await expect.poll(() => sent.length).toBe(1);
    await page.goto("/account");
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]).toEqual(sent[0]);
    await expect
        .poll(async () => {
            const response = await page.request.get("/api/v1/admin/audit", {
                params: { actorId, source: "ui", q: "viewWorkspaces" },
            });
            expect(response.ok()).toBe(true);
            const data = (await response.json()).data as Schemas["ReportAuditDTO"];
            return data.items.map(({ action, source, workspaceId }) => ({ action, source, workspaceId }));
        })
        .toEqual([{ action: "ui.200.viewWorkspaces", source: "ui", workspaceId: null }]);

    // Only a real user closing the drawer writes the fixed operation through the host adapter. A scripted
    // click can still close the component but produces no audit event.
    const openSheet = page.getByRole("button", { name: "Open Agent window", exact: true });
    const closeSheet = page.getByRole("button", { name: "Close", exact: true });
    await openSheet.click();
    await closeSheet.evaluate((button: HTMLButtonElement) => button.click());
    await expect(closeSheet).toBeHidden();
    await openSheet.click();
    await closeSheet.click();
    await expect(closeSheet).toBeHidden();
    await expect
        .poll(async () => {
            const response = await page.request.get("/api/v1/admin/audit", {
                params: { actorId, source: "ui", q: "dismissSheet" },
            });
            expect(response.ok()).toBe(true);
            const data = (await response.json()).data as Schemas["ReportAuditDTO"];
            return data.items.map(({ action, source, workspaceId }) => ({ action, source, workspaceId }));
        })
        .toEqual([{ action: "ui.200.dismissSheet", source: "ui", workspaceId: null }]);
});
