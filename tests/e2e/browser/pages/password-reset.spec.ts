import { randomUUID } from "node:crypto";
import { expect, test } from "../../support/interactive-test";
import { acknowledgeOperation } from "../support/editor-fixture";

test("password reset requests give the same receipt for known and unknown email addresses", async ({ page }) => {
    await page.goto("/reset");
    await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
    for (const email of ["browser-admin@example.com", `${randomUUID()}@example.test`]) {
        const submitted = page.waitForResponse(
            (response) =>
                response.url().endsWith("/api/v1/auth/password-reset") && response.request().method() === "POST",
        );
        await page.getByLabel("Email").fill(email);
        await page.getByRole("button", { name: "Request password reset" }).click();
        const receipt = await submitted;
        expect(receipt.ok(), await receipt.text()).toBe(true);
        await acknowledgeOperation(
            page,
            "If this account is eligible, your administrator can provide reset instructions",
        );
    }
});
