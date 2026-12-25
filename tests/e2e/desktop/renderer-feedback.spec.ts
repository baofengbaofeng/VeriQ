import { test, expect, type Locator } from "@playwright/test";
import { inspectFieldFrames } from "../browser/polish/geometry";
/**
 * Use the actual completion and rejection of controlled IPC to drive the production form and verify the same
 * dialog, a stable background and focus restoration; this check is not claimed as native maintenance acceptance.
 */
declare global {
    interface Window {
        rendererControl: { calls: number; finish(): void; finishDevice(): void; fail(): void; unmount(): void };
    }
}
/** Resolve the theme token in the same context, including dialogs rendered outside the shell. */
async function expectThemeBorder(panel: Locator) {
    const expected = await panel.evaluate((element) => {
        const probe = document.createElement("span");
        probe.style.color = "var(--vq-border)";
        element.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
    });
    await expect(panel).toHaveCSS("border-top-color", expected);
}

for (const language of ["en", "zh"]) {
    test(`settings retains input and the same Dialog through failure (${language})`, async ({ page }) => {
        await page.goto(`/tests/renderer-feedback.html?lang=${language}`);
        await page
            .getByRole("button", { name: language === "en" ? "Desktop settings" : "客户端设置", exact: true })
            .click();
        const origin = page.getByRole("textbox", { name: language === "en" ? "Server origin" : "服务端地址" });
        await expect(origin).toBeVisible();
        await expect(page.getByRole("dialog")).toHaveCSS("padding", "24px");
        await expect(page.getByRole("dialog")).toHaveCSS("aspect-ratio", "auto");
        const tabs = await page.locator(".desktop-settings-sections").boundingBox();
        const content = await page.locator(".desktop-settings-content:visible").boundingBox();
        if (!tabs || !content) throw new Error("Missing desktop settings navigation or content");
        expect(content.y - tabs.y - tabs.height).toBeCloseTo(16, 1);
        await origin.fill("https://changed.example");
        const save = page.getByRole("button", { name: language === "en" ? "Save" : "保存", exact: true });
        await save.evaluate((node) => {
            (node as HTMLElement).dataset.fixtureSave = "yes";
        });
        const backgroundSave = page.locator("[data-fixture-save]");
        const box = await backgroundSave.boundingBox();
        await save.click();
        const dialog = page.locator('[role="dialog"][data-result]');
        await expect(dialog).toHaveAttribute("data-result", "pending");
        await expect(dialog).toHaveCSS("padding", "24px");
        const pending = await dialog.boundingBox();
        if (!pending) throw new Error("Missing feedback dialog");
        expect(pending.width).toBeCloseTo((pending.height * 5) / 3, 1);
        await dialog.evaluate((node) => {
            (node as HTMLElement).dataset.sameDialog = "yes";
        });
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveAttribute("data-result", "pending");
        await backgroundSave.evaluate((node) => (node as HTMLButtonElement).click());
        expect(await page.evaluate(() => window.rendererControl.calls)).toBe(1);
        expect(await backgroundSave.boundingBox()).toEqual(box);
        await page.evaluate(() => window.rendererControl.fail());
        await expect(dialog).toHaveAttribute("data-result", "failure");
        expect(await dialog.boundingBox()).toEqual(pending);
        await expect(dialog).toHaveAttribute("data-same-dialog", "yes");
        await page.getByRole("button", { name: language === "en" ? "OK" : "确定", exact: true }).click();
        await expect(origin).toHaveValue("https://changed.example");
        await expect(save).toBeFocused();
    });
}

test("cleanup keeps policy and real counts in one non-dismissible Dialog", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?retention");
    const days = page.getByRole("spinbutton", { name: "Successful raw evidence days" });
    await days.fill("37");
    const cleanup = page.getByRole("button", { name: "Confirm and clean one batch" });
    await expect(cleanup).toHaveClass(/danger/);
    await cleanup.evaluate((node) => {
        (node as HTMLElement).dataset.fixtureCleanup = "yes";
    });
    await cleanup.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAttribute("data-result", "pending");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveAttribute("data-result", "pending");
    await page.locator("[data-fixture-cleanup]").evaluate((node) => (node as HTMLButtonElement).click());
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(1);
    await dialog.evaluate((node) => {
        (node as HTMLElement).dataset.sameDialog = "yes";
    });
    await page.evaluate(() => window.rendererControl.finish());
    await expect(dialog).toHaveAttribute("data-result", "success");
    await expect(dialog).toHaveAttribute("data-same-dialog", "yes");
    await expect(dialog).toContainText("Runs examined");
    await expect(dialog).toContainText("More candidates");
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(days).toHaveValue("37");
    await expect(cleanup).toBeFocused();
});

