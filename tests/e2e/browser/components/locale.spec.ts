import { test } from "../support/editor-fixture";
/**
 * The language regression observes the current interface through the real installation state, browser forms,
 * and a mounted standalone translation instance, constructing no permission, resource, or report responses;
 * switching language only changes display and persisted preference, and unsubmitted input and its actual DOM
 * nodes must stay unchanged.
 */
import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createResource, editorScope } from "../support/editor-fixture";

import { installed } from "../support/install-console";

test.use({ locale: "en-US" });

test("global locale preserves unsent login fields and persists a supported preference", async ({ page }) => {
    await installed(page);
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ", exact: true })).toBeVisible();
    const email = page.getByRole("textbox", { name: "Email" });
    const password = page.locator('input[type="password"]');
    await email.fill("unsubmitted@example.com");
    await password.fill("unsubmitted password");
    const node = await email.elementHandle();
    if (!node) throw new Error("Missing actual email input");
    await page.getByRole("button", { name: "English" }).click();
    await page.getByRole("menuitemradio", { name: "中文" }).click();
    await expect(page.getByRole("heading", { name: "登录 VeriQ", exact: true })).toBeVisible();
    const localizedEmail = page.getByRole("textbox", { name: "邮箱", exact: true });
    await expect(localizedEmail).toHaveValue("unsubmitted@example.com");
    const localizedPassword = page.getByLabel("密码");
    await expect(localizedPassword).toHaveAccessibleName("密码");
    await expect(localizedPassword).toHaveValue("unsubmitted password");
    expect(await localizedEmail.evaluate((current, retained) => current === retained, node)).toBe(true);
    await page.reload();
    await expect(page.getByRole("button", { name: "中文" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "登录 VeriQ", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "中文" }).click();
    await page.getByRole("menuitemradio", { name: "English" }).click();
    await page.getByRole("link", { name: "Forgot password?", exact: true }).click();
    const reset = page.getByRole("heading", { name: "Reset your password", exact: true });
    await expect(reset).toBeVisible();
    await expect(reset).not.toBeFocused();
});

test("editor and AI locale events synchronize without replacing unsaved resource controls", async ({ page }) => {
    await installed(page);
    await editorScope(page, `locale-${randomUUID()}`);
    await createResource(page, "DATASET", `locale-data-${randomUUID()}`);
    const name = page.getByLabel("Row key", { exact: true });
    await name.fill("unsaved_localized_row");
    const node = await name.elementHandle();
    if (!node) throw new Error("Missing actual resource input");
    await page.evaluate(async () => {
        const modulePath = "/src/features/resources/i18n.ts";
        const { editorI18n } = await import(/* @vite-ignore */ modulePath);
        await editorI18n.changeLanguage("zh");
    });
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.getByRole("link", { name: "工作区设置", exact: true, includeHidden: true })).toBeVisible();
    const localizedName = page.getByLabel("数据行 Key", { exact: true });
    await expect(localizedName).toHaveValue("unsaved_localized_row");
    expect(await localizedName.evaluate((current, retained) => current === retained, node)).toBe(true);
    await page.evaluate(async () => {
        const modulePath = "/src/features/ai/i18n.ts";
        const { aiI18n } = await import(/* @vite-ignore */ modulePath);
        await aiI18n.changeLanguage("en");
    });
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(
        page.getByRole("link", { name: "Workspace settings", exact: true, includeHidden: true }),
    ).toBeVisible();
    await expect(name).toHaveValue("unsaved_localized_row");
    expect(await name.evaluate((current, retained) => current === retained, node)).toBe(true);
});

test.describe("Chinese browser preference", () => {
    test.use({ locale: "zh-CN" });
    test("invalid stored values fall back to the browser and the skip link reaches the main landmark", async ({
        page,
    }) => {
        await installed(page);
        await page.addInitScript(() => localStorage.setItem("veriq.language", "unsupported-locale"));
        await page.goto("/login");
        await expect(page.getByRole("button", { name: "中文" })).toBeVisible();
        await expect(page.getByRole("heading", { name: "登录 VeriQ", exact: true })).toBeVisible();
        await page.keyboard.press("Tab");
        await expect(page.getByRole("link", { name: "跳至主要内容", exact: true })).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(page.locator("#main-content")).toBeFocused();
    });
});
