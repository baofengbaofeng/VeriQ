import { identityFixture } from "../support/control-session";
import { test } from "../support/editor-fixture";
/**
 * The normal settings route uses real Provider controls and the shared feedback layer; the browser interception
 * boundary controls only local responses, avoiding calls to a real model or writes to the development database.
 */
import { expect, type Page, type Route } from "@playwright/test";
import { acknowledgeBrowserAudit } from "../support/browser-audit";

const userId = "2369cfe0-f0f9-42af-a745-bbda9fdbb5fd";
const workspaceId = "c1298643-acdc-4316-8aaa-d6a731597b3b";
const providerId = "8f310417-4a3a-4721-9cb9-f2bad6e08242";
const generationId = "c821114e-c81c-4bb5-884f-ff75c71995f2";
const createdAt = "2026-01-01T00:00:00Z";
const base = `/api/v1/workspaces/${workspaceId}/ai`;
const user = {
    id: userId,
    email: "synthetic-owner@example.test",
    displayName: "Synthetic owner",
    disabled: false,
    systemAdmin: false,
    createdAt,
};
const workspace = { workspaceId, key: "synthetic", name: "Synthetic", role: "OWNER", archived: false, createdAt };
const provider = {
    id: providerId,
    name: "Synthetic provider",
    adapter: "OPENAI_COMPATIBLE",
    baseURL: "https://model.example.test/v1",
    model: "local-fixture",
    enabled: true,
    monthlyBudgetUsd: 1,
    inputUsdPerMillion: 1,
    outputUsdPerMillion: 2,
    maxOutputTokens: 1024,
    maxRequestUsd: 0.5,
    revision: 1,
    keyConfigured: true,
    budget: { estimatedUsedUsd: 0, availableUsd: 1 },
};

/**
 * The test independently controls when the connection POST responds while other queries provide fixed
 * summaries; the workspace, permissions, and route still initialize through the actual admin console.
 */
async function providerSettings(
    page: Page,
    edit = true,
    providers: (typeof provider)[] = [provider],
    language: "zh" | "en" = "en",
) {
    await page.addInitScript((locale) => localStorage.setItem("veriq.language", locale), language);
    let releasePost: (route: Route) => void = () => {};
    const posted = new Promise<Route>((resolve) => {
        releasePost = resolve;
    });
    let posts = 0;
    await page.route("**/api/v1/**", async (route) => {
        const { pathname, searchParams } = new URL(route.request().url());
        if (pathname === `${base}/providers/${providerId}/connection-tests`) {
            expect(route.request().method()).toBe("POST");
            posts++;
            releasePost(route);
            return;
        }
        expect(route.request().method()).toBe("GET");
        const items = (data: unknown[]) => ({
            items: data,
            page: 1,
            size: 25,
            total: data.length,
            totalPages: data.length ? 1 : 0,
        });
        if (pathname === `${base}/providers`) {
            const pageNumber = Number(searchParams.get("page") ?? "1");
            const size = Number(searchParams.get("size") ?? "25");
            const q = searchParams.get("q")?.toLowerCase() ?? "";
            const adapter = searchParams.get("adapter");
            const enabled = searchParams.get("enabled");
            const matching = providers.filter(
                (item) =>
                    (!adapter || item.adapter === adapter) &&
                    (enabled === null || String(item.enabled) === enabled) &&
                    [item.name, item.model, item.baseURL].some((value) => value.toLowerCase().includes(q)),
            );
            await route.fulfill({
                json: {
                    items: matching.slice((pageNumber - 1) * size, pageNumber * size),
                    page: pageNumber,
                    size,
                    total: matching.length,
                    totalPages: Math.ceil(matching.length / size),
                },
            });
            return;
        }
        const data: Record<string, unknown> = {
            "/api/v1/setup": { initialized: true },
            "/api/v1/me": identityFixture(user),
            "/api/v1/workspaces": items([workspace]),
            [`/api/v1/workspaces/${workspaceId}`]: workspace,
            [`${base}/generations/${generationId}`]: generation("SUCCEEDED"),
        };
        await route.fulfill({ json: data[pathname] ?? items([]) });
    });
    await acknowledgeBrowserAudit(page);
    await page.goto(`/workspaces?tab=ai-providers&workspaceId=${workspaceId}`);
    if (edit)
        await page
            .getByRole("button", {
                name: language === "zh" ? "编辑 · Synthetic provider" : "Edit · Synthetic provider",
                exact: true,
            })
            .click();
    const trigger = page.getByRole("button", { name: language === "zh" ? "测试连接" : "Test connection", exact: true });
    const table = page.getByRole("table", { name: "Provider", exact: true, includeHidden: true });
    return { trigger, table, posted, posts: () => posts };
}