test("unmount withdraws pending UI and ignores a late outcome", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?retention");
    await page.getByRole("button", { name: "Confirm and clean one batch" }).click();
    await expect(page.getByRole("dialog")).toHaveAttribute("data-result", "pending");
    await page.evaluate(() => window.rendererControl.unmount());
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.evaluate(() => window.rendererControl.finish());
    await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("cleanup keyboard failure preserves input and returns focus without replay", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?retention");
    const days = page.getByRole("spinbutton", { name: "Successful raw evidence days" });
    await days.fill("43");
    await days.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAttribute("data-result", "pending");
    await page.evaluate(() => window.rendererControl.fail());
    await expect(dialog).toHaveAttribute("data-result", "failure");
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(days).toHaveValue("43");
    await expect(days).toBeFocused();
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(1);
});

test("cleanup refresh failure preserves the completed outcome and warns against replay", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?retention&refresh-failure");
    await page.getByRole("button", { name: "Confirm and clean one batch" }).click();
    await expect(page.getByRole("dialog")).toHaveAttribute("data-result", "pending");
    await page.evaluate(() => window.rendererControl.finish());
    await expect(page.getByRole("dialog")).toHaveAttribute("data-result", "success");
    await expect(page.getByRole("dialog")).toContainText("refreshing failed");
    await expect(page.getByRole("dialog")).toContainText("Runs examined");
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(1);
});

test("settings unmount cannot publish a late request result", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    await page.getByRole("button", { name: "Desktop settings", exact: true }).click();
    await page.getByRole("textbox", { name: "Server origin" }).fill("https://another.example");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveAttribute("data-result", "pending");
    await page.evaluate(() => window.rendererControl.unmount());
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.evaluate(() => window.rendererControl.finish());
    await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("device enrollment is a short focused form, and failure preserves its name", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    await page.getByRole("button", { name: "Desktop tools" }).click();
    const opener = page.getByRole("button", { name: "Enroll device", exact: true });
    await opener.click();
    const form = page.getByRole("dialog", { name: "Device enrollment", exact: true });
    const name = form.getByRole("textbox", { name: "Device name", exact: true });
    await expect(form).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(name).toBeFocused();
    await expect(name).toHaveAttribute("required", "");
    await name.fill("My retryable device");
    await form.getByRole("button", { name: "Enroll", exact: true }).click();
    const progress = page.locator('[role="dialog"][data-result]');
    await expect(progress).toHaveAttribute("data-result", "pending");
    await page.evaluate(() => window.rendererControl.fail());
    await expect(progress).toHaveAttribute("data-result", "failure");
    await progress.getByRole("button", { name: "OK", exact: true }).click();
    await expect(name).toHaveValue("My retryable device");
    await form.getByRole("button", { name: "Close", exact: true }).click();
    await expect(opener).toBeFocused();
});

test("host headings respect the font limit and connection/trust inputs expose required semantics", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    await page.getByRole("button", { name: "Desktop tools" }).click();
    for (const selector of [".desktop-header h1", ".desktop-sidebar .vq-nav-item span >> nth=0", ".metric"]) {
        const size = await page
            .locator(selector)
            .evaluate((node) => Number.parseFloat(getComputedStyle(node).fontSize));
        expect(size).toBeLessThanOrEqual(16);
    }
    await page.getByRole("button", { name: "Desktop settings", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Server origin" })).toHaveAttribute("required", "");
    await page.getByRole("button", { name: "Issuer trust" }).click();
    for (const label of ["Public issuer JSON", "Verified fingerprint"]) {
        const input = page.getByRole("textbox", { name: label, exact: true });
        await expect(input).toHaveAttribute("required", "");
        await expect(input.locator("..").locator(".field-required")).toHaveAttribute("aria-hidden", "true");
    }
});

for (const language of ["en", "zh"]) {
    test(`device status and trust render in the active language (${language})`, async ({ page }) => {
        await page.goto(`/tests/renderer-feedback.html?lang=${language}`);
        await page.getByRole("button", { name: /本机工具|Desktop tools/ }).click();
        const english = language === "en";
        const nav = page.getByRole("navigation", { name: english ? "Navigation" : "主导航", exact: true });
        await expect(
            page.getByRole("heading", { name: english ? "Workspace connection" : "工作区连接", exact: true }),
        ).toBeVisible();
        await expect(nav).toBeVisible();
        const starts = await nav.getByRole("button").evaluateAll((nodes) =>
            nodes.map((node) => {
                const range = document.createRange();
                range.selectNodeContents(node.querySelector("span") ?? node);
                return range.getBoundingClientRect().left;
            }),
        );
        expect(starts.length).toBeGreaterThan(1);
        expect(new Set(starts).size).toBe(1);
        await page.getByRole("button", { name: english ? "Inspect device" : "检查设备权限", exact: true }).click();
        await expect(page.getByRole("dialog")).toHaveAttribute("data-result", "pending");
        await page.evaluate(() => window.rendererControl.finishDevice());
        await expect(page.getByRole("dialog")).toHaveAttribute("data-result", "success");
        await page.getByRole("button", { name: language === "en" ? "OK" : "确定", exact: true }).click();
        await expect(
            page.getByText(language === "en" ? "Test device · Online · Managed" : "Test device · 在线 · 受管理", {
                exact: true,
            }),
        ).toBeVisible();
    });
}

test("recording panels start 16px below the design tabs", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?recording");
    const tabs = page.getByRole("navigation", { name: "Design panels" });
    await expect(tabs).toBeVisible();
    for (const tab of await tabs.getByRole("button").all()) {
        await tab.click();
        const content = page.locator(".recording-tool-content:visible > :visible").first();
        await expect(content).toBeVisible();
        const row = await tabs.boundingBox();
        const body = await content.boundingBox();
        if (!row || !body) throw new Error("Missing recording tabs or content");
        expect(body.y - row.y - row.height, await tab.innerText()).toBeCloseTo(16, 1);
    }
});

