import { installation } from "../support/control-session";
import { expect, test } from "../../support/interactive-test";
import { acknowledgeOperation } from "../support/editor-fixture";

test("setup cannot replace the administrator after installation", async ({ page }) => {
    // A previously installed server does not issue new setup cookies. Reuse a
    // valid double-submit pair to exercise the locked installation guard.
    await page.addInitScript(() => {
        document.cookie = "veriq_csrf=" + "a".repeat(64) + "; Path=/";
    });
    await page.goto("/setup");
    await expect(page.getByRole("heading", { name: "Set up VeriQ" })).toBeVisible();
    await expect(page.getByLabel("Installation secret")).toHaveAttribute("autocomplete", "off");
    await expect(page.getByLabel("Password")).toHaveAttribute("autocomplete", "new-password");
    await page.getByLabel("Installation secret").fill("browser-operator-secret");
    await page.getByLabel("Administrator email").fill("replacement@example.test");
    await page.getByLabel("Display name").fill("Replacement admin");
    await page.getByLabel("Password").fill("Replacement password 123!");
    const submitted = page.waitForResponse(
        (response) => response.url().endsWith("/api/v1/setup") && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Create administrator" }).click();
    const rejected = await submitted;
    expect(rejected.status()).toBe(409);
    await acknowledgeOperation(page, /already/i, "failed");
    expect((await installation(await page.request.get("/api/v1/setup"))).initialized).toBe(true);
});