/**
 * Check combined results with two real filter dimensions and measure the toolbar and add-icon layout;
 * restoring does not change the page size the operator selected.
 */
test("provider directory groups filters and aligns the labeled create action", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const providers = [
        provider,
        { ...provider, name: "Synthetic Claude enabled", adapter: "ANTHROPIC" },
        { ...provider, name: "Synthetic Claude disabled", adapter: "ANTHROPIC", enabled: false },
        { ...provider, name: "Synthetic OpenAI disabled", enabled: false },
        { ...provider, name: "Synthetic fallback" },
        { ...provider, name: "Synthetic alternative" },
    ].map((item, index) => ({ ...item, id: `00000000-0000-4000-8000-00000000000${index}` }));
    await providerSettings(page, false, providers);
    const table = page.getByRole("table", { name: "Provider", exact: true });
    const sheet = page.locator(".vq-data-table").filter({ has: table });
    const search = sheet.getByRole("searchbox", { name: "Search providers", exact: true });
    const size = sheet.getByRole("combobox", { name: "Rows per page", exact: true });
    const filter = sheet.getByRole("button", { name: "Filter", exact: true });
    const reset = sheet.getByRole("button", { name: "All", exact: true });
    const download = sheet.getByRole("button", { name: "Download", exact: true });
    const heading = page.locator(".vq-workspace-table-heading");
    const add = heading.getByRole("button", { name: "New provider", exact: true });
    await expect(filter).toBeVisible();
    await expect(sheet.locator(".vq-data-table-filters")).toHaveCount(0);
    await expect(heading).toBeVisible();
    await expect(sheet.getByRole("button", { name: "New provider", exact: true })).toHaveCount(0);
    const budget = table.getByRole("columnheader", { name: "Budget", exact: true });
    await expect(table.getByText(provider.name, { exact: true })).toBeVisible();
    const budgetWidth = () => budget.evaluate((cell) => cell.getBoundingClientRect().width);
    const before = await budgetWidth();
    await page.setViewportSize({ width: 1920, height: 1080 });
    expect(Math.abs((await budgetWidth()) - before)).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 1280, height: 800 });
    const controls = [search, filter, reset, download];
    const bounds = await Promise.all(controls.map((control) => control.boundingBox()));
    for (let index = 1; index < bounds.length; index++) {
        const previous = bounds[index - 1];
        const next = bounds[index];
        if (!previous || !next) throw new Error("Expected each directory control to be visible");
        expect(next.x).toBeGreaterThan(previous.x + previous.width);
        expect(Math.abs(previous.y + previous.height / 2 - next.y - next.height / 2)).toBeLessThanOrEqual(1);
    }
    const [button, icon, title, list] = await Promise.all([
        add.boundingBox(),
        add.locator("svg").boundingBox(),
        heading.boundingBox(),
        sheet.boundingBox(),
    ]);
    if (!button || !icon || !title || !list) throw new Error("Expected visible Provider directory heading");
    await expect(add).toHaveText("New provider");
    expect(button.height).toBe(36);
    expect(button.width).toBeGreaterThan(button.height);
    expect(button.x).toBeGreaterThan(title.x);
    expect(Math.abs(button.x + button.width - list.x - list.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(button.y + button.height / 2 - title.y - title.height / 2)).toBeLessThanOrEqual(1);
    expect(button.y + button.height).toBeLessThan(list.y);
    await expect(add).toHaveCSS("background-color", "rgb(70, 95, 255)");
    expect(icon.x).toBeGreaterThan(button.x);
    expect(icon.x + icon.width).toBeLessThan(button.x + button.width / 2);
    expect(Math.abs(button.y + button.height / 2 - icon.y - icon.height / 2)).toBeLessThanOrEqual(0.5);

    await size.click();
    await page.getByRole("option", { name: "5", exact: true }).click();
    await search.fill("Synthetic");
    const pager = sheet.getByRole("navigation", { name: "Provider pagination", exact: true });
    await pager.getByRole("button", { name: "Next", exact: true }).click();
    await expect(pager.locator('[aria-current="page"]')).toHaveText("2");
    await reset.click();
    await expect(pager.locator('[aria-current="page"]')).toHaveText("1");
    await expect(search).toHaveValue("");
    await expect(size).toContainText("5");

    await filter.press("Enter");
    await page.getByRole("menuitem", { name: "Adapter", exact: true }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "ANTHROPIC", exact: true }).press("Enter");
    await page.keyboard.press("Escape");
    await page.getByRole("menuitem", { name: "Status", exact: true }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "Disabled", exact: true }).press("Enter");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(filter).toBeFocused();
    await expect(table.getByRole("row")).toHaveCount(2);
    await expect(table.getByRole("cell", { name: "Synthetic Claude disabled", exact: true })).toBeVisible();
    await search.fill("Claude");
    await reset.click();
    await expect(search).toHaveValue("");
    await expect(size).toContainText("5");
    await expect(sheet.getByText("Showing 1 to 5 of 6 entries", { exact: true })).toBeVisible();
    await table.getByRole("button", { name: "Edit · Synthetic provider", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Edit · Synthetic provider", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await add.click();
    await expect(page.getByRole("dialog", { name: "New provider", exact: true })).toBeVisible();
});