test("recording exit waits for the latest write and a conflict can be copied after a failed save", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?recording");
    const title = page.getByTestId("recording-title");
    await title.fill("One");
    await title.fill("Two");
    const leave = page.getByRole("button", { name: "Leave", exact: true });
    await leave.click();
    await expect(page.getByTestId("recording-error")).toContainText("DRAFT_CONFLICT");
    const copy = page.getByRole("button", { name: /Copy as new draft/ });
    await copy.click();
    await expect(page.getByTestId("recording-error")).toContainText("DRAFT_SAVE_FAILED");
    await expect(title).toHaveValue("Two");
    await copy.click();
    await expect(page.getByTestId("recording-status")).toContainText("Original draft retained");
    await leave.click();
    await expect(page.getByText("Exited")).toBeVisible();
    const writes = await page.evaluate(
        () => (window as unknown as { recording: { writes: { id: string; title: string }[] } }).recording.writes,
    );
    expect(writes.map((w) => w.title)).toEqual(["One", "Two", "Two", "Two"]);
    expect(writes[0]?.id).toEqual(writes[1]?.id);
    expect(writes[0]?.id).not.toEqual(writes[3]?.id);
});

test("expired recording columns require a new reader and manual confirmation", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?columns");
    const column = page.getByTestId("recording-bind-column");
    await column.selectOption("city");
    const apply = page.getByTestId("recording-bind-apply");
    await apply.click();
    const retry = page.getByRole("button", { name: /Retry columns/ });
    await expect(retry).toBeVisible();
    await expect(apply).toBeDisabled();
    await retry.click();
    await expect(page.getByText(/Column choices reloaded/)).toBeVisible();
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(0);
    await apply.click();
    await expect.poll(() => page.evaluate(() => window.rendererControl.calls)).toBe(1);
});

test("history only shows cancellation for eligible running rows and legacy running rows", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?history");
    await page.getByRole("heading", { name: /Historical runs/ }).waitFor();
    await expect(page.getByRole("columnheader", { name: "Run", exact: true })).toHaveCSS("color", "rgb(102, 112, 133)");
    const toolbar = page.locator(".vq-data-table-toolbar");
    for (const control of [
        toolbar.getByRole("button", { name: "Filter", exact: true }),
        toolbar.getByRole("button", { name: "Sort", exact: true }),
    ]) {
        await expect(control).toHaveCSS("height", "36px");
        await expect(control).toHaveCSS("padding-left", "12px");
        await expect(control).toHaveCSS("padding-right", "12px");
    }
    const filter = toolbar.getByRole("button", { name: "Filter", exact: true });
    await expect(page.locator("tbody").getByText("Running", { exact: true })).toHaveCount(3);
    await filter.click();
    await page.getByRole("menuitem", { name: "Run state", exact: true }).press("ArrowRight");
    const running = page.getByRole("menuitemradio", { name: "Running", exact: true });
    await running.click();
    await expect(running).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(filter).toBeFocused();
    await toolbar.getByRole("button", { name: "All", exact: true }).click();
    await expect(page.getByRole("button", { name: "Cancel run" })).toHaveCount(2);
    for (const i of [0, 1, 2, 3]) {
        const row = page.getByRole("row").filter({ hasText: "run-" + i });
        await expect(row).toBeVisible();
        await expect(row.getByRole("button", { name: "Cancel run" })).toHaveCount(i < 2 ? 1 : 0);
    }
});

