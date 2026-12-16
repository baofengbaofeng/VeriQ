import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test, editorScope, acknowledgeOperation } from "../support/editor-fixture";
import { installed } from "../support/install-console";
import { chooseWorkspace } from "../support/console-controls";

test("private skill upload, workspace sharing and versioned Agent defaults", async ({ page, baseURL }) => {
    test.setTimeout(60000);
    await installed(page, baseURL);
    const { workspaceId, headers } = await editorScope(page, "skill-" + randomUUID(), "/account");
    const code = "SKILL_" + randomUUID().replaceAll("-", "").toUpperCase();
    const path = "/api/v1/workspaces/" + workspaceId;
    const skills = "/api/v1/account/skills";
    const copy = {
        name: "Order checks",
        code,
        format: "MD",
        description: "Check order totals",
        content: Buffer.from("Verify the total").toString("base64"),
        revision: 0,
    };
    for (const changes of [
        { code: code.toLowerCase() },
        { format: "ZIP" },
        { name: " " },
        { path: "test" },
        { revision: -1 },
    ]) {
        const denied = await page.request.post(skills, { headers, data: { ...copy, ...changes } });
        expect(denied.status()).toBe(422);
    }
    expect((await (await page.request.get(skills + "?q=" + code)).json()).total).toBe(0);
    await page.getByRole("tab", { name: "My skills" }).click();
    await page.getByRole("button", { name: "Upload skill" }).click();
    const dialog = page.getByRole("dialog", { name: "Upload skill" });
    await dialog.locator('[name="name"]').fill(copy.name);
    await dialog.locator('[name="code"]').fill(code.toLowerCase());
    await expect(dialog.locator('[name="code"]')).toHaveValue(code);
    await dialog.locator('[name="description"]').fill(copy.description);
    await dialog
        .locator('input[type="file"]')
        .setInputFiles({ name: "orders.md", mimeType: "text/markdown", buffer: Buffer.from("Verify the total") });
    const uploaded = page.waitForResponse((r) => r.url().endsWith(skills) && r.request().method() === "POST");
    await dialog.getByRole("button", { name: "Upload", exact: true }).click();
    const response = await uploaded;
    expect(response.status(), await response.text()).toBe(200);
    const { versionId } = await response.json();
    const row = page.getByRole("row").filter({ hasText: code });
    const shared = page.waitForResponse((r) => r.url().endsWith("/skills/" + versionId + "/access"));
    await row.getByRole("button", { name: "Share", exact: true }).click();
    expect((await shared).status()).toBe(200);
    const preview = await page.request.get(path + "/skills/" + versionId);
    expect((await preview.json()).files["SKILL.md"]).toBe("Verify the total");
    await page.goto("/workspaces?tab=agent-settings");
    await chooseWorkspace(page, workspaceId);
    const profile = path + "/agent/profile";
    const original = await (await page.request.get(profile)).json();
    const update = await page.request.put(profile, {
        headers,
        data: { ...original, name: " ", defaultSkills: [versionId] },
    });
    expect(update.status()).toBe(422);
    expect(await (await page.request.get(profile)).json()).toEqual(original);
    await page.getByRole("textbox", { name: /Agent name/ }).fill("Order analyst");
    await page.getByRole("textbox", { name: /Default prompt/ }).fill("Verify order totals");
    await page.getByRole("row").filter({ hasText: code }).getByRole("button", { name: "Select", exact: true }).click();
    await page.getByRole("button", { name: "Save Agent settings", exact: true }).click();
    await acknowledgeOperation(page, "Agent settings saved");
    const saved = await (await page.request.get(profile)).json();
    expect(saved).toMatchObject({
        name: "Order analyst",
        prompt: "Verify order totals",
        defaultSkills: [versionId],
        revision: 1,
    });
    expect((await page.request.put(profile, { headers, data: original })).status()).toBe(409);
    expect(await (await page.request.get(profile)).json()).toEqual(saved);
    await page.reload();
    await expect(page.getByRole("textbox", { name: /Agent name/ })).toHaveValue("Order analyst");
});