/**
 * The configuration form is concentrated in a modal and the directory is unaffected by opening the form;
 * connection, budget, and actions keep accessible controls in a narrow container.
 */
test("new provider opens a centered form without moving the directory", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const { table } = await providerSettings(page, false);
    const before = await table.boundingBox();
    const add = page.getByRole("button", { name: "New provider", exact: true });
    await add.click();
    const form = page.getByRole("dialog", { name: "New provider", exact: true });
    await expect(form).toHaveCSS("border-radius", "16px");
    await expect(form).toBeFocused();
    await expect(form.locator(".vq-field, .vq-ai-enabled-field")).toHaveCount(12);
    await expect(form.getByRole("spinbutton", { name: "Maximum output tokens" })).toHaveValue("128000");
    await expect(form.getByRole("spinbutton", { name: "Maximum output tokens" })).toHaveAttribute("max", "128000");
    await expect(form.getByRole("checkbox").nth(0)).toHaveAccessibleName("Accept images in Agent");
    await expect(form.getByRole("checkbox").nth(1)).toHaveAccessibleName("Enabled");
    for (const width of [1280, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        const inputs = await form.locator("input:not([type=checkbox]), [role=combobox]").evaluateAll((controls) =>
            controls.map((control) => {
                const box = control.getBoundingClientRect();
                return { left: box.left, right: box.right, height: box.height };
            }),
        );
        expect(inputs).toHaveLength(10);
        expect(inputs.map((box) => box.height)).toEqual(Array(10).fill(36));
        expect(inputs.every((box) => box.left >= 0 && box.right <= width)).toBe(true);
        if (width >= 1280)
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.keyboard.press("Escape");
    await expect(add).toBeFocused();
    expect((await table.boundingBox())?.y).toBe(before?.y);
});

/**
 * The generated summary contains only the terminal states and stable error codes the test needs; workspace
 * configuration, billing, and diagnostic data are presented separately by the original pages.
 */
function generation(status: "RUNNING" | "SUCCEEDED" | "FAILED") {
    return {
        id: generationId,
        providerId,
        requestId: generationId,
        createdAt,
        status,
        purpose: "CONNECTION_TEST",
        reservedUsd: 0.1,
        costState: "UNKNOWN",
        ...(status === "FAILED" ? { errorCode: "SYNTHETIC_CONNECTION_FAILED" } : {}),
    };
}

test("provider access denial closes deletion and clears the edit draft until a successful read", async ({ page }) => {
    await providerSettings(page);
    const name = page.getByRole("textbox", { name: "Name", exact: true });
    const apiKey = page.getByLabel("Write-only API key");
    await name.fill("Unsaved rename");
    await apiKey.fill("synthetic-only");
    const fail = (status: number, code: string) =>
        page.route(`**${base}/providers?*`, (route) => route.fulfill({ status, json: { code, message: code } }), {
            times: 1,
        });
    const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    const error = page.locator(".vq-ai-provider-table [role=alert]");
    await fail(503, "UNAVAILABLE");
    await refresh();
    await expect(error).toContainText("temporarily unavailable");
    await expect(name).toHaveValue("Unsaved rename");
    await page.getByRole("button", { name: "Delete provider", exact: true }).press("Enter");
    await expect(page.getByRole("dialog", { name: "Delete provider", exact: true })).toBeVisible();
    await fail(403, "FORBIDDEN");
    await refresh();
    await expect(error).toContainText("do not have permission");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const create = page.getByRole("button", { name: "New provider", exact: true });
    await expect(create).toHaveCount(0);
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    await fail(503, "UNAVAILABLE");
    await retry.press("Enter");
    await expect(error).toContainText("temporarily unavailable");
    await expect(create).toHaveCount(0);
    await retry.press("Enter");
    await expect(create).toBeEnabled();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: "Edit · Synthetic provider" }).press("Enter");
    await expect(name).toHaveValue(provider.name);
    await expect(apiKey).toHaveValue("");
});