test("recording navigation waits until a pending save succeeds", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?recording&delay");
    const title = page.getByTestId("recording-title");
    await title.fill("Pending");
    await page.getByRole("button", { name: "Leave", exact: true }).click();
    await expect(title).toBeDisabled();
    await expect(page.getByText("Exited")).toHaveCount(0);
    await page.evaluate(() => window.rendererControl.finish());
    await expect(page.getByText("Exited")).toBeVisible();
});

test("recording query renewal preserves the requested search and page", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?columns&pages");
    const nav = page.getByRole("navigation", { name: /Option value column/ });
    await page.getByRole("searchbox", { name: /Option value column/ }).fill("city");
    await nav.getByRole("button", { name: "Next" }).click();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await page.getByTestId("recording-bind-column").selectOption("city-2");
    await expect(nav.getByRole("button", { name: "2" })).toHaveAttribute("aria-current", "page");
});

test("desktop sign-in and tools share Web language controls and sidebar styling", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    const language = page.locator(".vq-auth-tools .vq-language-toggle");
    await expect(language).toHaveCSS("width", "56px");
    await expect(language).toHaveCSS("height", "56px");
    await expect(language.locator("svg")).toBeVisible();
    await expect(page.locator(".vq-auth-tools .vq-page-guide-trigger")).toHaveCSS("width", "56px");
    await language.press("Enter");
    await page.getByRole("menuitemradio", { name: "中文" }).click();
    await page.getByRole("button", { name: "本机工具" }).click();
    const sidebar = page.locator(".desktop-sidebar");
    await expect(sidebar).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(sidebar.locator(".vq-nav-item[aria-current=page]")).toHaveText("工作台");
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "English" }).click();
    await page.locator(".vq-hamburger").click();
    await expect(sidebar).toHaveAttribute("data-collapsed", "true");
    await expect.poll(() => sidebar.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await expect
        .poll(() =>
            sidebar.evaluate((el) => {
                const { left, width } = el.getBoundingClientRect();
                return Array.from(el.querySelectorAll(".vq-nav-item svg")).every((icon) => {
                    const box = icon.getBoundingClientRect();
                    return Math.abs(box.left + box.width / 2 - left - width / 2) < 1;
                });
            }),
        )
        .toBe(true);
    await page.getByRole("button", { name: "Dark mode" }).click();
    await expect(sidebar).not.toHaveCSS("background-color", "rgb(255, 255, 255)");
    await page.getByRole("button", { name: "Back to sign in" }).click();
    await expect(language).toHaveAccessibleName("English");
});

test("desktop tools live in the sidebar and Agent mode in the account submenu", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools");
    const tools = page.getByRole("button", { name: "Desktop tools", exact: true });
    await expect(page.locator(".vq-sidebar").getByRole("button", { name: "Desktop tools" })).toBeVisible();
    await expect(page.locator(".vq-header").getByText("Desktop tools")).toHaveCount(0);
    await page.locator(".vq-hamburger").click();
    await tools.click();
    const workspace = page.getByRole("combobox", { name: "Platform workspace" });
    await expect(workspace).toHaveValue(/Demo/);
    await workspace.click();
    await workspace.fill("Other");
    await expect(page.getByText("No matching workspaces.")).toBeVisible();
    await workspace.fill("Demo");
    await expect(page.getByRole("option", { name: /Demo/ })).toBeVisible();
    await workspace.press("Escape");
    await page.getByRole("button", { name: "Back to workspace" }).click();
    for (const name of ["Enable", "Turn off"]) {
        await page.locator(".vq-user-trigger").click();
        await page.getByRole("menuitem", { name: /Agent mode/ }).press("ArrowRight");
        const selected = name === "Enable" ? "Turn off" : "Enable";
        await expect(page.getByRole("menuitemradio", { name: selected, exact: true })).toHaveAttribute(
            "aria-checked",
            "true",
        );
        const item = page.getByRole("menuitemradio", { name, exact: true });
        await expect(item).toHaveAttribute("aria-checked", "false");
        await item.click();
        await expect(page.locator(".vq-desktop-agent")).toHaveCount(name === "Enable" ? 1 : 0);
        await expect(tools).toBeVisible();
        await page.reload();
        await expect(page.locator(".vq-user-trigger")).toBeVisible();
        await expect(page.locator(".vq-desktop-agent")).toHaveCount(name === "Enable" ? 1 : 0);
    }
});

