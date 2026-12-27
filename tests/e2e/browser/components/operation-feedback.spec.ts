/**
 * Use a real administrator session and returned version identifiers to verify the operation result dialog,
 * checking that operation feedback, keyboard dismissal, and list presentation each carry correct semantics.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "../../support/interactive-test";
import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";

test("adapter creation shows its returned version in the shared success dialog", async ({ page }) => {
    await installed(page);
    const { workspaceId } = await editorScope(page, `operation-feedback-${randomUUID()}`);
    await page.goto(`/workspaces?tab=auth-credentials&workspaceId=${workspaceId}`);
    const posted = page.waitForResponse(
        (response) =>
            response.request().method() === "POST" &&
            response.url().endsWith(`/workspaces/${workspaceId}/auth-adapters`),
    );
    await page.getByRole("button", { name: "Create adapter version" }).click();
    const response = await posted;
    expect(response.status()).toBe(201);
    const versionId = (await response.json()).versionId;
    expect(versionId).toMatch(/^[\da-f-]{36}$/);
    const result = page.getByRole("dialog", { name: "Operation succeeded" });
    await expect(result).toBeVisible();
    await expect(result).toContainText(`Adapter created: ${versionId}`);
    await expect(result).toHaveCSS("border-radius", "16px");
    await expect(result).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(result.getByRole("button", { name: "Close", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    const ok = result.getByRole("button", { name: "OK", exact: true });
    await expect(ok).toBeFocused();
    await ok.press("Escape");
    await expect(result).toHaveCount(0);
    await expect(page.getByText(`Adapter created: ${versionId}`, { exact: true })).toHaveCount(0);
    const version = page.getByRole("table").getByText(versionId.slice(-12), { exact: true });
    await expect(version).toBeVisible();
    await version.focus();
    await expect(page.getByRole("tooltip")).toHaveText(versionId);
});

test("a rejected login uses the shared failure dialog and keeps the form usable", async ({ page }) => {
    await installed(page);
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
    await page.getByLabel("Password").fill(`rejected-test-${randomUUID()}`);
    await page.getByRole("button", { name: "Sign in" }).click();
    const result = page.getByRole("dialog", { name: "Operation failed" });
    await expect(result).toBeVisible();
    await result.getByRole("button", { name: "Close", exact: true }).click();
    await expect(result).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign in" })).toBeEnabled();
});

test("failure feedback shows guidance or the specific error without a status prefix", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    await page.route("**/api/v1/setup", (route) => route.fulfill({ json: { initialized: true } }));
    let message = "Operation failed.";
    const response = Promise.withResolvers<void>();
    await page.route("**/api/v1/login", async (route) => {
        await response.promise;
        await route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message } });
    });
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill("feedback-check@example.com");
    await page.getByLabel("Password").fill("Synthetic password");
    const signIn = page.getByRole("button", { name: "Sign in" });
    const failure = page.getByRole("dialog", { name: "Operation failed", exact: true });
    const detail = failure.locator(".vq-operation-message");
    const submit = page.locator('form button[type="submit"]');
    const before = await signIn.boundingBox();
    await signIn.click();
    try {
        await expect(submit).toBeDisabled();
        await expect(submit).toHaveAttribute("aria-busy", "true");
        await expect(submit.locator("svg")).toHaveCount(1);
        expect(await submit.boundingBox()).toEqual(before);
    } finally {
        response.resolve();
    }
    await expect(detail).toHaveText("Please try again, or contact your administrator");
    await expect(failure.getByRole("heading", { name: "Operation failed" })).toBeVisible();
    await failure.getByRole("button", { name: "OK", exact: true }).click();

    await expect(signIn).toBeEnabled();
    await expect(signIn.locator("svg")).toHaveCount(0);
    expect(await signIn.boundingBox()).toEqual(before);
    message = "Operation failed.\nCheck the account name.\nEnter the current password.";
    await signIn.click();
    await expect(detail).toHaveText("Check the account name. Enter the current password");
    await expect(detail).toHaveCSS("text-align", "start");
});