test("provider deletion identifies the saved record and replaces confirmation with progress", async ({ page }) => {
    const records = [provider];
    await providerSettings(page, true, records);
    let deletes = 0;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route(`**${base}/providers/${providerId}`, async (route) => {
        if (route.request().method() !== "DELETE") return route.fallback();
        deletes++;
        await pending;
        if (deletes === 2) {
            records.length = 0;
            return route.fulfill({ json: {} });
        }
        await route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Still in use" } });
    });
    const edit = page.getByRole("dialog", { name: "Edit · Synthetic provider" });
    const name = edit.getByRole("textbox", { name: "Name", exact: true });
    await name.fill("Unsaved rename");
    const label = { name: "Delete provider", exact: true };
    const remove = edit.getByRole("button", label);
    const confirmation = page.getByRole("dialog", label);
    await remove.press("Enter");
    await expect(confirmation).toContainText(provider.name);
    await expect(confirmation).not.toContainText("Unsaved rename");
    await page.keyboard.press("Escape");
    await expect(remove).toBeFocused();
    expect(deletes).toBe(0);
    try {
        await remove.press("Enter");
        await confirmation.getByRole("button", label).press("Enter");
        await expect(page.locator('.vq-operation-result[data-result="pending"]')).toBeVisible();
        await expect(page.locator('[role="dialog"]:visible')).toHaveCount(2);
        await expect.poll(() => deletes).toBe(1);
    } finally {
        release();
    }
    const failure = page.getByRole("dialog", { name: "Operation failed" });
    await expect(failure).toBeVisible();
    await failure.getByRole("button", { name: "OK", exact: true }).press("Enter");
    await expect(failure).toBeHidden();
    await expect(name).toHaveValue("Unsaved rename");
    await expect(remove).toBeFocused();
    expect(deletes).toBe(1);
    await page.keyboard.press("Enter");
    await confirmation.getByRole("button", label).press("Enter");
    await page.getByRole("dialog", { name: "Operation succeeded" }).getByRole("button", { name: "OK" }).press("Enter");
    const blank = page
        .getByRole("dialog", { name: "New provider" })
        .getByRole("textbox", { name: "Name", exact: true });
    await expect(blank).toHaveValue("");
    await expect(blank).toBeFocused();
    await page.keyboard.type("Replacement");
    await expect(blank).toHaveValue("Replacement");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "New provider", exact: true })).toBeFocused();
    await expect(page.getByRole("button", { name: "Edit · Synthetic provider", exact: true })).toHaveCount(0);
    expect(deletes).toBe(2);
});