for (const lang of ["zh", "en"] as const) {
    const zh = lang === "zh";
    test(`design panels stay localized and usable after changing case type · ${lang}`, async ({ page }) => {
        await page.setViewportSize(zh ? { width: 1280, height: 800 } : { width: 1440, height: 900 });
        await page.goto("/tests/renderer-feedback.html?recording&lang=" + lang);
        await page.locator("html").evaluate((el, dark) => {
            el.dataset.theme = dark ? "dark" : "light";
        }, zh);
        const root = page.getByTestId("recording-workspace");
        const title = page.getByTestId("recording-title");
        await expect(title).toBeVisible();
        await expectThemeBorder(root.locator(".recording-toolbox"));
        const kind = root.locator("select").filter({ has: page.locator('option[value="WRITE"]') });
        await kind.selectOption("WRITE");
        await expect(root.getByText(zh ? /持久化检查点/ : /Persistence checkpoint/).first()).toBeVisible();
        const tabs = root.locator(".recording-tabs button");
        await expect(tabs).toHaveCount(6);
        for (const tab of await tabs.all()) {
            await tab.click();
            const panel = root.locator(".recording-tool-content:visible");
            await expect(panel).toBeVisible();
            await expect(tab).toHaveAttribute("aria-current", "page");
            expect.soft(await panel.evaluate(inspectFieldFrames), await tab.innerText()).toEqual([]);
            const groups = panel.locator("fieldset:visible");
            const nestedFrames = await groups.evaluateAll((nodes) =>
                nodes
                    .filter((node) => getComputedStyle(node).borderInlineStartWidth !== "0px")
                    .map((node) => node.querySelector("legend")?.innerText),
            );
            expect.soft(nestedFrames, await tab.innerText()).toEqual([]);
            if (process.env.VERIQ_DESKTOP_REVIEW)
                await root.screenshot({
                    path: test.info().outputPath(lang + "-" + (await tab.getAttribute("data-testid")) + ".png"),
                });
            expect
                .soft(await panel.evaluate((el) => el.scrollWidth - el.clientWidth), await tab.innerText())
                .toBeLessThanOrEqual(1);
            expect.soft(await panel.innerText()).not.toMatch(/[\u4e00-\u9fff][^\n]* \/ [A-Z]/);
        }
        await page.getByTestId("recording-tab-steps").click();
        const phases = root.locator(".recording-phase");
        await expect(phases).toHaveCount(5);
        for (const phase of await phases.all()) {
            const title = await phase.getByRole("heading").boundingBox();
            const add = await phase.getByRole("button", { name: zh ? "添加步骤" : "Add step" }).boundingBox();
            if (!title || !add) throw new Error("Expected a visible phase and action");
            expect(Math.abs(title.y + title.height / 2 - add.y - add.height / 2)).toBeLessThanOrEqual(1);
            expect(title.x + title.width).toBeLessThan(add.x);
        }
        await tabs.first().click();
        await expect(kind).toHaveValue("WRITE");
        await expect(title).toHaveCSS("padding-left", "12px");
        await expect(title).toHaveCSS("height", "36px");
        await kind.selectOption("READ");
        await expect(root.getByText(zh ? /持久化检查点/ : /Persistence checkpoint/)).toHaveCount(0);
    });

    test(`cleanup fields and feedback follow the active locale · ${lang}`, async ({ page }) => {
        await page.goto("/tests/renderer-feedback.html?retention&lang=" + lang);
        const inputs = page.getByRole("spinbutton");
        await expect(inputs).toHaveCount(3);
        await expect(page.getByText(zh ? /执行元数据、离线包/ : /Run metadata, offline packages/)).toBeVisible();
        await expect(inputs.nth(1)).toHaveValue("30");
        await expect(inputs.last()).toHaveValue("50");
        const form = page.locator("form");
        if (process.env.VERIQ_DESKTOP_REVIEW) await page.screenshot({ path: test.info().outputPath("cleanup.png") });
        expect.soft(await form.innerText()).not.toMatch(/[\u4e00-\u9fff][^\n]* \/ [A-Z]/);
        const widths = await inputs.evaluateAll((nodes) => nodes.map((el) => el.getBoundingClientRect().width));
        expect.soft(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
        await form.getByRole("button").click();
        await page.evaluate(() => window.rendererControl.finish());
        const dialog = page.getByRole("dialog");
        await expect(dialog).toHaveAttribute("data-result", "success");
        await expect(dialog).toContainText(zh ? "已检查执行" : "Runs examined");
        expect(await dialog.innerText()).not.toContain(zh ? "Runs examined" : "已检查执行");
    });
}

test("recording keeps an off-page version and reveals only the associated binding", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?recording&versions");
    const picker = page.getByRole("combobox", { name: "Fixture version", exact: true });
    const binding = page.getByRole("textbox", { name: /Fixture input bindings/ });
    await expect(binding).toHaveCount(0);
    await picker.click();
    await picker.fill("Demo");
    await page.getByRole("button", { name: "Load more" }).click();
    await page.getByRole("button", { name: "Load less" }).click();
    await expect(page.getByRole("option", { name: /Demo final/ })).toHaveCount(0);
    await page.getByRole("button", { name: "Load more" }).click();
    await page.getByRole("option", { name: /Demo final/ }).click();
    await expect(picker).toHaveValue(/Demo final/);
    await binding.fill('{"code":"XYZ"}');
    await page.getByTestId("recording-tab-data").click();
    await page.getByTestId("recording-tab-settings").click();
    await expect(binding).toHaveValue('{"code":"XYZ"}');
    await picker.click();
    await picker.press("Escape");
    await expect(picker).toBeFocused();
    await picker.click();
    await page.getByRole("option", { name: "Choose version" }).click();
    await expect(binding).toHaveCount(0);
});
test("desktop tools keep the recording draft while opening resource editors and local panels", async ({ page }) => {
    test.setTimeout(90000);
    await page.goto("/tests/renderer-feedback.html?tools");
    await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
    const nav = page.locator(".desktop-sidebar");
    const visit = (name: string) => nav.getByRole("button", { name, exact: true }).click();
    await visit("Browser test design");
    const title = page.getByTestId("recording-title");
    await title.fill("Review");
    await page.getByTestId("recording-tab-resources").click();
    const selector = page.getByTestId("recording-resource-kind");
    await expect(selector).toBeVisible();
    const panel = page.getByTestId("recording-resources-panel");
    await expect(page.locator(".recording-browser")).toBeHidden();
    for (const value of [
        "DATASET",
        "FIXTURE",
        "ASSERTION",
        "ENVIRONMENT",
        "FLOW",
        "CASE",
        "SUITE",
        "ELEMENT_CATALOG",
        "IDENTITY",
        "AI",
    ]) {
        await selector.selectOption(value);
        await expect(panel.locator(":scope > :not(label):visible").first()).toBeVisible();
        expect.soft(await panel.evaluate((el) => el.scrollWidth - el.clientWidth), value).toBeLessThanOrEqual(1);
        if (process.env.VERIQ_DESKTOP_REVIEW) await page.screenshot({ path: test.info().outputPath(value + ".png") });
    }
    await page.getByTestId("recording-tab-settings").click();
    await expect(page.locator(".recording-browser")).toBeVisible();
    await expect(title).toHaveValue("Review");
    for (const name of ["Cloud resources", "Reports & history", "AI assistance", "Agent", "Overview"]) {
        await visit(name);
        await expect(nav.getByRole("button", { name, exact: true })).toHaveAttribute("aria-current", "page");
        await expect(page.locator(".desktop-content main")).not.toBeEmpty();
        if (name === "AI assistance") {
            const purpose = page.getByRole("combobox", { name: "Purpose", exact: true });
            const run = page.getByRole("combobox", { name: "Run report", exact: true });
            for (const choice of ["Failure analysis", "Boundary suggestions", "Case draft"]) {
                await purpose.click();
                await page.getByRole("option", { name: choice, exact: true }).click();
                if (choice === "Failure analysis") await expect(run).toHaveAttribute("aria-required", "true");
                else await expect(run).not.toHaveAttribute("aria-required", "true");
            }
            await expect(page.locator(".vq-monaco:visible .monaco-editor")).toHaveCount(2, { timeout: 20000 });
        }
        if (name === "Reports & history") {
            const local = page.getByRole("button", { name: "Local reports", exact: true });
            await local.click();
            await expect(local).toHaveAttribute("aria-pressed", "true");
            await expect(page.getByRole("heading", { name: "Historical runs" })).toBeVisible();
            await expect(page.getByText("No local workspace connected")).toBeVisible();
            await page.locator("summary").filter({ hasText: "Local operation audit" }).click();
            await expect(page.getByRole("table", { name: "Local operation audit" })).toBeVisible();
            await page.getByRole("button", { name: "Cloud reports", exact: true }).click();
            await expect(local).toHaveAttribute("aria-pressed", "false");
            await local.click();
        }
        if (process.env.VERIQ_DESKTOP_REVIEW) await page.screenshot({ path: test.info().outputPath(name + ".png") });
    }
});

