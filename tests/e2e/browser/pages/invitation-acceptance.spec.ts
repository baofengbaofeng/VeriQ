import { expect, test } from "../../support/interactive-test";

test("direct entry without an invitation token cannot offer acceptance", async ({ page }) => {
    await page.goto("/invitations/accept");
    await expect(page.getByRole("heading", { name: "Accept Workspace invitation" })).toBeVisible();
    await expect(page.getByRole("alert")).toContainText("Invitation link is missing its token");
    await expect(page.getByRole("button", { name: "Accept invitation" })).toHaveCount(0);
});