test("provider deletion keeps the field chosen before delayed result focus restoration", async ({ page }) => {
    const records = [provider];
    await providerSettings(page, true, records);
    await page.route(`**${base}/providers/${providerId}`, async (route) => {
        if (route.request().method() !== "DELETE") return route.fallback();
        records.length = 0;
        await route.fulfill({ json: {} });
    });
    const remove = { name: "Delete provider", exact: true };
    await page.getByRole("button", remove).press("Enter");
    await page.getByRole("dialog", remove).getByRole("button", remove).press("Enter");
    const success = page.getByRole("dialog", { name: "Operation succeeded" });
    await expect(success).toBeVisible();
    await page.clock.install({ time: new Date("2026-11-29T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-11-29T00:00:01Z"));
    await success.getByRole("button", { name: "OK", exact: true }).press("Enter");
    await expect(success).toBeHidden();
    const form = page.getByRole("dialog", { name: "New provider", exact: true });
    const model = form.getByRole("textbox", { name: "Model", exact: true });
    await model.fill("new-model");
    await expect(model).toBeFocused();
    await page.clock.runFor(1);
    await expect(model).toBeFocused();
    await page.keyboard.type("-v2");
    await expect(model).toHaveValue("new-model-v2");
    await expect(form.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("");
});

/**
 * Measure the three actual action boxes of a saved provider; the narrow viewport keeps equal-width, equal-height
 * layout on one row, and theme switching and hover still distinguish each action.
 */
test("provider actions have matching dimensions and a green connection button", async ({ page }) => {
    const { trigger } = await providerSettings(page);
    const save = page.getByRole("button", { name: "Save provider", exact: true });
    const remove = page.getByRole("button", { name: "Delete provider", exact: true });
    for (const width of [1280, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        const [saveBox, testBox, deleteBox] = await Promise.all([
            save.boundingBox(),
            trigger.boundingBox(),
            remove.boundingBox(),
        ]);
        if (!saveBox || !testBox || !deleteBox) throw new Error("Provider action buttons must be visible");
        expect(Math.abs(saveBox.width - testBox.width)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(deleteBox.width - testBox.width)).toBeLessThanOrEqual(0.5);
        expect(saveBox.height).toBe(testBox.height);
        expect(deleteBox.height).toBe(testBox.height);
        expect(saveBox.y).toBe(testBox.y);
        expect(deleteBox.y).toBe(testBox.y);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const theme of ["light", "dark"] as const) {
        await page.locator("html").evaluate((root, next) => {
            root.dataset.theme = next;
        }, theme);
        const [formBox, saveBox, testBox, deleteBox] = await Promise.all([
            page.locator(".vq-ai-form").boundingBox(),
            save.boundingBox(),
            trigger.boundingBox(),
            remove.boundingBox(),
        ]);
        if (!formBox || !saveBox || !testBox || !deleteBox) throw new Error("Expected editor geometry in both themes");
        const dialog = page.getByRole("dialog");
        await expect(dialog).toHaveCSS("padding-bottom", "24px");
        const heading = await dialog.locator(".vq-card-heading").boundingBox();
        if (!heading) throw new Error("Expected provider dialog heading");
        expect(formBox.x).toBeCloseTo(heading.x, 1);
        expect(formBox.width).toBeCloseTo(heading.width, 1);
        for (const box of [saveBox, testBox, deleteBox]) {
            expect(box.y + box.height).toBeCloseTo(formBox.y + formBox.height, 1);
        }
        await expect(save).toHaveCSS("background-color", "rgb(70, 95, 255)");
        await expect(trigger).toHaveCSS("background-color", "rgb(6, 118, 71)");
        await expect(trigger).toHaveCSS("color", "rgb(255, 255, 255)");
        await expect(remove).toHaveCSS(
            "background-color",
            theme === "light" ? "rgb(255, 243, 240)" : "rgb(56, 36, 39)",
        );
        await trigger.hover();
        await expect(trigger).toHaveCSS("background-color", "rgb(8, 93, 58)");
        await save.focus();
        await page.keyboard.press("Tab");
        await expect(trigger).toBeFocused();
        await expect(trigger).toHaveCSS("background-color", "rgb(8, 93, 58)");
        await page.mouse.move(1, 1);
        await expect(trigger).toHaveCSS("background-color", "rgb(6, 118, 71)");
        await expect(trigger).toHaveCSS("outline-style", "none");
        await trigger.blur();
    }
});

/**
 * Complete the network request only after the waiting dialog expands, checking the original dialog node, the
 * original table position, and the real action focus returned after closing the result.
 */
for (const outcome of ["success", "failure", "network", "running"] as const) {
    test(`connection feedback updates one dialog in place for ${outcome}`, async ({ page }) => {
        const { trigger, table, posted, posts } = await providerSettings(page);
        const location = await table.boundingBox();
        expect(location).not.toBeNull();
        await trigger.click();
        const pending = page.getByRole("dialog", { name: "Operation feedback", exact: true });
        await expect(pending).toBeVisible();
        await expect(pending).toContainText("Testing connection…");
        const flags = page.locator(".vq-ai-form").getByRole("checkbox", { includeHidden: true });
        await expect(flags.nth(0)).toBeDisabled();
        await expect(flags.nth(1)).toBeDisabled();
        const original = await pending.elementHandle();
        expect(await table.boundingBox()).toEqual(location);
        const route = await posted;
        if (outcome === "network") {
            await route.abort("failed");
        } else {
            const status = outcome === "failure" ? "FAILED" : outcome === "running" ? "RUNNING" : "SUCCEEDED";
            await route.fulfill({ json: generation(status) });
        }
        const success = outcome === "success" || outcome === "running";
        const result = page.getByRole("dialog", { name: success ? "Operation succeeded" : "Operation failed" });
        await expect(result).toBeVisible();
        const message = success
            ? "Connection test succeeded"
            : outcome === "network"
              ? "Check your network"
              : "Check the call history";
        await expect(result).toContainText(message);
        expect(await result.evaluate((element, previous) => element === previous, original)).toBe(true);
        expect(await table.boundingBox()).toEqual(location);
        expect(posts()).toBe(1);
        await result.getByRole("button", { name: "OK", exact: true }).press("Enter");
        await expect(result).toBeHidden();
        await expect(trigger).toBeFocused();
        await expect(flags.nth(0)).toBeEnabled();
        await expect(flags.nth(1)).toBeEnabled();
    });
}

// Both a failed receipt and an error before reservation must give a safe recovery step.
for (const [language, code, status, reason, remedy] of [
    ["zh", "AI_DNS_BENCHMARK", 200, "198.18.0.0/15", "Fake-IP"],
    ["en", "AI_DNS_BENCHMARK", 200, "198.18.0.0/15", "Fake-IP"],
    ["en", "AI_PROVIDER_AUTH", 200, "401", "API key"],
    ["zh", "AI_PROVIDER_MODEL", 200, "找不到指定模型", "模型 ID"],
    ["en", "AI_PROVIDER_QUOTA", 200, "quota is exhausted", "billing settings"],
    ["zh", "AI_BUDGET_EXCEEDED", 409, "预算不足", "月度预算"],
    ["en", "AI_ENDPOINT_DENIED", 403, "blocked", "base URL"],
] as const) {
    test(`connection feedback explains ${code} in ${language}`, async ({ page }) => {
        const { trigger, posted, posts } = await providerSettings(page, true, [provider], language);
        await trigger.click();
        const route = await posted;
        const message = "private upstream response";
        const json = status === 200 ? { ...generation("FAILED"), errorCode: code, message } : { code, message };
        await route.fulfill({ status, json });
        const result = page.locator('.vq-operation-result[data-result="failure"]');
        await expect(result).toContainText(reason);
        await expect(result).toContainText(remedy);
        await expect(result).not.toContainText(message);
        await expect(result).not.toContainText(code);
        const body = result.locator(".vq-operation-body");
        await expect.poll(() => body.evaluate((node) => node.scrollHeight - node.clientHeight)).toBe(0);
        expect(posts()).toBe(1);
    });
}

/**
 * The user can close the overlay while waiting for the network; a response arriving later must not restore
 * the closed operation or publish a second result.
 */
test("dismissed connection feedback ignores late results", async ({ page }) => {
    const { trigger, posted, posts } = await providerSettings(page);
    await trigger.click();
    const pending = page.getByRole("dialog", { name: "Operation feedback", exact: true });
    await expect(pending).toBeVisible();
    const route = await posted;
    await page.keyboard.press("Escape");
    await expect(pending).toBeHidden();
    await route.fulfill({ json: generation("SUCCEEDED") });
    await expect(trigger).toBeEnabled();
    await expect(trigger).toBeFocused();
    await expect(page.locator(".vq-operation-result")).toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "Edit · Synthetic provider", exact: true })).toBeVisible();
    expect(posts()).toBe(1);
});