test("settings keep unsaved input across diagnostics, recovery details and resource limits", async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 650 });
    await page.goto("/tests/renderer-feedback.html?tools");
    await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
    const settings = page.getByRole("button", { name: "Desktop settings", exact: true });
    await settings.click();
    const modal = page.locator(".desktop-settings");
    const origin = modal.getByRole("textbox", { name: "Server origin" });
    await origin.fill("https://pending.example");
    for (const name of ["Diagnostics", "Issuer trust", "Workspace", "Concurrency & resources", "Connection"]) {
        await modal.getByRole("button", { name, exact: true }).click();
        if (name === "Diagnostics") {
            const toggle = modal.locator("summary").filter({ hasText: "Credentials and updates" });
            await toggle.focus();
            await toggle.press("Enter");
            await expect(modal.getByRole("button", { name: "Prepare verified update" })).toBeVisible();
            await expect(modal.getByText(/\.tar\.gz.*\.sha256.*\.sig/)).toBeVisible();
            await expect(modal.getByRole("spinbutton")).toHaveCount(3);
            await modal.getByRole("button", { name: "Run diagnostics" }).click();
            await page.getByRole("button", { name: "OK", exact: true }).click();
            await expect(page.getByTestId("diagnostics")).toBeVisible();
        }
        if (name === "Issuer trust")
            await expect(modal.getByRole("textbox", { name: "Verified fingerprint" })).toBeVisible();
        expect.soft(await modal.evaluate((el) => el.scrollWidth - el.clientWidth), name).toBeLessThanOrEqual(1);
        if (process.env.VERIQ_DESKTOP_REVIEW) await page.screenshot({ path: test.info().outputPath(name + ".png") });
    }
    await expect(origin).toHaveValue("https://pending.example");
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
    await expect(settings).toBeFocused();
});