/**
 * Browser back only switches settings tabs and the shared feedback layer stays mounted; verify that
 * request-scope cancellation actively clears the waiting box and rejects stale client results.
 */
test("leaving provider settings dismisses its pending connection feedback", async ({ page }) => {
    const { trigger, posted, posts } = await providerSettings(page);
    const basic = page.getByRole("tab", { name: "Basic information", exact: true });
    await page.keyboard.press("Escape");
    await basic.click();
    await page.getByRole("tab", { name: "AI providers", exact: true }).click();
    await page.getByRole("button", { name: "Edit · Synthetic provider", exact: true }).click();
    await trigger.click();
    const pending = page.getByRole("dialog", { name: "Operation feedback", exact: true });
    await expect(pending).toBeVisible();
    const route = await posted;
    await page.goBack();
    await expect(basic).toHaveAttribute("aria-selected", "true");
    await expect(pending).toBeHidden();
    await route.fulfill({ json: generation("SUCCEEDED") });
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(posts()).toBe(1);
});

/**
 * A failed background query removes all previously editable records. The retry must preserve
 * the filter, page and keyboard origin even when the permission response changes the action column.
 */
for (const language of ["en", "zh"] as const) {
    test(`provider page 2 keeps headers and retry focus across failed refreshes (${language})`, async ({ page }) => {
        const zh = language === "zh";
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), zh ? "dark" : "light");
        const records = Array.from({ length: 11 }, (_, i) => ({
            ...provider,
            id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
            name: `Adapter ${i + 1}`,
        }));
        const { posts } = await providerSettings(page, false, records, language);
        const table = page.getByRole("table", { name: "Provider", exact: true });
        const search = page.getByRole("searchbox", { name: zh ? "搜索 Provider" : "Search providers" });
        const pages = page.locator(".vq-ai .vq-page");
        const retry = page.getByRole("button", { name: zh ? "重试" : "Retry", exact: true });
        const reads: string[] = [];
        const resume = Promise.withResolvers<void>();
        await page.route(`**${base}/providers?*`, async (route) => {
            const url = new URL(route.request().url());
            expect(route.request().method()).toBe("GET");
            if (url.searchParams.get("page") === "2") {
                reads.push(url.search);
                if (reads.length >= 2 && reads.length <= 4) {
                    const denied = reads.length === 3;
                    return route.fulfill({
                        status: denied ? 403 : 503,
                        json: { code: denied ? "FORBIDDEN" : "UNAVAILABLE", message: "Query failed" },
                    });
                }
                if (reads.length === 5) await resume.promise;
            }
            return route.fallback();
        });
        await search.fill("Adapter");
        await expect(pages).toHaveText(["1", "2"]);
        await pages.last().press("Enter");
        const row = table.getByRole("row").filter({ hasText: "Adapter 11" });
        await expect(row.getByRole("button")).toBeEnabled();
        try {
            await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
            const state = table.getByRole("cell");
            for (const columns of [8, 7, 7]) {
                await expect(retry).toBeVisible();
                await expect(row).toHaveCount(0);
                await expect(table.getByRole("columnheader")).toHaveCount(columns);
                await expect(state).toHaveAttribute("colspan", String(columns));
                await expect(state).toHaveCSS("height", "48px");
                await expect(pages).toHaveText(["1"]);
                await retry.press("Enter");
                await expect(search).toBeFocused();
            }
            await expect(retry).toHaveCount(0);
            await expect(state).toHaveCSS("height", "48px");
            resume.resolve();
            await expect(row.getByRole("button")).toBeEnabled();
            await expect(search).toBeFocused();
            await expect(pages.last()).toHaveAttribute("aria-current", "page");
            expect(reads).toHaveLength(5);
            expect(new URLSearchParams(reads[0]).get("q")).toBe("Adapter");
            expect(new Set(reads).size).toBe(1);
            expect(posts()).toBe(0);
        } finally {
            resume.resolve();
        }
    });
}