test("live slots retain identity through details, dismissed cancellation and resource settings", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools&slots");
    await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
    await page.getByRole("button", { name: "Concurrency", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "Concurrency", exact: true });
    const slot = modal.locator(".agent-slot").filter({ hasText: "Checkout" });
    await expect(slot.locator(".vq-state")).toHaveText("Running");
    await slot.locator("summary").click();
    await expect(slot.getByText("Generation 2")).toBeVisible();
    await slot.getByRole("button", { name: "Cancel task" }).click();
    const confirm = page.getByRole("dialog", { name: "Confirm task cancellation" });
    await expect(confirm).toContainText("44444444-4444-4444-8444-444444444444");
    await page.keyboard.press("Escape");
    await expect(confirm).toHaveCount(0);
    await modal.getByRole("button", { name: "Pause intake" }).click();
    await modal.getByRole("button", { name: "Resume intake" }).click();
    await modal.getByRole("button", { name: "Concurrency & resources" }).click();
    const limit = modal.getByRole("spinbutton", { name: "Local limit" });
    await expect(limit).toHaveAccessibleDescription(/1 to 8/);
    await expect(modal.locator(".agent-options")).toHaveCSS("border-inline-start-width", "0px");
    await limit.fill("3");
    await modal.getByRole("checkbox", { name: "Dynamic concurrency" }).check();
    if (process.env.VERIQ_DESKTOP_REVIEW) await page.screenshot({ path: test.info().outputPath("limits.png") });
    await modal.getByRole("button", { name: "Save", exact: true }).click();
    await expect(modal.getByText("Saved", { exact: true })).toBeVisible();
    await modal.getByRole("button", { name: "Back to slots" }).click();
    await expect(slot).toBeVisible();
});

test("restored drafts reveal the saved step editor and retain changes after switching panels", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?recording&resume");
    const picker = page.getByRole("combobox", { name: "Local draft", exact: true });
    await picker.click();
    await picker.fill("Checkout");
    const option = page.getByRole("option", { name: /Checkout/ });
    await expect(option).toContainText("111111111111");
    await expect(option).not.toContainText("11111111-1111-4111-8111");
    await picker.press("ArrowDown");
    await picker.press("Enter");
    await expect(page.getByTestId("recording-title")).toHaveValue("Checkout");
    await page.getByTestId("recording-tab-steps").click();
    const step = page.getByTestId("recording-step-city");
    await step.locator("summary").press("Enter");
    const fields = step.locator(".recording-step-fields");
    await expect(fields).toBeVisible();
    const critical = fields.getByRole("checkbox", { name: "Critical" });
    await expect(critical).toBeVisible();
    const criticalBox = await critical.boundingBox();
    const enabledBox = await step.getByRole("checkbox", { name: "Enabled", exact: true }).boundingBox();
    if (!criticalBox || !enabledBox) throw new Error("Expected visible step checkboxes");
    expect(Math.abs(criticalBox.x - enabledBox.x)).toBeLessThanOrEqual(1);
    await step.getByRole("textbox", { name: "Note", exact: true }).fill("Shipping address");
    await expect(step.getByRole("textbox", { name: "Value (bindings allowed)" })).toHaveValue("Paris");
    await expect(step).not.toContainText("选择字段");
    expect(await step.evaluate(inspectFieldFrames)).toEqual([]);
    for (const name of ["Before assertions", "Observers", "Extractions", "After assertions"]) {
        const opener = step.getByRole("button", { name: "Add " + name, exact: true });
        await opener.press("Enter");
        const nested = step.getByRole("region", { name, exact: true }).locator(".vq-item").first();
        await expect(nested).toBeVisible();
        if (name === "Observers") {
            const match = nested.locator(".vq-json-add");
            await expect(match).toHaveCount(2);
            for (const entry of await match.all()) {
                const key = entry.getByRole("textbox");
                const add = entry.getByRole("button", { name: "Add field" });
                const inputBox = await key.boundingBox();
                const buttonBox = await add.boundingBox();
                if (!inputBox || !buttonBox) throw new Error("Missing match field controls");
                expect(
                    Math.abs(inputBox.y + inputBox.height / 2 - buttonBox.y - buttonBox.height / 2),
                ).toBeLessThanOrEqual(1);
                await key.fill("code");
                await add.press("Enter");
                const member = nested.locator(".vq-json-member");
                await expect(member).toHaveCount(1);
                expect(await nested.evaluate(inspectFieldFrames)).toEqual([]);
                await member.getByRole("button", { name: /Remove code/ }).press("Enter");
                await expect(member).toHaveCount(0);
            }
        }
        if (name.endsWith("assertions")) {
            const check = nested.getByRole("checkbox", { name: "Expected", exact: true });
            const caption = check.locator("..").getByText("Expected", { exact: true });
            const box = await check.boundingBox();
            const text = await caption.boundingBox();
            if (!box || !text) throw new Error("Missing assertion checkbox");
            expect(box.x + box.width).toBeLessThan(text.x);
        }
        expect.soft(await nested.evaluate(inspectFieldFrames), name).toEqual([]);
        if (process.env.VERIQ_DESKTOP_REVIEW) await nested.screenshot({ path: test.info().outputPath(name + ".png") });
        expect.soft(await fields.evaluate((el) => el.scrollWidth - el.clientWidth), name).toBeLessThanOrEqual(1);
        await nested.getByRole("button", { name: "Remove", exact: true }).first().press("Enter");
        await expect(nested).toHaveCount(0);
    }
    await expect(step.getByRole("textbox", { name: "Note", exact: true })).toHaveValue("Shipping address");
    if (process.env.VERIQ_DESKTOP_REVIEW) await step.screenshot({ path: test.info().outputPath("step.png") });
    expect(await step.evaluate((el) => getComputedStyle(el).borderInlineStartWidth)).toBe("0px");
    const enabled = step.getByRole("checkbox", { name: "Enabled", exact: true });
    await expect(enabled).toBeChecked();
    await expect(enabled.locator("..")).toHaveCSS("display", "flex");
    await expect(step.getByRole("button", { name: "Remove", exact: true })).toBeEnabled();
    await page.getByTestId("recording-tab-run").click();
    const runtime = page.getByRole("combobox", { name: "Runtime", exact: true });
    await runtime.click();
    await page.getByRole("option", { name: /Test runtime/ }).click();
    await page.getByTestId("recording-tab-steps").click();
    await expect(step.getByRole("textbox", { name: "Note", exact: true })).toHaveValue("Shipping address");
    await page.getByTestId("recording-tab-run").click();
    await expect(runtime).toHaveValue(/Test runtime/);
});

test("original report rejects mismatched attempts and retries without losing the slot", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools&slots&original");
    await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
    await page.getByRole("button", { name: "Concurrency", exact: true }).click();
    const slot = page.locator(".agent-slot").filter({ hasText: "Checkout" });
    await slot.locator("summary").click();
    const trigger = slot.getByRole("button", { name: "Original report" });
    await trigger.click();
    const report = page.getByRole("dialog", { name: "Original report" });
    await expect(report.getByRole("alert")).toHaveText("Report unavailable");
    await expect(report.locator("dl")).toHaveCount(0);
    await report.getByRole("button", { name: "Retry" }).click();
    await expect(report.locator("dd")).toHaveCount(8);
    await expect(report).toContainText("33333333-3333-4333-8333-333333333333");
    await expect(report.getByText("12", { exact: true })).toBeVisible();
    if (process.env.VERIQ_DESKTOP_REVIEW) await page.screenshot({ path: test.info().outputPath("original.png") });
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(slot.getByText("Generation 2")).toBeVisible();
});
