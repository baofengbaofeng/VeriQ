import { createHash } from "node:crypto";
import { test, expect, type Locator } from "../support/interactive-test";
import { inspectFieldFrames } from "../browser/polish/geometry";
/**
 * Use the actual completion and rejection of controlled IPC to drive the production form and verify the same
 * dialog, a stable background and focus restoration; this check is not claimed as native maintenance acceptance.
 */
declare global {
    interface Window {
        identityWorkbook: {
            calls: { name: string; args: { input?: { requestId: string }; requestId?: string } }[];
            reads: number[];
            hold: boolean;
            reject: boolean;
        };
        historyControl: {
            selected: string;
            cancelled: string[];
            reads: { operation: string; query: Record<string, unknown> }[];
            fail: boolean;
        };
        resourceWrites: unknown[];
        conversationCalls: string[];
        lifecycleRequests: string[];
        aiControl: { requests: unknown[]; draftAvailable: boolean; holdResource: boolean; reviewReady: boolean };
        rendererControl: { calls: number; finish(): void; finishDevice(): void; fail(): void; unmount(): void };
    }
}
/**
 * Resolve the theme token in the same context, including dialogs rendered outside the shell.
 */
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

async function checkBothThemes(control: Locator, panel: Locator, name: string) {
    for (const theme of ["light", "dark"]) {
        await control
            .page()
            .locator("html")
            .evaluate((node, value) => node.setAttribute("data-theme", value), theme);
        await expect(control).toBeInViewport({ ratio: 1 });
        if (process.env.VERIQ_DESKTOP_REVIEW)
            await panel.screenshot({ path: test.info().outputPath(`${name}-${theme}.png`) });
    }
}

for (const language of ["en", "zh"]) {
    test(`settings retains input and the same Dialog through failure (${language})`, async ({ page }) => {
        await page.goto(`/tests/renderer-feedback.html?lang=${language}`);
        await page
            .getByRole("button", { name: language === "en" ? "Desktop settings" : "客户端设置", exact: true })
            .click();
        const origin = page.getByRole("textbox", { name: language === "en" ? "Server origin" : "服务端地址" });
        await expect(origin).toBeVisible();
        const proxy = page.getByRole("textbox", { name: language === "en" ? /HTTP\(S\) proxy/ : /HTTP\(S\) 代理/ });
        await expect(proxy).toHaveAccessibleDescription(language === "en" ? /system proxy/ : /使用系统代理/);
        await checkBothThemes(proxy, page.getByRole("dialog"), "connection");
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

test("collapsed desktop status anchors keyboard help beside its icon", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools&slots");
    await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
    await page.locator(".desktop-header .vq-hamburger").click();
    const status = page.locator(".sidebar-status .vq-state");
    await page.getByRole("button", { name: "Agent", exact: true }).press("Tab");
    await expect(status).toBeFocused();
    const hint = page.locator(".vq-tooltip");
    await expect(hint).toContainText("Agent · Node demo");
    const icon = await status.boundingBox();
    const popup = await hint.boundingBox();
    if (!icon || !popup) throw new Error("Missing desktop status or tooltip");
    expect(popup.x).toBeGreaterThanOrEqual(icon.x + icon.width);
    expect(Math.abs(popup.y + popup.height / 2 - icon.y - icon.height / 2)).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await expect(hint).toHaveCount(0);
    await expect(status).toBeFocused();
});

test("correcting the focused desktop origin clears its native validation error", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    await page.getByRole("button", { name: "Desktop settings" }).click();
    const origin = page.getByRole("textbox", { name: "Server origin" });
    await origin.fill("invalid");
    await origin.press("Enter");
    await expect(origin).toBeFocused();
    await expect(origin).toHaveAttribute("aria-invalid", "true");
    await origin.fill("https://changed.example");
    await expect(origin).not.toHaveAttribute("aria-invalid", "true");
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(0);
    await origin.press("Enter");
    await expect(page.locator('[role="dialog"][data-result]')).toHaveAttribute("data-result", "pending");
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(1);
    await page.evaluate(() => window.rendererControl.fail());
    await page.getByRole("button", { name: "OK" }).click();
    await expect(origin).toHaveValue("https://changed.example");
});

test("desktop workspace settings yield focus to evidence drawers and recover the connection draft", async ({
    page,
}) => {
    await page.goto("/tests/renderer-feedback.html?tools");
    await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
    await page.getByRole("button", { name: "Desktop settings" }).click();
    const origin = page.getByRole("textbox", { name: "Server origin" });
    await origin.fill("https://draft.example");
    await page.getByRole("button", { name: "Workspace", exact: true }).click();
    await expect(page.getByText(/Manage test data sensitivity/)).toBeVisible();
    const add = page.getByRole("button", { name: "Add log connection" });
    await add.click();
    const settings = page.locator(".desktop-settings");
    await expect(settings).toBeHidden();
    await page.getByRole("button", { name: "Save connection" }).click();
    await expect(page.getByRole("textbox", { name: "Connection name" })).toBeFocused();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(settings).toBeVisible();
    await expect(add).toBeFocused();
    await page.getByRole("tab", { name: "Database connections" }).click();
    const database = page.getByRole("button", { name: "Add database connection" });
    await database.click();
    const engine = page.getByRole("combobox", { name: "Database engine" });
    await engine.click();
    const oracle = page.getByRole("option", { name: "Oracle" });
    await expect(oracle).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(oracle).toBeHidden();
    await expect(page.getByRole("dialog", { name: "Add database connection" })).toBeVisible();
    await expect(engine).toHaveAttribute("aria-expanded", "false");
    await expect(engine).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(database).toBeFocused();
    await page.getByRole("button", { name: "Connection", exact: true }).click();
    await expect(origin).toHaveValue("https://draft.example");
});

test("desktop offline reports select the available source and explain missing prerequisites", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
    await page.getByRole("button", { name: "Reports & history", exact: true }).click();
    const local = page.getByRole("button", { name: "Local reports" });
    const cloud = page.getByRole("button", { name: "Cloud reports" });
    await expect(local).toHaveAttribute("aria-pressed", "true");
    await expect(cloud).toBeDisabled();
    await expect(cloud).toHaveAttribute("aria-pressed", "false");
    await page.evaluate(() => {
        const state = window.veriq.state;
        window.veriq.state = async () => ({ ...(await state()), sourceWorkbench: true });
    });
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(local).toBeDisabled();
    await expect(local).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByText(/Install the desktop Runtime for local reports/)).toBeVisible();
});

test("desktop diagnostics keep the migration trigger visible after feedback", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 640 });
    await page.goto("/tests/renderer-feedback.html");
    await page.getByRole("button", { name: "Desktop settings" }).click();
    await page.getByRole("button", { name: "Diagnostics" }).click();
    await page.getByText("Credentials and updates", { exact: true }).click();
    const migrate = page.getByRole("button", { name: "Migrate local credentials" });
    await migrate.click();
    await expect(page.locator('[role="dialog"][data-result]')).toHaveAttribute("data-result", "pending");
    await page.evaluate(() => window.rendererControl.finish());
    await page.getByRole("button", { name: "OK" }).click();
    await expect(migrate).toBeFocused();
    await expect(migrate).toBeInViewport({ ratio: 0.99 });
    const diagnostics = page.getByRole("region", { name: "Diagnostics", exact: true });
    const recover = diagnostics.getByRole("button", { name: "Recover empty vault initialization" });
    for (const target of [migrate, recover]) {
        if (target === recover) await page.keyboard.press("Tab");
        await expect(target).toBeFocused();
        await expect
            .poll(() =>
                target.evaluate((control) => {
                    const settings = control.closest(".desktop-settings");
                    if (!settings) return 0;
                    return settings.getBoundingClientRect().bottom - control.getBoundingClientRect().bottom;
                }),
            )
            .toBeGreaterThanOrEqual(12);
    }
});

test("desktop settings return to the connection draft when workspace access changes", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools");
    await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
    await page.getByRole("button", { name: "Desktop settings" }).click();
    const origin = page.getByRole("textbox", { name: "Server origin" });
    await origin.fill("https://changed.example");
    const workspace = page.getByRole("button", { name: "Workspace", exact: true });
    await workspace.click();
    await expect(page.getByRole("heading", { name: "Evidence sources" })).toBeVisible();
    await page.evaluate(() => {
        const state = window.veriq.state;
        window.veriq.state = async () => {
            const current = await state();
            if (current.workspace) return { ...current, workspace: { ...current.workspace, permissions: [] } };
            return current;
        };
    });
    await expect(workspace).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Connection", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(origin).toHaveValue("https://changed.example");
});

test("desktop diagnostics align single-line labels and values without clipping long values", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    await page.getByRole("button", { name: "Desktop settings" }).click();
    await page.evaluate(() => {
        const state = window.veriq.state;
        window.veriq.state = async () => ({
            ...(await state()),
            diagnostics: { platform: "darwin", arch: "arm64", candidate: "sample".repeat(50) },
        });
    });
    await page.getByRole("button", { name: "Diagnostics" }).click();
    const rows = page.locator(".desktop-settings-content dl > div");
    await expect(rows).toHaveCount(3);
    await expect(rows.first()).toHaveCSS("height", "36px");
    const label = await rows.first().locator("dt").boundingBox();
    const value = await rows.first().locator("dd").boundingBox();
    if (!label || !value) throw new Error("Missing diagnostics label or value");
    expect(Math.abs(label.y + label.height / 2 - value.y - value.height / 2)).toBeLessThanOrEqual(1);
    expect(await rows.last().evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});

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
    const expectRequired = async (input: Locator) => {
        await expect(input).toHaveAttribute("required", "");
        const mark = input.locator("..").locator(".field-required");
        await expect(mark).toHaveAttribute("aria-hidden", "true");
        const gap = await mark.evaluate((star) => {
            const text = star.nextSibling;
            if (!text) throw new Error("Required marker has no field label");
            const range = document.createRange();
            range.selectNodeContents(text);
            return range.getBoundingClientRect().left - star.getBoundingClientRect().right;
        });
        expect.soft(gap).toBeGreaterThanOrEqual(4);
        expect.soft(gap).toBeLessThanOrEqual(6);
    };
    await page.goto("/tests/renderer-feedback.html");
    await page.getByRole("button", { name: "Desktop tools" }).click();
    for (const selector of [".desktop-header h1", ".desktop-sidebar .vq-nav-item span >> nth=0", ".metric"]) {
        const size = await page
            .locator(selector)
            .evaluate((node) => Number.parseFloat(getComputedStyle(node).fontSize));
        expect(size).toBeLessThanOrEqual(16);
    }
    await page.getByRole("button", { name: "Desktop settings", exact: true }).click();
    await expectRequired(page.getByRole("textbox", { name: "Server origin" }));
    await page.getByRole("button", { name: "Issuer trust" }).click();
    for (const label of ["Public issuer JSON", "Verified fingerprint"]) {
        const input = page.getByRole("textbox", { name: label, exact: true });
        await expectRequired(input);
    }
});

for (const language of ["en", "zh"]) {
    test(`issuer trust locates invalid input and preserves it after host rejection (${language})`, async ({ page }) => {
        await page.goto(`/tests/renderer-feedback.html?lang=${language}`);
        const zh = language === "zh";
        const settings = page.getByRole("button", { name: zh ? "客户端设置" : "Desktop settings" });
        await settings.press("Enter");
        const modal = page.locator(".desktop-settings");
        await modal.getByRole("button", { name: zh ? "签发者信任" : "Issuer trust" }).press("Enter");
        const issuer = modal.getByRole("textbox", { name: zh ? "公钥 JSON" : "Public issuer JSON" });
        const fingerprint = modal.getByRole("textbox", { name: zh ? "已核对的 SHA256 指纹" : "Verified fingerprint" });
        const submit = modal.getByRole("button", { name: zh ? "建立信任" : "Trust issuer" });
        await expect(submit).toBeDisabled();
        await fingerprint.fill("short");
        for (const invalid of ["{", "null", "[]", "{}"]) {
            await issuer.fill(invalid);
            await submit.press("Enter");
            await expect(issuer).toBeFocused();
            await expect(issuer).toHaveAttribute("aria-invalid", "true");
            await expect(issuer).toHaveAccessibleDescription(zh ? /有效的公钥 JSON/ : /valid public issuer JSON/);
        }
        const value = JSON.stringify({
            issuerId: "example",
            revision: 1,
            keys: [
                {
                    keyId: "sample",
                    algorithm: "Ed25519",
                    publicKey: "A".repeat(43) + "=",
                    fingerprint: "a".repeat(64),
                    revoked: false,
                },
            ],
        });
        await issuer.fill(value);
        await expect(issuer).not.toHaveAttribute("aria-invalid", "true");
        await submit.press("Enter");
        await expect(fingerprint).toBeFocused();
        await expect(fingerprint).toHaveAccessibleDescription(/64/);
        expect(await page.evaluate(() => window.rendererControl.calls)).toBe(0);
        await fingerprint.fill("a".repeat(64));
        await submit.press("Enter");
        const result = page.locator('[role="dialog"][data-result]');
        await expect(result).toHaveAttribute("data-result", "pending");
        await expect(
            modal.locator(".desktop-settings-content:visible .desktop-settings-actions button"),
        ).toBeDisabled();
        await page.evaluate(() => window.rendererControl.fail());
        await expect(result).toHaveAttribute("data-result", "failure");
        await result.getByRole("button", { name: zh ? "确定" : "OK", exact: true }).click();
        await expect(submit).toBeFocused();
        await expect(issuer).toHaveValue(value);
        await expect(fingerprint).toHaveValue("a".repeat(64));
        await page.keyboard.press("Escape");
        await expect(settings).toBeFocused();
        expect(await page.evaluate(() => window.rendererControl.calls)).toBe(1);
    });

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
    const widths = await tabs
        .getByRole("button")
        .evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().width));
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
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

for (const lang of ["en", "zh"]) {
    test(`recording execution variables require a JSON object before trial or launch · ${lang}`, async ({ page }) => {
        await page.goto("/tests/renderer-feedback.html?recording&resume&lang=" + lang);
        await page.getByTestId("recording-tab-run").click();
        const field = page.getByRole("textbox", { name: lang === "zh" ? /初始变量值/ : /initial variable values/ });
        const hint = lang === "zh" ? "请输入 JSON 对象，或留空" : "Enter a JSON object or leave this field blank";
        for (const value of ["[", "[]", "null", "1", '"text"']) {
            await field.fill(value);
            await expect(field).toHaveValue(value);
            await expect(field).toHaveAttribute("aria-invalid", "true");
            await expect(field).toHaveAccessibleDescription(hint);
            await expect(page.getByTestId("recording-trial")).toBeDisabled();
            await expect(page.getByTestId("recording-launch")).toBeDisabled();
        }
        await page.getByTestId("recording-tab-settings").click();
        await page.getByTestId("recording-tab-run").click();
        await expect(field).toHaveValue('"text"');
        for (const value of ['{"city":"Paris"}', "  ", ""]) {
            await field.fill(value);
            await expect(field).not.toHaveAttribute("aria-invalid", "true");
            await expect(page.getByText(hint)).toHaveCount(0);
        }
    });
}

test("recording column errors keep the selection and hide host details", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?columns");
    const dataset = page.getByTestId("recording-bind-version");
    await expect(dataset.getByRole("combobox")).toHaveAttribute("aria-required", "true");
    await expect(dataset.locator("label [aria-hidden=true]")).toHaveText("*");
    const column = page.getByTestId("recording-bind-column");
    await column.selectOption("city");
    await page.evaluate(() => {
        const host = (window as unknown as { veriq: { localTable(request: { action: string }): Promise<unknown> } })
            .veriq;
        const read = host.localTable;
        let reject = true;
        host.localTable = async (request) => {
            if (request.action !== "choice") return read(request);
            if (reject) {
                reject = false;
                throw new Error("Private host detail");
            }
        };
    });
    const apply = page.getByTestId("recording-bind-apply");
    await apply.click();
    const error = page.getByRole("alert");
    await expect(error).toContainText("Check the column and try again");
    await expect(error).not.toContainText("Private host detail");
    await expect(column).toHaveValue("city");
    await expect(column).toBeFocused();
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(0);
    await apply.click();
    await expect(error).toHaveCount(0);
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(1);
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
    await expect(column).toBeFocused();
    await expect(column).toHaveValue("city");
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(0);
    await apply.click();
    await expect.poll(() => page.evaluate(() => window.rendererControl.calls)).toBe(1);
});

for (const language of ["en", "zh"]) {
    const zh = language === "zh";
    test(`capture preview keeps a named table through retry and scrolls inside the toolbox (${language})`, async ({
        page,
    }) => {
        await page.goto(`/tests/renderer-feedback.html?capture&lang=${language}`);
        const preview = page.getByTestId("recording-options-preview");
        const table = preview.getByRole("table");
        const search = preview.getByRole("searchbox", { name: zh ? "搜索数据" : "Search rows" });
        const name = page.getByTestId("recording-options-name");
        await name.fill("Demo");
        await expect(preview.getByRole("alert")).toContainText("AGENT_BUSY");
        await expect(table).toHaveAccessibleName(zh ? "采集预览" : "Capture preview");
        await expect(table.getByRole("columnheader")).toHaveCount(13);
        await expect(table.locator("tbody")).not.toContainText(zh ? "暂无数据" : "No data");
        await expect(search).toHaveCSS("padding-inline-start", "0px");
        await expect(search).toHaveCSS("padding-inline-end", "0px");
        const retry = preview.getByRole("button", { name: zh ? "重试预览" : "Retry preview" });
        await checkBothThemes(retry, preview, "retry");
        const toolbar = preview.locator(".vq-data-table-toolbar");
        const top = (item: Locator) => item.evaluate((node) => node.getBoundingClientRect().top);
        const sizeTop = await top(toolbar.getByRole("combobox"));
        const searchTop = await top(toolbar.locator(".vq-user-search"));
        const resetTop = await top(toolbar.getByRole("button", { name: zh ? "查看全部" : "All", exact: true }));
        const sortTop = await top(toolbar.getByRole("button", { name: zh ? "排序" : "Sort", exact: true }));
        expect(Math.abs(sizeTop - searchTop)).toBeLessThanOrEqual(1);
        expect(Math.abs(resetTop - sortTop)).toBeLessThanOrEqual(1);
        expect(resetTop).toBeGreaterThan(searchTop);
        await page.evaluate(() => {
            (window as unknown as { recording: { failed: boolean } }).recording.failed = false;
        });
        await retry.press("Enter");
        await expect(search).toBeFocused();
        await expect(name).toHaveValue("Demo");
        await expect(table.getByRole("cell", { name: "Oslo" })).toBeVisible();
        const scroll = preview.locator(".table-scroll");
        const first = table.locator("tbody td").nth(1);
        const position = () => first.evaluate((cell) => cell.getBoundingClientRect().left);
        const left = await position();
        await scroll.evaluate((node) => (node.scrollLeft = node.scrollWidth));
        await expect.poll(() => scroll.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
        expect(await position()).toBeCloseTo(left, 0);
        await expect(table.getByRole("cell", { name: "12" })).toBeInViewport();
        expect(await preview.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
        await search.fill("missing");
        await expect(table.locator("tbody td")).toHaveAttribute("colspan", "13");
        await expect(table.locator("tbody tr")).toHaveCSS("height", "48px");
        await expect(table.getByText(zh ? "暂无数据" : "No data", { exact: true })).toBeInViewport({ ratio: 1 });
        await search.fill("");
        await expect(first).toHaveText("Oslo");
        expect(await page.evaluate(() => window.rendererControl.calls)).toBe(0);
    });

    test(`local audit localizes operations and aligns both status columns through recovery (${language})`, async ({
        page,
    }) => {
        await page.goto(`/tests/renderer-feedback.html?tools&slots&history-host&uuid&audit&lang=${language}`);
        await page.getByRole("button", { name: zh ? "本机工具" : "Desktop tools", exact: true }).click();
        await page
            .locator(".desktop-sidebar")
            .getByRole("button", { name: zh ? "报告与历史" : "Reports & history" })
            .click();
        const section = page.locator(".desktop-report-audit");
        const title = zh ? "本机操作审计" : "Local operation audit";
        const summary = section.locator("summary").filter({ hasText: title });
        const table = section.getByRole("table", { name: title });
        const refresh = section.getByRole("button", { name: zh ? "刷新" : "Refresh" });
        const search = section.getByRole("searchbox");
        await expect(table).toHaveCount(0);
        await summary.press("Enter");
        await expect(table.locator("tbody tr")).toHaveCount(4);
        await expect(table.getByRole("columnheader").nth(2)).toHaveText(zh ? "操作" : "Operation");
        const name = zh ? "写入本机助手数据" : "Write local Agent data";
        const label = zh ? "搜索操作代码" : "Search operation codes";
        await expect(search).toHaveAccessibleName(label);
        await expect(search).toHaveAttribute("placeholder", label);
        const code = table.locator("tbody td:nth-child(3) code").first();
        await expect(code).toHaveText("localAgentWrite");
        await expect(code).toHaveCSS("font-family", /monospace/);
        for (const theme of ["light", "dark"]) {
            await page.locator("html").evaluate((node, value) => node.setAttribute("data-theme", value), theme);
            for (const [width, height] of [
                [1000, 650],
                [1280, 800],
                [1440, 900],
                [1920, 1080],
            ] as const) {
                await page.setViewportSize({ width, height });
                if (process.env.VERIQ_DESKTOP_REVIEW)
                    await section.screenshot({ path: test.info().outputPath(`audit-${theme}-${width}.png`) });
                const cells = table.locator("tbody tr").first().getByRole("cell");
                await expect(cells.nth(0)).toHaveCSS("width", "50px");
                await expect(cells.nth(1).locator("time")).toHaveAttribute("datetime", "2026-11-24T13:00:00Z");
                await expect(cells.nth(2)).toHaveText(`${name} · localAgentWrite`);
                await expect(cells.nth(2).locator("[tabindex]")).toHaveCount(0);
                for (const index of [4, 5]) {
                    const centers = await table.locator(`tr > :nth-child(${index})`).evaluateAll((nodes) =>
                        nodes.map((node) => {
                            const rect = (node.querySelector(".vq-state") ?? node).getBoundingClientRect();
                            return rect.left + rect.width / 2;
                        }),
                    );
                    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
                }
            }
        }
        const outcomes = table.locator("tbody td:nth-child(4) .vq-state");
        await expect(outcomes).toHaveText(
            zh ? ["成功", "失败", "已拒绝", "已中止"] : ["Succeeded", "Failed", "Denied", "Aborted"],
        );
        expect(await outcomes.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-tone")))).toEqual([
            "success",
            "danger",
            "warning",
            "neutral",
        ]);
        const deliveries = table.locator("tbody td:nth-child(5) .vq-state");
        await expect(deliveries.first()).toHaveText(zh ? "待补传" : "Pending delivery");
        await expect(deliveries.nth(1)).toHaveText(zh ? "已送达" : "Delivered");
        await search.fill(await code.innerText());
        const read = () =>
            page.evaluate(() => window.historyControl.reads.findLast((r) => r.operation === "operationAuditPage"));
        await expect.poll(read).toMatchObject({ query: { q: "localAgentWrite", page: 1, size: 10 } });
        await expect(table.locator("tbody td:nth-child(3) code")).toHaveText(["localAgentWrite", "localAgentWrite"]);
        await search.fill("missing");
        await expect(table.locator("tbody td")).toHaveAttribute("colspan", "5");
        await expect(table.locator("tbody tr")).toHaveCSS("height", "48px");
        await page.evaluate(() => {
            window.historyControl.fail = true;
        });
        await refresh.press("Enter");
        await expect(table.getByRole("alert")).toContainText("AGENT_BUSY");
        await expect(table.getByRole("columnheader")).toHaveCount(5);
        for (const index of [3, 4])
            await expect(table.getByRole("columnheader").nth(index)).toHaveCSS("text-align", "center");
        await expect(search).toHaveValue("missing");
        await page.evaluate(() => {
            window.historyControl.fail = false;
        });
        await refresh.press("Enter");
        await expect(section.getByRole("alert")).toHaveCount(0);
        await search.fill("");
        await expect(outcomes).toHaveCount(4);
        await summary.press("Space");
        await expect(table).toHaveCount(0);
        await expect(summary).toBeFocused();
    });
}

test("history only shows cancellation for eligible running rows and legacy running rows", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?history");
    await page.getByRole("heading", { name: "Local runs and uploads" }).waitFor();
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

for (const language of ["en", "zh"]) {
    test(`local history gives each run one focus stop and confirms its full ID (${language})`, async ({ page }) => {
        const zh = language === "zh";
        await page.goto(`/tests/renderer-feedback.html?history&uuid&errors&lang=${language}`);
        const id = "f4f3f960-670e-46fa-883b-279792796c91";
        const run = page.getByRole("button", { name: id.slice(-12), exact: true });
        await checkBothThemes(run, page.getByRole("table"), "local-runs");
        const cancel = page
            .getByRole("row")
            .filter({ has: run })
            .getByRole("button", {
                name: zh ? "取消执行" : "Cancel run",
            });
        await run.hover();
        await expect(page.getByRole("tooltip")).toHaveText(id);
        await page.mouse.move(0, 0);
        await expect(page.getByRole("tooltip")).toBeHidden();
        await run.focus();
        await expect(page.getByRole("tooltip")).toHaveText(id);
        await run.press("Enter");
        await expect.poll(() => page.evaluate(() => window.historyControl.selected)).toBe(id);
        await page.keyboard.press("Tab");
        await expect(cancel).toBeFocused();
        await cancel.press("Enter");
        const confirm = page.getByRole("dialog");
        await expect(confirm).toContainText(id);
        if (process.env.VERIQ_DESKTOP_REVIEW)
            await page.screenshot({ path: test.info().outputPath("cancel-local-run.png") });
        await page.keyboard.press("Escape");
        await expect(cancel).toBeFocused();
        await cancel.click();
        await confirm.getByRole("button", { name: zh ? "继续执行" : "Keep running", exact: true }).click();
        await expect(cancel).toBeFocused();
        expect(await page.evaluate(() => window.historyControl.cancelled)).toEqual([]);
        await cancel.click();
        await confirm.getByRole("button", { name: zh ? "确认取消" : "Confirm cancellation" }).click();
        await expect(confirm).toBeHidden();
        await expect.poll(() => page.evaluate(() => window.historyControl.cancelled)).toEqual([id]);
        await expect(page.locator("tbody time").first()).toHaveAttribute("datetime", "2026-11-24T13:00:00Z");
        const localTime = await page.evaluate(() => new Date("2026-11-24T13:00:00Z").toLocaleString("sv-SE"));
        await expect(page.locator("tbody time").first()).toHaveText(localTime);
        await expect(page.locator("tbody")).toContainText("AGENT_BUSY");
        const uploads = page.locator("tbody tr td:nth-child(5) .vq-state");
        const centers = await uploads.evaluateAll((badges) =>
            badges.map((badge) => {
                const rect = badge.getBoundingClientRect();
                return rect.left + rect.width / 2;
            }),
        );
        expect(centers).toHaveLength(4);
        expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
        await expect(page.getByRole("columnheader", { name: zh ? "回传错误" : "Upload error" })).toBeVisible();
        await expect(page.locator("tbody tr").last().getByRole("cell").nth(5)).toContainText("AGENT_BUSY");
        await page.setViewportSize({ width: 1920, height: 1080 });
        const excess = await run.evaluate((button) => {
            const cell = button.closest("td");
            if (!(button instanceof HTMLButtonElement) || !cell) throw new Error("Missing table run action");
            const style = getComputedStyle(cell);
            const action = getComputedStyle(button);
            const width = button.offsetWidth + parseFloat(action.marginLeft) + parseFloat(action.marginRight);
            return cell.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - width;
        });
        expect(excess).toBeLessThanOrEqual(1);
        await expect(page.locator("tbody").getByRole("button", { name: zh ? "取消执行" : "Cancel run" })).toHaveCount(
            2,
        );
    });
}

test("local history retries failed reads and resets native queries after paging and search", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?history&fail&paged");
    const failure = page.getByRole("alert");
    await expect(failure).toContainText("AGENT_BUSY");
    const headers = page.getByRole("columnheader");
    await expect(headers.nth(3)).toHaveCSS("text-align", "center");
    await expect(headers.nth(4)).toHaveCSS("text-align", "center");
    await page.evaluate(() => {
        window.historyControl.fail = false;
    });
    await page.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect(failure).toHaveCount(0);
    const search = page.getByRole("searchbox", { name: "Search history" });
    await expect(search).toBeFocused();
    const query = () => page.evaluate(() => window.historyControl.reads.at(-1)?.query);
    await expect.poll(query).toMatchObject({ page: 1, size: 10 });
    await page.getByRole("navigation").getByText("2", { exact: true }).click();
    await expect.poll(query).toMatchObject({ page: 2, size: 10 });
    await search.fill("missing");
    await expect.poll(query).toMatchObject({ page: 1, size: 10, q: "missing" });
    await expect(page.locator("tbody")).toContainText("No matching runs");
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(page.locator("tbody")).toContainText("run-0");
});

test("local history filters both states and sends ordered sorting to the native query", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?history&paged");
    const query = () => page.evaluate(() => window.historyControl.reads.at(-1)?.query);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const choose = async (name: string, value: string) => {
        await page.getByRole("menuitem", { name, exact: true }).press("ArrowRight");
        const option = page.getByRole("menuitemradio", { name: value, exact: true });
        await option.press("Enter");
        await expect(option).toBeChecked();
        await option.press("ArrowLeft");
    };
    await button("Filter").click();
    for (const [value, state] of [
        ["Running", "RUNNING"],
        ["Quarantined, recovery required", "QUARANTINED"],
        ["Finished", "FINISHED"],
    ] as const) {
        await choose("Run state", value);
        await expect.poll(query).toMatchObject({ state });
    }
    for (const [value, uploadState] of [
        ["Complete", "COMPLETE"],
        ["Pending", "PENDING"],
    ] as const) {
        await choose("Upload state", value);
        await expect.poll(query).toMatchObject({ state: "FINISHED", uploadState });
    }
    await page.keyboard.press("Escape");
    await button("2").click();
    await button("Sort").click();
    await choose("Created", "Descending");
    await choose("Upload state", "Ascending");
    await expect.poll(query).toMatchObject({
        page: 1,
        size: 10,
        state: "FINISHED",
        uploadState: "PENDING",
        sort: "createdAt:desc,uploadState:asc",
    });
    await page.getByRole("menuitem", { name: "Default sorting" }).click();
    await button("All").click();
    await expect.poll(query).toEqual({ page: 1, size: 10 });
    await page.evaluate(() => {
        window.historyControl.fail = true;
    });
    await expect(page.getByRole("alert")).toContainText("AGENT_BUSY");
    await expect(button("Cancel run")).toHaveCount(0);
});

test("local history in the workbench preserves report alignment and reports cancellation failure", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools&slots&history-host&uuid");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Desktop tools").click();
    await page.locator(".desktop-sidebar").getByRole("button", { name: "Reports & history" }).click();
    await button("Local reports").click();
    const id = "f4f3f960-670e-46fa-883b-279792796c91";
    const run = button(id.slice(-12));
    await expect(run).toBeVisible();
    const summary = page.locator("summary").filter({ hasText: "Local operation audit" });
    await summary.press("Enter");
    await expect(page.getByRole("table", { name: "Local operation audit" })).toBeVisible();
    const headings = page.getByRole("heading", { name: "Local runs and uploads" });
    const report = page.locator(".report-history-heading");
    const left = async (element: Locator) => element.evaluate((node) => node.getBoundingClientRect().left);
    expect(await left(headings)).toBeCloseTo(await left(report), 0);
    expect(await left(summary)).toBeCloseTo(await left(report), 0);
    if (process.env.VERIQ_DESKTOP_REVIEW) await page.screenshot({ path: test.info().outputPath("local-history.png") });
    await run.press("Enter");
    await expect.poll(() => page.evaluate(() => window.historyControl.selected)).toBe(id);
    const cancel = page.getByRole("row").filter({ has: run }).getByRole("button", { name: "Cancel run" });
    await cancel.click();
    await button("Confirm cancellation").click();
    const feedback = page.getByRole("dialog");
    await expect(feedback).toHaveAttribute("data-result", "pending");
    await page.evaluate(() => window.rendererControl.fail());
    await expect(feedback).toHaveAttribute("data-result", "failure");
    await page.keyboard.press("Escape");
    await expect(cancel).toBeFocused();
    expect(await page.evaluate(() => window.historyControl.cancelled)).toEqual([id]);
    await button("Cloud reports").click();
    await expect(run).toHaveCount(0);
    await button("Local reports").click();
    await expect(run).toBeVisible();
});

test("a local attempt retries in place and closes request details before the drawer", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools&slots&history-host&uuid");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Desktop tools").click();
    await page.evaluate(() => {
        const local = window.veriq.local;
        const ready = new Promise<void>((resolve) =>
            window.addEventListener("release-selection", () => resolve(), { once: true }),
        );
        const attempt = {
            id: "44444444-4444-4444-8444-444444444444",
            attemptNo: 1,
            outcome: "FAILED",
            facts: { business: "FAILED", cleanup: "NOT_REQUIRED", evidence: "COMPLETE" },
            compensations: [],
        };
        const entry = { id: "33333333-3333-4333-8333-333333333333", outcome: "FAILED", attempts: [attempt] };
        let failed = false;
        window.veriq.local = async (command) => {
            if (command.operation === "reportHeader")
                return {
                    run: { id: command.runId, state: "FINISHED", source: "CONNECTED_LOCAL", outcome: "FAILED" },
                    gateAtExecution: { passed: false },
                    gateNow: { passed: false },
                    statistics: { caseCount: 1, firstPassCount: 0, retryPassCount: 0, infrastructureErrorCount: 0 },
                };
            if (command.operation === "casesPage") {
                if (command.query?.caseExecutionId && !failed) {
                    await ready;
                    failed = true;
                    throw new Error("Read interrupted");
                }
                return { items: [entry], total: 1, page: 1, size: 10, totalPages: 1 };
            }
            if (command.operation === "reportEvents") {
                if (command.afterSequence === 1) return { items: [], nextSequence: 1, hasMore: false };
                const event = {
                    attemptId: attempt.id,
                    schemaVersion: "1.0",
                    type: "OBSERVER_RESULT",
                    sequence: 1,
                    timestamp: "2026-11-24T13:00:00Z",
                    payload: { matchedCount: 1 },
                    valuesAvailable: true,
                };
                return { items: [event], nextSequence: 1, hasMore: false };
            }
            return local(command);
        };
    });
    await button("Reports & history").click();
    await button("Local reports").click();
    await button("279792796c91").click();
    const attempt = button("Attempt 1 Failed");
    await attempt.click();
    const drawer = page.getByRole("dialog", { name: "Case execution evidence" });
    await expect(drawer.getByRole("status")).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("release-selection")));
    await expect(drawer.getByRole("alert")).toContainText("Read interrupted");
    await button("Retry").press("Enter");
    const observer = button("View request correlation");
    await observer.press("Enter");
    const correlation = page.getByRole("dialog", { name: "Request correlation" });
    await expect(correlation).toBeVisible();
    await expect(correlation).toBeFocused();
    const bounds = await correlation.boundingBox();
    if (!bounds) throw new Error("Missing request details");
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth));
    await page.keyboard.down("Escape");
    await expect(correlation).toBeHidden();
    await expect(observer).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveText("View request correlation");
    // Holding the same key must not dismiss another layer after focus returns to the observer.
    await page.keyboard.down("Escape");
    await page.keyboard.up("Escape");
    await expect(page.getByRole("tooltip")).toHaveText("View request correlation");
    await expect(drawer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect(drawer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(attempt).toBeFocused();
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
    const search = page.getByRole("searchbox", { name: /Option value column/ });
    await search.fill("city");
    await nav.getByRole("button", { name: "Next" }).click();
    await page.getByRole("button", { name: "Option value column · Retry", exact: true }).click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("city");
    await page.getByTestId("recording-bind-column").selectOption("city-2");
    await expect(nav.getByRole("button", { name: "2" })).toHaveAttribute("aria-current", "page");
});

test("diagnostics clears previous output before another check and after failed recovery", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    await page.getByRole("button", { name: "Desktop settings", exact: true }).click();
    await page.getByRole("button", { name: "Diagnostics", exact: true }).click();
    const result = page.locator('[role="dialog"][data-result]');
    const output = page.getByTestId("diagnostics");
    const check = page.getByRole("button", { name: "Run diagnostics", exact: true });
    await check.press("Enter");
    await expect(result).toHaveAttribute("data-result", "pending");
    await page.evaluate(() => window.rendererControl.finish());
    await expect(result).toHaveAttribute("data-result", "success");
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(output).toBeVisible();
    await expect(check).toBeFocused();
    const recover = page.getByRole("button", { name: "Recover interrupted run" });
    await page.keyboard.press("Tab");
    await expect(recover).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(result).toHaveAttribute("data-result", "pending");
    await expect(output).toHaveCount(0);
    await page.evaluate(() => window.rendererControl.fail());
    await expect(result).toHaveAttribute("data-result", "failure");
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(output).toHaveCount(0);
    await expect(recover).toBeFocused();
    expect(await page.evaluate(() => window.rendererControl.calls)).toBe(2);
});

test("desktop authorization cancellation, timeout and busy states offer specific recovery", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    const login = page.getByRole("button", { name: "Sign in with browser" });
    await expect(login).toBeEnabled();
    await page.evaluate(() => {
        const wait = Promise.withResolvers<never>();
        const outcomes = [wait.promise, "LOGIN_TIMEOUT", "LOGIN_BUSY"];
        Object.assign(window.veriq, {
            login: async () => {
                const outcome = outcomes.shift();
                if (typeof outcome === "string") throw new Error(outcome);
                return outcome;
            },
            loginCancel: async () => wait.reject(new Error("LOGIN_CANCELLED")),
        });
    });
    await login.press("Enter");
    const feedback = page.locator('[role="dialog"][data-result]');
    await expect(feedback).toHaveAttribute("data-result", "pending");
    await page.keyboard.press("Escape");
    await expect(feedback).toHaveCount(0);
    const alert = page.locator(".desktop-login").getByRole("alert");
    await expect(alert).toHaveText("Browser sign-in was cancelled. (LOGIN_CANCELLED)");
    await expect(login).toBeFocused();
    for (const message of [/expired.*LOGIN_TIMEOUT/, /already in progress.*LOGIN_BUSY/]) {
        await login.press("Enter");
        await expect(feedback).toHaveAttribute("data-result", "failure");
        await feedback.getByRole("button", { name: "OK", exact: true }).click();
        await expect(alert).toHaveText(message);
        await expect(login).toBeFocused();
    }
});

test("desktop sign-in and tools share Web language controls and sidebar styling", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    const language = page.locator(".vq-auth-tools .vq-language-toggle");
    await expect(language).toHaveCSS("width", "56px");
    await expect(language).toHaveCSS("height", "56px");
    await expect(language.locator("svg")).toBeVisible();
    const help = page.locator(".vq-auth-tools .vq-page-guide-trigger");
    await expect(help).toHaveCSS("width", "56px");
    await help.press("Enter");
    const drawer = page.getByRole("dialog");
    const frame = drawer.locator("iframe");
    await expect(frame).toHaveAttribute(
        "src",
        /^veriq:\/\/guide\/desktop\/overview\.html\?lang=en&theme=(dark|light)$/,
    );
    const index = drawer.getByText("View all guides", { exact: true });
    await index.press("Enter");
    await expect(frame).toHaveAttribute("src", /^veriq:\/\/guide\/desktop\/index\.html\?page=overview&lang=en&theme=/);
    const article = drawer.getByRole("button", { name: "Overview", exact: true });
    await expect(article).toBeFocused();
    await article.press("Enter");
    await expect(index).toBeFocused();
    await expect(frame).toHaveAttribute("title", "Overview");
    await page.keyboard.press("Escape");
    await expect(help).toBeFocused();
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

test("desktop workspace binding explains a host rejection and retries the selected workspace", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools&conversation&bind-retry");
    await page.getByRole("button", { name: "Library", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Unable to load Workspace data" })).toBeVisible();
    const retry = page.getByRole("button", { name: "Retry Workspaces" });
    await expect(retry).toBeFocused();
    await retry.press("Enter");
    await expect(page.getByRole("button", { name: "Library", exact: true })).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByRole("region", { name: "Agent", exact: true })).toContainText("Library");
});

test("the desktop brand link returns to the account from execution and design pages", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools");
    const brand = page.getByRole("link", { name: "VeriQ", exact: true });
    const profile = page.getByRole("heading", { name: "Profile", level: 1 });
    await expect(profile).toBeVisible();
    await page.getByRole("link", { name: "Runtimes", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Runtimes", level: 1 })).toBeVisible();
    await brand.press("Enter");
    await expect(profile).toBeVisible();
    await page.getByRole("link", { name: "Datasets", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Dataset", level: 1 })).toBeVisible();
    await brand.click();
    await expect(profile).toBeVisible();
    await expect(page.getByRole("heading", { name: "Active sessions" })).toBeVisible();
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
    for (const state of ["available", "missing"]) {
        test(`recording pickers expose full IDs for keyboard selection and ${state} saved rows · ${lang}`, async ({
            page,
        }) => {
            const id = "11111111-1111-4111-8111-111111111111";
            const runtimeId = "33333333-3333-4333-8333-333333333333";
            await page.goto(`/tests/renderer-feedback.html?recording&resume&versions&saved-ids=${state}&lang=${lang}`);
            const drafts = page.getByTestId("recording-draft-select").getByRole("combobox");
            const tooltip = page.getByRole("tooltip");
            await drafts.fill("Checkout");
            const candidate = page.getByRole("option", { name: /Checkout/ });
            await expect(candidate.locator("[data-vq-identifier]")).toHaveText(id.slice(-12));
            await expect(candidate.locator("[data-vq-identifier]")).toHaveCSS("font-family", /monospace/);
            await expect(candidate).not.toContainText(id);
            await drafts.press("ArrowDown");
            await expect(tooltip).toHaveText(id + " · Checkout");
            await drafts.press("Enter");
            const title = page.getByTestId("recording-title");
            await expect(title).toHaveValue("Checkout");
            await title.focus();
            await checkBothThemes(drafts, page.getByTestId("recording-draft-select"), "saved-draft");
            await drafts.focus();
            await expect(tooltip).toHaveText(id + " · Checkout");
            await title.focus();
            await drafts.hover();
            await expect(tooltip).toHaveText(id + " · Checkout");
            await page.mouse.move(0, 0);
            const fixture = page.getByRole("combobox", { name: zh ? "夹具版本" : "Fixture version", exact: true });
            await expect(fixture).toHaveValue(state === "missing" ? id.slice(-12) : /Demo final/);
            if (state === "missing") await expect(fixture).toHaveCSS("font-family", /monospace/);
            await fixture.focus();
            await expect(tooltip).toContainText(id);
            if (state === "available") {
                await fixture.click();
                await fixture.fill("Demo");
                await expect(page.getByRole("option", { name: /^Demo 1 ·/ })).toBeVisible();
                await fixture.press("ArrowDown");
                await expect(tooltip).toContainText("22222222-2222-4222-8222-000000000001");
                await fixture.press("Escape");
            }
            await page.getByTestId("recording-tab-run").click();
            const runtime = page.getByTestId("recording-runtime").getByRole("combobox");
            await expect(runtime).toHaveValue(state === "missing" ? runtimeId.slice(-12) : /Test runtime/);
            if (state === "missing") await expect(runtime).toHaveCSS("font-family", /monospace/);
            await runtime.focus();
            await expect(tooltip).toContainText(runtimeId);
            if (state === "available") {
                await runtime.click();
                await expect(page.getByRole("option", { name: /Test runtime/ })).toBeVisible();
                await runtime.press("ArrowUp");
                await expect(tooltip).toHaveText(runtimeId + " · Test runtime");
                await runtime.press("Enter");
                await expect(runtime).toHaveValue(/Test runtime/);
            }
        });
    }

    test(`recording checkpoints keep the selected localized action across case kinds · ${lang}`, async ({ page }) => {
        await page.goto("/tests/renderer-feedback.html?recording&resume&lang=" + lang);
        const drafts = page.getByTestId("recording-draft-select").getByRole("combobox");
        await drafts.click();
        await drafts.fill("Checkout");
        await page.getByRole("option", { name: /Checkout/ }).click();
        await expect(page.getByTestId("recording-title")).toHaveValue("Checkout");
        const role = page.getByTestId("recording-role");
        await expect(role).toHaveAccessibleName(zh ? "业务角色" : "Business role");
        await expect(role).toHaveAccessibleDescription(
            zh ? "试跑使用该角色已配置的凭据引用。" : "Trials use the credential reference configured for this role.",
        );
        const kind = page.locator("select").filter({ has: page.locator('option[value="WRITE"]') });
        await kind.selectOption("WRITE");
        const checkpoint = page.getByRole("combobox", { name: zh ? /持久化检查点/ : /Persistence checkpoint/ });
        await checkpoint.press("Enter");
        const fill = zh ? "1 · 填写" : "1 · Fill";
        const value = page.getByRole("option", { name: fill, exact: true });
        await expect(value).toBeEnabled();
        await value.press("Enter");
        await expect(checkpoint).toContainText(fill);
        await checkBothThemes(checkpoint, page.locator(".recording-tool-content:visible"), "checkpoint");
        await expect(checkpoint).toBeFocused();
        await kind.selectOption("READ");
        await expect(checkpoint).toHaveCount(0);
        await kind.selectOption("WRITE");
        await expect(checkpoint).toContainText(fill);
    });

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
    await expect(picker).toHaveCSS("padding-inline-start", "0px");
    await expect(picker).toHaveCSS("padding-inline-end", "0px");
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
test.describe("cloud resources", () => {
    test.beforeEach(async ({ page }) => {
        await page.goto("/tests/renderer-feedback.html?tools&resources");
        await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
        await page.locator(".desktop-sidebar").getByRole("button", { name: "Cloud resources" }).click();
    });
    test("resource names use the same Unicode limit on create, rename and copy", async ({ page }) => {
        const limit = "🌱".repeat(200);
        const form = page.locator(".vq-resources form");
        await form.getByRole("combobox", { name: "Kind" }).click();
        await page.getByRole("option", { name: "Environment" }).click();
        await form.getByRole("textbox", { name: "Key" }).fill("test.env");
        const name = form.getByRole("textbox", { name: "Name" });
        const create = form.getByRole("button", { name: "Create resource" });
        await name.fill(limit + "x");
        await create.click();
        await expect(name).toHaveAttribute("aria-invalid", "true");
        expect(await page.evaluate(() => window.resourceWrites)).toHaveLength(0);
        await name.fill(limit);
        await create.click();
        await expect(page.locator('[data-result="success"]')).toBeVisible();
        expect(await page.evaluate(() => window.resourceWrites)).toMatchObject([{ name: limit }]);
        await page.keyboard.press("Escape");
        const draft = page.getByRole("dialog", { name: limit });
        const rename = draft.getByRole("textbox", { name: "Name", exact: true });
        await expect(rename).toHaveValue(limit);
        await expect(draft.locator(".vq-sheet-body")).toBeVisible();
        const overflow = await draft.locator(".vq-sheet-body").evaluate((node) => node.scrollWidth - node.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);
        await rename.fill("a".repeat(201));
        await draft.getByRole("button", { name: "Rename" }).click();
        await expect(rename).toHaveAttribute("aria-invalid", "true");
        await rename.fill("a".repeat(200));
        expect(await rename.evaluate((input: HTMLInputElement) => input.validity.valid)).toBe(true);
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Copy dataset" }).click();
        const copy = page.getByRole("dialog").getByRole("textbox", { name: "Name" });
        await copy.fill(limit + "x");
        await expect(copy).toHaveValue(limit + "x");
        expect(await copy.evaluate((input: HTMLInputElement) => input.validity.valid)).toBe(false);
        await copy.fill(limit);
        await expect(copy).toHaveValue(limit);
        expect(await copy.evaluate((input: HTMLInputElement) => input.validity.valid)).toBe(true);
    });
    test("resource creation submits its own kind and retains the form after failure", async ({ page }) => {
        test.setTimeout(90000);
        const form = page.locator(".vq-resources form");
        const kind = form.getByRole("combobox", { name: "Kind", exact: true });
        const format = form.getByRole("combobox", { name: "Dataset format" });
        await expect(kind).toContainText("Case");
        await page.getByRole("button", { name: "Filter", exact: true }).click();
        await page.getByRole("menuitem", { name: "Kind" }).hover();
        await page.getByRole("menuitemradio", { name: "Fixture", exact: true }).click();
        await expect(kind).toContainText("Case");
        for (const label of ["Element catalog", "Assertion", "Flow", "Fixture", "Suite", "Environment", "Dataset"]) {
            await kind.click();
            await page.getByRole("option", { name: label, exact: true }).click();
            await expect(kind).toContainText(label);
            await expect(format).toHaveCount(label === "Dataset" ? 1 : 0);
        }
        for (const label of ["HTTP table", "Static table", "HTTP tree", "Static tree"]) {
            await format.click();
            await page.getByRole("option", { name: label, exact: true }).click();
            await expect(format).toContainText(label);
        }
        const fields = form.locator(".vq-field");
        const tops = await fields.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top));
        expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
        const key = form.getByRole("textbox", { name: "Key" });
        const name = form.getByRole("textbox", { name: "Name" });
        await key.fill("cities");
        await name.fill("Cities");
        const create = form.getByRole("button", { name: "Create resource" });
        await create.click();
        const feedback = page.getByRole("dialog");
        await expect(feedback).toHaveAttribute("data-result", "pending");
        expect(await page.evaluate(() => window.resourceWrites)).toMatchObject([
            {
                key: "CITIES",
                name: "Cities",
                kind: "DATASET",
                content: { kind: "DATASET", document: { shape: "TREE" } },
            },
        ]);
        await page.evaluate(() => window.rendererControl.fail());
        await expect(feedback).toHaveAttribute("data-result", "failure");
        await page.keyboard.press("Escape");
        await expect(create).toBeFocused();
        await expect(key).toHaveValue("CITIES");
        await expect(name).toHaveValue("Cities");
        await expect(format).toContainText("Static tree");
        await kind.click();
        await page.getByRole("option", { name: "Case", exact: true }).click();
        await expect(format).toHaveCount(0);
        await page.getByRole("button", { name: "All", exact: true }).click();
        await kind.click();
        await page.getByRole("option", { name: "Environment", exact: true }).click();
        await key.fill(".local");
        await name.fill("Local environment");
        await create.click();
        await expect(key).toHaveAttribute("aria-invalid", "true");
        expect(await page.evaluate(() => window.resourceWrites)).toHaveLength(1);
        await key.fill("local.env");
        await create.click();
        await expect(feedback).toHaveAttribute("data-result", "success");
        await page.keyboard.press("Escape");
        const draft = page.getByRole("dialog", { name: "Local environment" });
        await expect(draft.getByRole("textbox", { name: "Frontend URL" })).toHaveValue("http://localhost:3000");
        await page.keyboard.press("Escape");
        await expect(create).toBeFocused();
        await expect(key).toHaveValue("");
        const row = page.getByRole("row", { name: /LOCAL\.ENV/ });
        await expect(row.getByRole("cell", { name: "Environment", exact: true })).toBeVisible();
        await expect(row.getByRole("cell", { name: "Draft", exact: true })).toBeVisible();
        const entry = row.getByRole("button", { name: "LOCAL.ENV" });
        await entry.press("Enter");
        await expect(draft.getByRole("textbox", { name: "Timezone" })).toHaveValue("Asia/Shanghai");
        const save = draft.getByRole("button", { name: "Save draft" });
        await expect(save).toBeEnabled();
        await page.evaluate(() => {
            const state = window.veriq.state;
            window.veriq.state = async () => {
                const current = await state();
                if (!current.workspace) return current;
                return { ...current, workspace: { ...current.workspace, permissions: ["view"] } };
            };
        });
        await expect(save).toBeDisabled();
        await page.keyboard.press("Escape");
        await expect(entry).toBeFocused();
        await expect(create).toBeDisabled();
    });
    test("a stale compilation preview brings the draft conflict into the drawer viewport", async ({ page }) => {
        const form = page.locator(".vq-resources form");
        await form.getByRole("combobox", { name: "Kind" }).click();
        await page.getByRole("option", { name: "Environment" }).click();
        await form.getByRole("textbox", { name: "Key" }).fill("conflict.env");
        await form.getByRole("textbox", { name: "Name" }).fill("Conflict environment");
        await form.getByRole("button", { name: "Create resource" }).click();
        await expect(page.locator('[data-result="success"]')).toBeVisible();
        await page.keyboard.press("Escape");
        const draft = page.getByRole("dialog", { name: "Conflict environment" });
        await draft.getByRole("button", { name: "Compile and validate" }).click();
        const failure = page.getByRole("dialog", { name: "Operation failed" });
        await expect(failure).toContainText("Reload the latest revision");
        await failure.getByRole("button", { name: "OK" }).click();
        const reload = draft.getByRole("button", { name: "Reload remote draft" });
        await expect(reload).toBeFocused();
        await expect(reload).toBeInViewport({ ratio: 1 });
        await page.keyboard.press("Enter");
        await expect(page.getByRole("dialog", { name: "Reload remote draft" })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(reload).toBeFocused();
        await draft.getByRole("button", { name: "Keep local content with remote revision" }).click();
        await expect(draft).toContainText("Draft revision 2");
        await expect(draft.getByRole("button", { name: "Save draft" })).toBeFocused();
    });
    test("dataset copy stacks all fields in the drawer and restores focus through nested choices", async ({ page }) => {
        const open = page.getByRole("button", { name: "Copy dataset" });
        await open.click();
        const drawer = page.getByRole("dialog", { name: "Copy dataset" });
        const fields = drawer.locator("form > .vq-field");
        await expect(fields).toHaveCount(4);
        const bounds = await fields.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().toJSON()));
        for (const [index, field] of bounds.entries()) {
            expect(field.width).toBeGreaterThan(320);
            if (index) expect(field.top).toBeGreaterThan(bounds[index - 1].bottom);
        }
        const workspace = drawer.getByRole("combobox", { name: "Source workspace" });
        const version = drawer.getByRole("combobox", { name: "Published version" });
        await expect(version).toBeDisabled();
        await workspace.click();
        await page.getByRole("option", { name: "Library" }).click();
        await version.click();
        await expect(page.getByRole("option", { name: /Cities/ })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(version).toBeFocused();
        await version.click();
        await page.getByRole("option", { name: /Cities/ }).click();
        await drawer.getByRole("textbox", { name: "Key" }).fill("city_copy");
        const name = drawer.getByRole("textbox", { name: "Name" });
        const submit = drawer.getByRole("button", { name: "Create draft" });
        await name.fill("   ");
        await submit.click();
        await expect(name).toHaveAttribute("aria-invalid", "true");
        expect(await page.evaluate(() => window.resourceWrites)).toHaveLength(0);
        await name.fill("Local cities");
        await submit.click();
        await expect(page.locator('[data-result="pending"]')).toBeVisible();
        expect(await page.evaluate(() => window.resourceWrites)).toEqual([
            {
                key: "CITY_COPY",
                name: "Local cities",
                sourceWorkspaceId: "77777777-7777-4777-8777-777777777777",
                sourceDatasetVersionId: "11111111-1111-4111-8111-111111111111",
            },
        ]);
        await page.evaluate(() => window.rendererControl.fail());
        await expect(page.locator('[data-result="failure"]')).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(submit).toBeFocused();
        await expect(name).toHaveValue("Local cities");
        await page.keyboard.press("Escape");
        await expect(open).toBeFocused();
    });
});
const requestUuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
for (const grant of ["view", "edit", "export"]) {
    test(`desktop identity lists honor independent export access (${grant})`, async ({ page }) => {
        const query = "tools&design-editor&identity-access&identity-" + grant;
        const downloads: string[] = [];
        page.on("download", (file) => downloads.push(file.suggestedFilename()));
        await page.goto(`/tests/renderer-feedback.html?${query}`);
        await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
        await page.locator(".desktop-sidebar").getByRole("button", { name: "Browser test design" }).click();
        if (grant === "view") {
            await expect(page.getByText("You have view access only. Local drafts are read-only")).toBeVisible();
            await expect(page.getByTestId("recording-tab-resources")).toHaveCount(0);
            return;
        }
        await page.getByTestId("recording-tab-resources").click();
        await page.getByTestId("recording-resource-kind").selectOption("IDENTITY");
        const panel = page.getByTestId("recording-resources-panel");
        for (const name of ["Authentication adapters", "Credential versions"]) {
            await panel.getByRole("tab", { name, exact: true }).click();
            const list = panel.getByRole("tabpanel", { name, exact: true });
            await expect(list.getByRole("table")).toContainText("Active");
            await expect(list.getByRole("button", { name: /Revoke/ })).toHaveCount(10);
            await expect(list.getByRole("button", { name: /Create adapter|Save credential/ })).toBeVisible();
            const download = list.getByRole("button", { name: "Download", exact: true });
            await expect(download).toBeEnabled({ enabled: grant === "export" });
            if (grant === "export") {
                const table = name === "Authentication adapters" ? "adapters" : "credentials";
                const count = table === "adapters" ? 1 : 2;
                await download.press("Enter");
                await expect.poll(() => page.evaluate(() => window.identityWorkbook.calls.length)).toBe(count);
                await expect(download).toBeEnabled();
                const state = await page.evaluate(() => window.identityWorkbook);
                const versions = Array.from({ length: 101 }, (_, i) => [
                    "44444444-4444-4444-8444-" + String(i).padStart(12, "0"),
                    i === 100,
                ]);
                const pages = [versions.slice(0, 100), versions.slice(100)].map((batch) =>
                    createHash("sha256").update(JSON.stringify(batch)).digest("hex"),
                );
                expect(state.reads).toEqual(Array(count).fill([1, 2, 2, 1]).flat());
                expect(state.calls.at(-1)).toEqual({
                    name: "save_identity_workbook",
                    args: {
                        input: {
                            requestId: expect.stringMatching(requestUuid),
                            workspaceId: "11111111-1111-4111-8111-111111111111",
                            table,
                            language: "en",
                            q: "",
                            sort: "",
                            total: 101,
                            pages,
                        },
                    },
                });
                await expect(list.getByRole("alert")).toHaveCount(0);
            }
        }
        expect(downloads).toEqual([]);
        if (grant === "edit") expect(await page.evaluate(() => window.identityWorkbook.calls)).toEqual([]);
    });
}

test("desktop identity export retries a failed save and cancels the active query only", async ({ page }) => {
    const downloads: string[] = [];
    page.on("download", (file) => downloads.push(file.suggestedFilename()));
    await page.goto("/tests/renderer-feedback.html?tools&design-editor&identity-access&identity-export");
    await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
    await page.locator(".desktop-sidebar").getByRole("button", { name: "Browser test design" }).click();
    await page.getByTestId("recording-tab-resources").click();
    await page.getByTestId("recording-resource-kind").selectOption("IDENTITY");
    const list = page.getByRole("tabpanel", { name: "Credential versions", exact: true });
    await page.getByRole("tab", { name: "Credential versions", exact: true }).click();
    const search = list.getByLabel("Search credential versions");
    await search.fill("  demo  ");
    await list.getByRole("button", { name: "Sort", exact: true }).click();
    await page.getByRole("menuitem", { name: "Status", exact: true }).hover();
    await page.getByRole("menuitemradio", { name: "Ascending", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    const save = list.getByRole("button", { name: "Download", exact: true });
    await page.evaluate(() => {
        window.identityWorkbook.reject = true;
    });
    await save.click();
    await expect(list.getByRole("alert")).toContainText("Could not export all rows");
    await page.evaluate(() => {
        window.identityWorkbook.reject = false;
        window.identityWorkbook.hold = true;
    });
    await save.click();
    const calls = () => page.evaluate(() => window.identityWorkbook.calls);
    await expect.poll(calls).toHaveLength(2);
    await expect(save).toBeDisabled();
    await expect(list.getByRole("alert")).toHaveCount(0);
    await search.fill("changed");
    await expect.poll(calls).toHaveLength(3);
    const [failed, active, cancelled] = await calls();
    for (const request of [failed, active]) {
        expect(request).toMatchObject({
            name: "save_identity_workbook",
            args: { input: { table: "credentials", q: "demo", sort: "revoked:asc" } },
        });
    }
    if (!failed?.args.input || !active?.args.input) throw new Error("Missing workbook request");
    expect(active.args.input.requestId).not.toBe(failed.args.input.requestId);
    expect(cancelled).toEqual({ name: "cancel_identity_workbook", args: { requestId: active.args.input.requestId } });
    await expect(save).toBeEnabled();
    await expect(list.getByRole("alert")).toHaveCount(0);
    expect(downloads).toEqual([]);
});

test("desktop tools keep the recording draft while opening resource editors and local panels", async ({ page }) => {
    test.setTimeout(90000);
    await page.goto("/tests/renderer-feedback.html?tools&design-editor");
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
        const editor = panel.locator(":scope > :not(label):visible").first();
        await expect(editor).toBeVisible();
        const pick = await selector.boundingBox();
        const body = await editor.boundingBox();
        if (!pick || !body) throw new Error("Missing recording selector or resource editor");
        expect.soft(body.y - pick.y - pick.height, value).toBeGreaterThanOrEqual(12);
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
            await expect(page.getByRole("heading", { name: "Local runs and uploads" })).toBeVisible();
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
            const cleanup = modal.locator(".desktop-retention");
            await expect(cleanup).toHaveCSS("padding-inline-start", "0px");
            await expect(cleanup).toHaveCSS("border-inline-start-width", "0px");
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
        if (name === "Workspace") {
            const evidence = modal.locator(".desktop-task-panel").first();
            await expect(evidence).toHaveCSS("padding-inline-start", "0px");
            await expect(evidence).toHaveCSS("border-inline-start-width", "0px");
        }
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
    await expect(limit).toHaveAccessibleName("Local limit");
    await expect(limit).toHaveAccessibleDescription(/1 to 8/);
    const fields = modal.getByRole("spinbutton");
    await expect(fields).toHaveCount(4);
    for (const field of await fields.all()) {
        const hint = await field.evaluate((input) => {
            const note = document.getElementById(input.getAttribute("aria-describedby") ?? "");
            if (!note) throw new Error("Missing resource limit hint");
            const frame = input.getBoundingClientRect();
            const text = note.getBoundingClientRect();
            return {
                gap: text.top - frame.bottom,
                indent: text.left - frame.left,
                weight: getComputedStyle(note).fontWeight,
            };
        });
        expect(Math.abs(hint.gap - 4)).toBeLessThanOrEqual(1);
        expect(Math.abs(hint.indent)).toBeLessThanOrEqual(1);
        expect(hint.weight).toBe("400");
    }
    await expect(modal.locator(".agent-options")).toHaveCSS("border-inline-start-width", "0px");
    await limit.fill("3");
    await modal.getByRole("checkbox", { name: "Dynamic concurrency" }).check();
    if (process.env.VERIQ_DESKTOP_REVIEW) await page.screenshot({ path: test.info().outputPath("limits.png") });
    await modal.getByRole("button", { name: "Save", exact: true }).click();
    await expect(modal.getByText("Saved", { exact: true })).toBeVisible();
    await modal.getByRole("button", { name: "Back to slots" }).click();
    await expect(slot).toBeVisible();
});

test("reloading changed concurrency settings returns focus to the local limit", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools&slots");
    await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
    await page.getByRole("button", { name: "Concurrency", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "Concurrency", exact: true });
    await modal.getByRole("button", { name: "Concurrency & resources" }).click();
    const limit = modal.getByRole("spinbutton", { name: "Local limit" });
    await limit.fill("3");
    await page.evaluate(() => {
        const read = window.veriq.concurrency;
        if (!read) throw new Error("Missing concurrency host");
        window.veriq.concurrency = async (...args) => {
            const snapshot = await read(...args);
            return { ...snapshot, settings: { ...snapshot.settings, revision: 2, limit: 1 } };
        };
    });
    const reload = modal.getByRole("button", { name: "Reload", exact: true });
    await expect(reload).toBeVisible();
    await expect(modal.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await reload.press("Enter");
    await expect(limit).toHaveValue("1");
    await expect(limit).toBeFocused();
});

test("a rejected cancellation stays visible in the active dialog and clears on dismissal", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools&slots");
    await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
    await page.getByRole("button", { name: "Concurrency", exact: true }).click();
    const trigger = page.getByRole("button", { name: "Cancel task" });
    await trigger.click();
    const confirm = page.getByRole("dialog", { name: "Confirm task cancellation" });
    const submit = confirm.getByRole("button", { name: "Confirm cancellation" });
    await submit.press("Enter");
    await expect(confirm.getByRole("alert")).toContainText("Request failed");
    await expect(submit).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await trigger.press("Enter");
    await expect(confirm).toBeVisible();
    await expect(confirm.getByRole("alert")).toHaveCount(0);
});

test("recording keyboard edits preserve focus across all phases and reordered steps", async ({ page }) => {
    test.slow();
    await page.goto("/tests/renderer-feedback.html?recording&resume");
    await page.getByTestId("recording-tab-steps").click();
    const phases = page.locator(".recording-phase");
    await expect(phases).toHaveCount(5);
    for (const phase of await phases.all()) {
        const add = phase.getByRole("button", { name: "Add step", exact: true });
        await add.press("Enter");
        const steps = phase.locator(".recording-step");
        const step = steps.first();
        const summary = step.locator("summary");
        await expect(summary).toBeFocused();
        await expect(step.locator(".recording-step-fields")).toBeVisible();
        const note = step.getByRole("textbox", { name: "Note", exact: true });
        await note.fill("First");
        const enabled = step.getByRole("checkbox", { name: "Enabled", exact: true });
        await enabled.press("Space");
        await expect(summary).toContainText("disabled · First");
        await summary.press("Enter");
        await expect(step.locator(".recording-step-fields")).toHaveCount(0);
        await summary.press("Space");
        await expect(note).toHaveValue("First");
        await expect(enabled).not.toBeChecked();
        await add.press("Enter");
        await expect(steps).toHaveCount(2);
        const second = steps.last();
        await expect(second.locator("summary")).toBeFocused();
        const actions = (row: Locator) => row.locator(":scope > .header-actions");
        await actions(second).getByRole("button", { name: "Move up" }).press("Enter");
        await expect(second.locator("summary")).toContainText("2. Navigate · disabled · First");
        await expect(summary).toBeFocused();
        await expect(actions(step).getByRole("button", { name: "Move up" })).toBeDisabled();
        await actions(step).getByRole("button", { name: "Move down" }).press("Enter");
        await expect(summary).toContainText("1. Navigate · disabled · First");
        await expect(second.locator("summary")).toBeFocused();
        await actions(second).getByRole("button", { name: "Remove" }).press("Enter");
        await expect(steps).toHaveCount(1);
        await expect(summary).toBeFocused();
        await actions(step).getByRole("button", { name: "Remove" }).press("Enter");
        await expect(steps).toHaveCount(0);
        await expect(add).toBeFocused();
    }
});

for (const lang of ["zh", "en"] as const) {
    test(`recording action variants keep their localized summary and relevant fields · ${lang}`, async ({ page }) => {
        test.slow();
        const zh = lang === "zh";
        await page.goto(`/tests/renderer-feedback.html?recording&resume&lang=${lang}`);
        await page.locator("html").evaluate((el, dark) => {
            el.dataset.theme = dark ? "dark" : "light";
        }, zh);
        await page.getByTestId("recording-tab-steps").click();
        await page
            .locator(".recording-phase")
            .nth(1)
            .getByRole("button", { name: zh ? "添加步骤" : "Add step" })
            .click();
        const step = page.locator(".recording-step");
        const action = step.getByRole("combobox", { name: zh ? "动作" : "Action", exact: true });
        const target = step.getByRole("combobox", { name: zh ? "确认目录元素" : "Confirm catalog element" });
        const empty = step.getByRole("button", { name: zh ? "将业务值设为空字符串" : "Use empty string" });
        for (const [english, chinese, needsTarget] of [
            ["Click", "点击", true],
            ["Fill", "填写", true],
            ["Check", "勾选", true],
            ["Uncheck", "取消勾选", true],
            ["Press key", "按键", true],
            ["Select option", "选择选项", true],
            ["Upload file", "上传文件", true],
            ["Reload", "重新加载", false],
            ["API request", "发送请求", false],
            ["Call flow", "调用流程", false],
            ["Navigate", "打开页面", false],
        ] as const) {
            const name = zh ? chinese : english;
            await action.click();
            await page.getByRole("option", { name, exact: true }).click();
            await expect(action).toContainText(name);
            await expect(target).toHaveCount(needsTarget ? 1 : 0);
            if (english === "Fill") {
                await expect(step.locator("summary")).toContainText(zh ? "待补业务值" : "Business value required");
                await empty.press("Enter");
                await expect(empty).toHaveCount(0);
                await expect(step.locator("summary")).toBeFocused();
            }
            await expect(step.locator("summary")).toHaveText(`1. ${name}`);
            expect(await step.evaluate((el) => el.scrollWidth - el.clientWidth), name).toBeLessThanOrEqual(1);
            expect(await step.evaluate(inspectFieldFrames), name).toEqual([]);
        }
    });
}

test("recording catalog explains key errors and preserves focus while editing locator variants", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?recording&resume");
    await page.getByTestId("recording-tab-catalog").click();
    const key = page.getByTestId("recording-proposal-key");
    const add = page.getByTestId("recording-proposal-add");
    const save = page.getByTestId("recording-catalog-save");
    await expect(save).toBeDisabled();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(save).toHaveCSS("margin-left", "0px");
    await key.fill("bad key");
    await expect(key).toHaveAttribute("aria-invalid", "true");
    await key.fill("confirm");
    const type = page.getByRole("combobox", { name: "Locator type", exact: true });
    const exact = page.getByRole("checkbox", { name: "Exact match" });
    for (const variant of ["Role", "Text", "Label", "Placeholder", "CSS", "XPath", "VeriQ-ID"]) {
        await type.click();
        await page.getByRole("option", { name: variant, exact: true }).click();
        if (variant === "Role") {
            await expect(exact).toBeDisabled();
            const name = page.getByRole("textbox", { name: "Accessible name" });
            await name.fill("{{bad}}");
            await expect(name).toHaveAttribute("aria-invalid", "true");
            await expect(name).toHaveAccessibleDescription(/accessible name/i);
            await expect(add).toBeDisabled();
            await name.fill("Confirm");
            await expect(name).not.toHaveAttribute("aria-invalid", "true");
        } else {
            const value = page.getByRole("textbox", { name: `${variant} · Value`, exact: true });
            await expect(value).toHaveValue("");
            await expect(add).toBeDisabled();
            if (variant === "CSS" || variant === "XPath") {
                await value.fill("input >> button");
                await expect(value).toHaveAttribute("aria-invalid", "true");
                await expect(value).toHaveAccessibleDescription(/static selector/i);
                await expect(add).toBeDisabled();
            }
            await value.fill(variant === "XPath" ? "//button" : "confirm");
        }
        if (["Role", "Text", "Label", "Placeholder"].includes(variant)) {
            await expect(exact).toBeChecked();
            await exact.press("Space");
            await expect(exact).not.toBeChecked();
            await expect(exact.locator("..")).toHaveCSS("display", "flex");
        } else await expect(exact).toHaveCount(0);
        await expect(add).toBeEnabled();
    }
    await add.press("Enter");
    await expect(save).toBeEnabled();
    await expect(key).toBeFocused();
    await key.fill("confirm");
    await expect(key).toHaveAccessibleDescription(/already/i);
    await page.getByRole("button", { name: "Remove", exact: true }).press("Enter");
    await expect(save).toBeDisabled();
    await expect(key).toBeFocused();
});

test("recording data shows the saved version and explains unavailable dataset aliases", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?recording&resume");
    const picker = page.getByRole("combobox", { name: "Local draft", exact: true });
    await picker.waitFor();
    const version = "11111111-1111-4111-8111-424242424242";
    await page.evaluate((id) => {
        const host = (window as unknown as { veriq: { recordingDraft(request: { action: string }): Promise<object> } })
            .veriq;
        const read = host.recordingDraft;
        host.recordingDraft = async (request) => {
            const response = await read(request);
            return request.action === "get" ? { ...response, datasetBindings: { cities: id } } : response;
        };
    }, version);
    await picker.click();
    await picker.fill("Checkout");
    await page.getByRole("option", { name: /Checkout/ }).click();
    await expect(page.getByTestId("recording-title")).toHaveValue("Checkout");
    await page.getByTestId("recording-tab-data").click();
    const alias = page.getByRole("textbox", { name: "Dataset alias", exact: true });
    await alias.fill("1bad");
    await expect(alias).toHaveAttribute("aria-invalid", "true");
    await alias.fill("cities");
    await expect(alias).toHaveAccessibleDescription(/already/i);
    const row = page.locator(".recording-tool-content:visible p").filter({ hasText: "cities" });
    await expect(row).toContainText(version.slice(-12));
    await expect(row).not.toContainText(version);
    await row.locator("[data-vq-identifier]").focus();
    await expect(page.getByRole("tooltip")).toHaveText(version);
    await row.getByRole("button", { name: "Remove" }).press("Enter");
    await expect(alias).toBeFocused();
    await expect(alias).not.toHaveAttribute("aria-invalid", "true");
    await expect(row).toHaveCount(0);
});

test("recording sources verify off-page IDs against the renewed reader", async ({ page }) => {
    let resumeLookup!: () => void;
    const held = new Promise<void>((resolve) => (resumeLookup = resolve));
    await page.exposeFunction("waitForLookup", () => held);
    await page.goto("/tests/renderer-feedback.html?recording&resume");
    const draft = page.getByRole("combobox", { name: "Local draft", exact: true });
    await draft.waitFor();
    await page.evaluate(() => {
        type Command = {
            action: string;
            selector?: { field: string };
            query?: { exactChoice?: string; page: number; size: number };
        };
        type Read = (request: Command) => Promise<object>;
        const host = (window as unknown as { veriq: { recordingDraft: Read; localTable: Read } }).veriq;
        const read = host.recordingDraft;
        const table = host.localTable;
        host.recordingDraft = async (request) => {
            const original = await read(request);
            if (request.action !== "get") return original;
            const step = {
                id: "city",
                action: "goto",
                path: "/",
                observers: Array.from({ length: 11 }, (_, i) => ({ id: "obs" + (i + 1), method: "GET", path: "/" })),
                extract: [
                    { source: "response:obs1", pointer: "/ok", to: "ok", valueType: "string", required: true },
                    { source: "response:removed", pointer: "/id", to: "id", valueType: "string", required: true },
                ],
            };
            return { ...original, steps: [{ step }] };
        };
        let expired = true;
        host.localTable = async (request) => {
            if (request.action !== "choices" || request.selector?.field !== "sources") return table(request);
            const item = (id: string) => ({ id, label: id });
            const query = request.query;
            if (query?.exactChoice && query.page === 1 && query.size === 1) {
                if (query.exactChoice === "response:obs11") {
                    if (expired) {
                        expired = false;
                        throw new Error("TABLE_QUERY_EXPIRED");
                    }
                    await (window as unknown as { waitForLookup: () => Promise<void> }).waitForLookup();
                }
                const match = query.exactChoice === "response:removed" ? "response:removedOther" : query.exactChoice;
                return { page: 1, size: 1, totalPages: 1, total: 1, items: [item(match)] };
            }
            const items =
                query?.page === 2
                    ? [item("response:obs11")]
                    : Array.from({ length: 10 }, (_, i) => item("response:obs" + (i + 1)));
            return { page: query?.page, size: 10, totalPages: 2, total: 11, items };
        };
    });
    await draft.click();
    await draft.fill("Checkout");
    await page.getByRole("option", { name: /Checkout/ }).click();
    await expect(page.getByTestId("recording-title")).toHaveValue("Checkout");
    await page.getByTestId("recording-tab-steps").click();
    await page.getByTestId("recording-step-city").locator("summary").click();
    const pager = page.getByRole("navigation", { name: "Network sources" });
    await pager.getByRole("button", { name: "Next" }).click();
    const sources = page.getByRole("combobox", { name: "Network source", exact: true });
    await sources.first().click();
    await page.getByRole("option", { name: "response:obs11", exact: true }).click();
    await expect(pager.getByRole("button", { name: "Previous" })).toBeDisabled();
    await expect(sources.first()).toHaveAccessibleName("Network source");
    await expect(sources.first()).toContainText("Could not verify selection");
    await page.getByRole("button", { name: "Network sources · Retry" }).click();
    await expect(sources.first()).toContainText("Checking saved selection");
    resumeLookup();
    await expect(sources.first()).not.toContainText("Checking saved selection");
    await expect(sources.first()).toContainText("response:obs11");
    await expect(sources.first()).not.toContainText("Not declared");
    await expect(sources.last()).toContainText("response:removed Not declared");
});

for (const mode of ["archived", "no-edit"]) {
    test(`recording recovery reads one saved draft without writes · ${mode}`, async ({ page }) => {
        await page.goto("/tests/renderer-feedback.html?recording&resume&" + mode);
        const panel = page.getByTestId("recording-recovery");
        await expect(panel).toContainText(mode === "archived" ? "workspace is archived" : "view access only");
        await expect(page.getByTestId("recording-title")).toHaveCount(0);
        const picker = panel.getByRole("combobox", { name: "Local draft", exact: true });
        await picker.fill("Checkout");
        await expect(page.getByRole("option", { name: /Checkout/ })).toBeVisible();
        await picker.press("ArrowDown");
        await picker.press("Enter");
        await expect(panel.locator(".monaco-editor")).toBeVisible();
        await expect(panel.locator(".monaco-editor .view-lines").first()).toContainText("Checkout");
        const actions = await page.evaluate(() => {
            return (window as unknown as { recording: { actions: string[] } }).recording.actions;
        });
        expect(actions).toContain("page");
        expect(actions).toContain("get");
        expect(actions.every((action) => ["get", "page"].includes(action))).toBe(true);
    });
}

test("recording recovery rejects a viewer even when the workspace supplies an edit grant", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?recording&viewer");
    await expect(page.getByRole("status")).toContainText("Editor or Admin");
    await expect(page.getByTestId("recording-draft-select")).toHaveCount(0);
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
    await page.evaluate(() => {
        const read = window.veriq.attemptReport;
        if (!read) throw new Error("Missing attempt reader");
        const ready = new Promise<void>((resolve) =>
            window.addEventListener("resume-attempt", () => resolve(), { once: true }),
        );
        window.veriq.attemptReport = async (...args) => {
            await ready;
            return read(...args);
        };
    });
    await page.getByRole("button", { name: "Concurrency", exact: true }).click();
    const slot = page.locator(".agent-slot").filter({ hasText: "Checkout" });
    await slot.locator("summary").click();
    const trigger = slot.getByRole("button", { name: "Original report" });
    await trigger.click();
    const report = page.getByRole("dialog", { name: "Original report" });
    const loading = report.getByRole("status", { name: "Loading…" });
    await expect(loading).toBeVisible();
    await expect(loading).toHaveText("");
    await page.evaluate(() => window.dispatchEvent(new Event("resume-attempt")));
    await expect(report.getByRole("alert")).toHaveText("Report unavailable");
    await expect(loading).toHaveCount(0);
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

test("desktop AI provider settings show budgets and restrict editing to active managers", async ({ page }) => {
    for (const state of ["", "&ai-viewer", "&ai-archived"]) {
        await page.goto(`/tests/renderer-feedback.html?tools&ai${state}`);
        await page.getByRole("link", { name: "Workspace settings" }).click();
        await page.getByRole("tab", { name: "AI providers" }).press("Enter");
        const panel = page.getByRole("tabpanel", { name: "AI providers" });
        const table = panel.getByRole("table", { name: "Provider" });
        const actions = table.getByRole("columnheader", { name: "Actions" });
        await expect(table.getByRole("cell", { name: "Estimated used 2 · Available 8" })).toHaveCount(2);
        if (state) {
            await expect(panel).toContainText("Provider configuration is read-only.");
            await expect(actions).toHaveCount(0);
            await expect(table.getByRole("button")).toHaveCount(0);
            continue;
        }
        await expect(actions).toBeVisible();
        const edit = table.getByRole("button", { name: "Edit · Offline" });
        await edit.press("Enter");
        const dialog = page.getByRole("dialog", { name: "Edit · Offline" });
        await expect(dialog.getByRole("checkbox", { name: "Enabled" })).not.toBeChecked();
        await page.keyboard.press("Escape");
        await expect(edit).toBeFocused();
    }
});

test("desktop AI history only recommends cancellation where the row allows it", async ({ page }) => {
    for (const state of ["", "&ai-viewer", "&ai-archived"]) {
        await page.goto(`/tests/renderer-feedback.html?tools&ai&ai-running${state}`);
        await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
        await page.locator(".desktop-sidebar").getByRole("button", { name: "AI assistance" }).click();
        const table = page.getByRole("table", { name: "Call history" });
        for (const purpose of ["Case draft", "Agent chat"]) {
            const row = table.getByRole("row").filter({ hasText: purpose });
            const cancel = !state && purpose === "Case draft";
            await expect(row.getByRole("button", { name: "Cancel local result" })).toHaveCount(cancel ? 1 : 0);
            const view = row.getByRole("button", { name: "View", exact: true });
            await view.press("Enter");
            const status = page.getByRole("dialog", { name: /Running/ }).getByRole("status");
            await expect(status).toHaveText(
                cancel
                    ? "Refresh history to inspect or cancel the durable reservation."
                    : "Refresh call history to check the latest status.",
            );
            await page.keyboard.press("Escape");
            await expect(view).toBeFocused();
        }
        const cancelled = table.getByRole("row").filter({ hasText: "Cancelled" });
        await cancelled.getByRole("button", { name: "View" }).press("Enter");
        await expect(page.getByRole("dialog", { name: /Cancelled/ }).getByRole("status")).toHaveText(
            "This result was cancelled locally. Check provider usage before retrying.",
        );
        await page.keyboard.press("Escape");
    }
});

test("desktop AI assistance explains offline, archived and restricted access", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html");
    const open = async () => {
        await page.getByRole("button", { name: "Desktop tools", exact: true }).press("Enter");
        await page.locator(".desktop-sidebar").getByRole("button", { name: "AI assistance" }).press("Enter");
    };
    await open();
    await expect(page.getByRole("main").getByRole("status")).toContainText("sign in, and select a Workspace");
    await expect(page.getByRole("combobox", { name: "Provider" })).toHaveCount(0);
    for (const [fixture, reason] of [
        ["ai-archived", "This workspace is archived"],
        ["ai-viewer", "Edit permission"],
    ] as const) {
        await page.goto(`/tests/renderer-feedback.html?tools&ai&${fixture}`);
        await open();
        await expect(page.getByRole("status").filter({ hasText: reason })).toBeVisible();
        await expect(page.getByRole("button", { name: "Review selected context and estimate" })).toBeDisabled();
        await page.getByRole("button", { name: "View", exact: true }).press("Enter");
        await expect(page.getByRole("button", { name: /Open draft editor/ })).toBeVisible();
        expect(await page.evaluate(() => window.aiControl.requests)).toEqual([]);
    }
});

test.describe("desktop AI assistance", () => {
    test.beforeEach(async ({ page }) => {
        await page.goto("/tests/renderer-feedback.html?tools&ai");
        await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
        await page.locator(".desktop-sidebar").getByRole("button", { name: "AI assistance" }).click();
    });

    const promptWidthTitle =
        "the prompt, references and preview use the same available width and changing purpose clears approval";
    test(promptWidthTitle, async ({ page }) => {
        const prompt = page.getByRole("textbox", { name: "Requirement / expected-result basis" });
        const preview = page.getByRole("button", { name: "Review selected context and estimate" });
        const purpose = page.getByRole("combobox", { name: "Purpose", exact: true });
        const provider = page.getByRole("combobox", { name: "Provider", exact: true });
        await expect(preview).toBeEnabled();
        for (const width of [1000, 1440]) {
            await page.setViewportSize({ width, height: 800 });
            const offsets = await page.locator(".vq-ai-request").evaluate((form) => {
                const { x, width } = form.getBoundingClientRect();
                return Array.from(
                    form.querySelectorAll("h3, .vq-ai-request-fields, .vq-ai-request-references, .vq-textarea"),
                    (el) => {
                        const box = el.getBoundingClientRect();
                        return Math.max(Math.abs(box.x - x), Math.abs(box.width - width));
                    },
                );
            });
            expect.soft(Math.max(...offsets)).toBeLessThanOrEqual(1);
        }
        await provider.click();
        await page.getByRole("option", { name: /Offline/ }).click();
        await expect(preview).toBeDisabled();
        await provider.click();
        await page.getByRole("option", { name: /Demo model/ }).click();
        await prompt.fill("   ");
        await preview.press("Enter");
        await expect(prompt).toHaveAttribute("aria-invalid", "true");
        await prompt.fill("Check basket");
        await purpose.click();
        await page.getByRole("option", { name: "Failure analysis" }).click();
        await preview.press("Enter");
        await expect(page.getByRole("combobox", { name: "Run report" })).toHaveAttribute("aria-invalid", "true");
        await purpose.click();
        await page.getByRole("option", { name: "Boundary suggestions" }).click();
        await preview.press("Enter");
        await page.getByRole("dialog", { name: "Operation succeeded" }).getByRole("button", { name: "OK" }).click();
        await expect(page.getByRole("button", { name: "Generate with reviewed context" })).toBeVisible();
        const requests = await page.evaluate(() => window.aiControl.requests);
        expect(requests).toEqual([expect.objectContaining({ purpose: "BOUNDARY_SUGGESTION", prompt: "Check basket" })]);
        await purpose.click();
        await page.getByRole("option", { name: "Case draft" }).click();
        await expect(page.getByRole("button", { name: "Generate with reviewed context" })).toHaveCount(0);
        await expect(prompt).toHaveValue("Check basket");
    });

    test("source editors switch theme in place, preserving input and undo", async ({ page }) => {
        const source = page.locator(".vq-ai-request-json .monaco-editor");
        await expect(source).toHaveCount(2, { timeout: 20000 });
        const uris = () => source.evaluateAll((editors) => editors.map((editor) => editor.getAttribute("data-uri")));
        const initial = await uris();
        expect(initial.every(Boolean)).toBe(true);
        const input = page.getByRole("textbox", { name: "Supplied OpenAPI JSON", exact: true });
        await input.focus();
        await input.pressSequentially("123");
        const line = source.first().locator(".view-lines");
        await expect(line).toHaveText("123{}");
        const theme = page.locator(".vq-theme-toggle[aria-pressed]");
        for (const dark of [true, false]) {
            await theme.press("Enter");
            await expect(source).toHaveClass(dark ? [/\bvs-dark\b/, /\bvs-dark\b/] : [/\bvs(?:\s|$)/, /\bvs(?:\s|$)/]);
            expect(await uris()).toEqual(initial);
            await expect(line).toHaveText("123{}");
        }
        await input.press("ControlOrMeta+z");
        await expect(line).toHaveText("{}");
    });

    test("review feedback returns focus inside the resulting AI drawer", async ({ page }) => {
        const view = page.getByRole("button", { name: "View", exact: true });
        for (const decision of ["Accept as DRAFT", "Reject"]) {
            await page.evaluate(() => {
                window.aiControl.reviewReady = true;
            });
            await view.press("Enter");
            await page.getByRole("button", { name: decision, exact: true }).press("Enter");
            await page.getByRole("button", { name: "OK", exact: true }).click();
            if (decision === "Reject") await expect(page.getByRole("dialog", { name: /Rejected/ })).toBeFocused();
            else await expect(page.getByRole("button", { name: /Open draft editor/ })).toBeFocused();
            await page.keyboard.press("Escape");
            await expect(view).toBeFocused();
        }
    });

    test("a reviewed draft centers loading and reports each settings write in one dialog", async ({ page }) => {
        await page.evaluate(() => {
            window.aiControl.draftAvailable = true;
            window.aiControl.holdResource = true;
        });
        await page.getByRole("button", { name: "View", exact: true }).press("Enter");
        await page.getByRole("button", { name: /Open draft editor/ }).press("Enter");
        const drawer = page.getByRole("dialog", { name: "Case draft" });
        const spinner = drawer.locator(".vq-ai-generation-detail > .vq-spinner > svg");
        await expect(spinner).toBeVisible();
        const offset = await spinner.evaluate((icon) => {
            const body = icon.closest(".vq-sheet-body")?.getBoundingClientRect();
            if (!body) throw new Error("Missing draft sheet body");
            const box = icon.getBoundingClientRect();
            return Math.abs(box.y + box.height / 2 - (body.y + body.height / 2));
        });
        expect.soft(offset).toBeLessThanOrEqual(1);
        await page.evaluate(() => {
            window.aiControl.holdResource = false;
            window.rendererControl.finish();
        });
        const name = drawer.getByRole("textbox", { name: "Name", exact: true });
        const rename = drawer.getByRole("button", { name: "Rename", exact: true });
        const result = page.locator('[role="dialog"][data-result]');
        const complete = async (success: boolean) => {
            await expect(result).toHaveAttribute("data-result", "pending");
            await page.keyboard.press("Escape");
            await expect(result).toHaveAttribute("data-result", "pending");
            const surface = await result.elementHandle();
            await page.evaluate(
                (ok) => (ok ? window.rendererControl.finish() : window.rendererControl.fail()),
                success,
            );
            await expect(result).toHaveAttribute("data-result", success ? "success" : "failure");
            expect(await result.evaluate((node, original) => node === original, surface)).toBe(true);
            await result.getByRole("button", { name: "OK" }).click();
        };
        await name.fill("Saved basket");
        await rename.press("Enter");
        await complete(false);
        await expect(name).toHaveValue("Saved basket");
        await expect(name).toBeFocused();
        await rename.press("Enter");
        await complete(true);
        await expect(drawer.getByRole("heading", { name: /Saved basket/ })).toBeVisible();
        await expect(name).toBeFocused();
        for (const action of ["Archive", "Restore"]) {
            await drawer.getByRole("button", { name: action, exact: true }).click();
            await page.getByRole("dialog", { name: action }).getByRole("button", { name: action }).click();
            await complete(true);
            const next = action === "Archive" ? "Restore" : "Archive";
            await expect(drawer.getByRole("button", { name: next, exact: true })).toBeFocused();
        }
        expect(await page.evaluate(() => window.aiControl.requests)).toEqual([
            { name: "Saved basket" },
            { name: "Saved basket" },
            { name: "Saved basket", archived: true },
            { name: "Saved basket", archived: false },
        ]);
    });

    test("a reviewed draft retries inside one drawer and returns to the history row", async ({ page }) => {
        const view = page.getByRole("table", { name: "Call history" }).getByRole("button", { name: "View" });
        const dialog = page.getByRole("dialog");
        await view.press("Enter");
        await dialog.getByRole("button", { name: /Open draft editor/ }).press("Enter");
        await expect(dialog.getByRole("alert")).toContainText("Draft unavailable");
        await page.evaluate(() => {
            window.aiControl.draftAvailable = true;
        });
        await dialog.getByRole("button", { name: "Retry" }).press("Enter");
        await expect(dialog.locator(".vq-resource-editor")).toBeVisible();
        await expect(dialog.locator(".vq-editor-fields").first()).toHaveCSS("border-width", "0px");
        await expect(dialog.getByRole("heading", { name: "Case draft" })).toBeVisible();
        await expect(page.locator("main .vq-resource-editor")).toHaveCount(0);
        await expect(dialog).toHaveCount(1);
        await page.keyboard.press("Escape");
        await expect(view).toBeFocused();
        await view.press("Enter");
        await expect(dialog.getByRole("button", { name: /Open draft editor/ })).toBeVisible();
    });
});

test.describe("desktop Agent conversations", () => {
    test.beforeEach(async ({ page }) => {
        await page.setViewportSize({ width: 1000, height: 650 });
        await page.goto("/tests/renderer-feedback.html?tools&conversation");
        await expect(page.getByRole("link", { name: "Review profile" })).toBeVisible();
    });

    test("history remains within its rail and keeps focus after paging", async ({ page }) => {
        const history = page.getByRole("region", { name: "Session history" });
        const tabs = history.getByRole("tablist");
        if (process.env.VERIQ_DESKTOP_REVIEW) await page.screenshot({ path: test.info().outputPath("history.png") });
        const title = page.locator(".vq-agent-thread-title");
        await page.getByRole("button", { name: "New conversation", exact: true }).focus();
        await page.keyboard.press("Shift+Tab");
        await expect(title).toBeFocused();
        await expect(page.getByRole("tooltip")).toHaveText(await title.innerText());
        await page.keyboard.press("Escape");
        await expect(page.getByRole("tooltip")).toHaveCount(0);
        expect.soft(await tabs.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        const entries = history.getByRole("listitem");
        await expect(entries).toHaveCount(100);
        const more = history.getByRole("button", { name: "Load more" });
        const less = history.getByRole("button", { name: "Load less" });
        await more.press("Enter");
        await expect(entries).toHaveCount(101);
        await expect.soft(less).toBeFocused({ timeout: 2000 });
        await less.press("Space");
        await expect(entries).toHaveCount(100);
        await expect.soft(more).toBeFocused({ timeout: 2000 });
        await tabs.getByRole("tab").first().press("ArrowRight");
        await page.keyboard.press("Enter");
        await expect(history).toContainText("No conversations found");
        await tabs.getByRole("tab").first().press("Enter");
        const search = history.getByRole("searchbox");
        await search.fill("missing");
        await expect(history).toContainText("No conversations found");
        await search.clear();
        await expect(entries).toHaveCount(100);
    });

    test("opens a reply link in split view and returns to the same draft and link", async ({ page }) => {
        const input = page.locator(".vq-agent-composer-input");
        await input.fill("Keep this draft");
        const link = page.getByRole("link", { name: "Review profile" });
        await link.press("Enter");
        const close = page.getByRole("button", { name: "Close page" });
        await expect(close).toBeVisible();
        await expect.soft(close).toBeFocused({ timeout: 2000 });
        await page.getByRole("button", { name: "Expand page" }).press("Enter");
        await expect(input).toBeHidden();
        await page.getByRole("button", { name: "Split view" }).press("Space");
        await expect(input).toBeVisible();
        await close.press("Enter");
        await expect(close).toBeHidden();
        await expect(link).toBeFocused();
        await expect(input).toHaveValue("Keep this draft");
    });

    test("reviews tool details, changes skills and cancels rename and archive without a write", async ({ page }) => {
        const thinking = page.getByRole("button", { name: "Reasoning summary" });
        await thinking.press("Enter");
        await expect(page.getByText("Reviewed the last run")).toBeVisible();
        await thinking.press("Space");
        await expect(page.getByText("Reviewed the last run")).toBeHidden();
        const step = page.locator(".vq-agent-step summary");
        await step.press("Enter");
        await expect(page.getByText("One matching item")).toBeHidden();
        await step.press("Space");
        await expect(page.getByText("One matching item")).toBeVisible();
        const input = page.locator(".vq-agent-composer-input");
        await input.fill("/lookup");
        const skills = page.getByRole("dialog", { name: "Select skills" });
        await skills.getByRole("radio", { name: "Use no skills" }).check();
        await page.keyboard.press("Escape");
        await expect(skills).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Skill · None" })).toBeVisible();
        await input.fill("Do not send");
        const menu = page.getByRole("button", { name: "More conversation actions" });
        await menu.press("Enter");
        await page.getByRole("menuitem", { name: "Background tasks" }).press("Enter");
        const taskSearch = page.getByRole("combobox", { name: "Search background tasks" });
        await taskSearch.fill("Missing");
        await expect(page.getByRole("dialog", { name: "Background task results" })).toContainText(
            "No background tasks.",
        );
        await taskSearch.press("Escape");
        await expect(menu).toBeFocused();
        for (const name of ["Rename conversation", "Archive conversation"]) {
            await menu.press("Enter");
            await page.getByRole("menuitem", { name }).press("Enter");
            const dialog = page.getByRole("dialog", { name });
            await expect(dialog).toBeVisible();
            if (name.startsWith("Rename")) {
                await dialog.getByRole("textbox").fill("   ");
                await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
            }
            await page.keyboard.press("Escape");
            await expect(menu).toBeFocused();
            await expect(input).toHaveValue("Do not send");
        }
        const calls = await page.evaluate(() => window.conversationCalls);
        expect(calls.filter((call) => !call.startsWith("GET "))).toEqual([]);
    });
});

test("desktop Agent alerts stay centered outside the rail and dismissible across page layouts", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools&conversation&reply-notice");
    const profile = page.getByRole("link", { name: "Review profile" });
    await expect(profile).toBeVisible();
    const notice = page.locator(".vq-inbox-alert");
    await expect(notice).toHaveCount(0);
    await page.evaluate(() => {
        sessionStorage.setItem("reply-delivered", "true");
        const channel = new BroadcastChannel("veriq:inbox:22222222-2222-4222-8222-222222222222");
        channel.postMessage("changed");
        channel.close();
    });
    const checkPosition = async () => {
        await expect(notice).toContainText("Review complete");
        const rail = await page.locator(".vq-desktop-rail").boundingBox();
        const box = await notice.boundingBox();
        if (!box) throw new Error("Missing inbox alert");
        const width = await page.evaluate(() => innerWidth);
        expect(box.x + box.width / 2).toBeCloseTo((width + (rail?.width ?? 0)) / 2, 0);
        await expect(notice.getByRole("button", { name: "Close" })).toBeInViewport();
    };
    await checkPosition();
    await profile.click();
    await checkPosition();
    await page.getByRole("button", { name: "Expand page" }).click();
    await checkPosition();
    await notice.getByRole("button", { name: "Close" }).click();
    await expect(notice).toHaveCount(0);
});

test("closing a local Agent form restores the card that waited for authorization", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/tests/renderer-feedback.html?tools&conversation&slots&retention-form");
    await page.getByRole("button", { name: "Desktop tools", exact: true }).press("Enter");
    await page.locator(".desktop-sidebar").getByRole("button", { name: "Agent", exact: true }).press("Enter");
    const trigger = page.getByRole("button", { name: /retention settings/ });
    await trigger.press("Enter");
    await expect(trigger).toBeDisabled();
    await expect(page.locator(".agent-native-form")).toHaveCount(0);
    await page.evaluate(() => window.rendererControl.finish());
    const close = page.getByRole("button", { name: "Close form" });
    await expect(close).toBeFocused();
    await expect(page.getByRole("spinbutton", { name: "Successful raw evidence days" })).toBeInViewport();
    await close.press("Enter");
    await expect(trigger).toBeFocused();
});

test("desktop Agent conversations keep one heading and a flat thread in local tools", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools&conversation&lang=zh");
    await page.locator("html").evaluate((el) => {
        el.dataset.theme = "dark";
    });
    const history = page.getByRole("region", { name: "会话历史" });
    await expect(page.getByRole("region", { name: "消息历史" })).toBeVisible();
    await history.getByRole("tab", { name: "归档", exact: true }).click();
    await expect(history).toContainText("没有匹配的会话");
    await history.getByRole("tab", { name: "最近" }).click();
    await expect(history.getByRole("listitem")).toHaveCount(100);
    await page.getByRole("button", { name: "本机工具", exact: true }).press("Enter");
    await page.locator(".desktop-sidebar").getByRole("button", { name: "Agent", exact: true }).click();
    const thread = page.locator(".agent-native-layout .vq-agent-thread");
    await expect(thread.getByRole("link", { name: "Review profile" })).toBeVisible();
    await expect(thread.locator(".vq-agent-user-name")).toHaveText("Owner");
    if (process.env.VERIQ_DESKTOP_REVIEW) await page.screenshot({ path: test.info().outputPath("conversation.png") });
    await expect(page.getByRole("heading", { name: /Agent/ })).toHaveCount(1);
    await expect(thread).toHaveCSS("border-width", "0px");
    await expect(thread).toHaveCSS("padding", "0px");
    await page.getByRole("button", { name: "归档会话", exact: true }).press("Enter");
    const dialog = page.getByRole("dialog", { name: "归档会话" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "取消" }).press("Enter");
    await expect(dialog).toBeHidden();
    await expect(thread.getByRole("link", { name: "Review profile" })).toBeVisible();
});

// No real lifecycle command leaves this renderer. The window, intake and device actions must remain distinct.
test("desktop window actions and Agent controls dispatch only the chosen request", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools&slots");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("Desktop tools").click();
    await page.evaluate(() => {
        const requests: string[] = [];
        window.lifecycleRequests = requests;
        Object.assign(window.veriq, {
            lifecycle: async (action: string) => requests.push(`window:${action}`),
            local: async ({ operation }: { operation: string }) => requests.push(`local:${operation}`),
        });
    });
    const sent = () => page.evaluate(() => window.lifecycleRequests);
    const expected: string[] = [];
    for (const [label, call, feedback] of [
        ["Minimize window", "window:hide", false],
        ["Quit UI", "window:quit", false],
        ["Start online worker", "local:onlineStart", false],
        ["Stop online worker", "local:onlineStop", true],
        ["Stop Agent", "window:stop", true],
        ["Unbind", "local:unbind", true],
    ] as const) {
        await button(label).press("Enter");
        expected.push(call);
        await expect.poll(sent).toEqual(expected);
        if (feedback) {
            const result = page.getByRole("dialog", { name: "Operation succeeded" });
            await expect(result).toBeVisible();
            await result.getByRole("button", { name: "OK" }).press("Enter");
            await expect(result).toBeHidden();
            await expect(button(label)).toBeFocused();
        }
        await expect(button("Refresh")).toBeEnabled();
        expect(await sent()).toEqual(expected);
    }
});

for (const language of ["en", "zh"]) {
    const maintenanceTitle =
        "desktop maintenance keeps the successful receipt " + `when only refreshing the status fails (${language})`;
    test(maintenanceTitle, async ({ page }) => {
        const zh = language === "zh";
        await page.goto(`/tests/renderer-feedback.html?lang=${language}`);
        const button = (name: string) => page.getByRole("button", { name, exact: true });
        await button(zh ? "客户端设置" : "Desktop settings").click();
        await button(zh ? "诊断" : "Diagnostics").click();
        await page.evaluate(() => {
            const state = window.veriq.state;
            const local = window.veriq.local;
            Object.assign(window.veriq, {
                local: async (...args: Parameters<typeof local>) => {
                    const outcome = await local(...args);
                    Object.assign(window.veriq, {
                        state: async () => {
                            Object.assign(window.veriq, { state });
                            throw new Error("AGENT_BUSY");
                        },
                    });
                    return outcome;
                },
            });
        });
        const recover = button(zh ? "恢复中断执行" : "Recover interrupted run");
        await recover.press("Enter");
        await expect(page.locator('[role="dialog"][data-result]')).toHaveAttribute("data-result", "pending");
        await page.evaluate(() => window.rendererControl.finish());
        const feedback = page.getByRole("dialog", { name: zh ? "操作成功" : "Operation succeeded" });
        await expect(feedback).toContainText(zh ? "请刷新确认" : "Refresh before repeating");
        await feedback.getByRole("button", { name: zh ? "确定" : "OK" }).press("Enter");
        await expect(recover).toBeFocused();
        await expect(page.getByTestId("diagnostics")).toContainText("examinedRuns");
        expect(await page.evaluate(() => window.rendererControl.calls)).toBe(1);
    });
}

test("the desktop console rejects a different employee before displaying workspace data", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools&account-mismatch");
    const error = page.getByRole("alert").filter({ hasText: "Unable to verify the current employee" });
    await expect(error).toBeVisible();
    await expect(page.locator(".vq-sidebar")).toHaveCount(0);
    await error.getByRole("button", { name: "Desktop settings" }).press("Enter");
    await expect(page.getByRole("textbox", { name: "Server origin" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.evaluate(() => window.dispatchEvent(new Event("restore-account")));
    await error.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect(error).toHaveCount(0);
    await expect(page.locator(".vq-sidebar .vq-user-trigger")).toBeVisible();
    await page.locator(".vq-sidebar .vq-user-trigger").click();
    await page.getByRole("menuitem", { name: "Sign out" }).press("Enter");
    await expect(page.getByRole("button", { name: "Sign in with browser" })).toBeVisible();
    await expect(page.locator(".vq-sidebar")).toHaveCount(0);
});

test("desktop Agent workspace pages preserve the selected folder and clear on sign out", async ({ page }) => {
    await page.goto("/tests/renderer-feedback.html?tools&conversation&workspace-pages");
    const rail = page.locator(".vq-desktop-rail");
    const folder = rail.getByRole("button", { name: "Demo", exact: true });
    const next = rail.getByRole("button", { name: "Next", exact: true });
    const previous = rail.getByRole("button", { name: "Previous", exact: true });
    await expect(folder).toHaveAttribute("aria-expanded", "true");
    await expect(previous).toBeDisabled();
    await expect(rail.locator(".vq-desktop-folder")).toHaveCount(100);
    await next.press("Enter");
    await expect(next).toBeDisabled();
    await expect(rail.locator(".vq-desktop-folder")).toHaveCount(2);
    await expect(rail.getByRole("button", { name: "Library", exact: true })).toBeVisible();
    await expect(folder).toHaveAttribute("aria-expanded", "true");
    await previous.press("Enter");
    await expect(rail.locator(".vq-desktop-folder")).toHaveCount(100);
    await expect(previous).toBeDisabled();
    await expect(folder).toHaveAttribute("aria-expanded", "true");
    await rail.locator(".vq-user-trigger").click();
    await page.getByRole("menuitem", { name: "Sign out" }).press("Enter");
    await expect(page.getByRole("button", { name: "Sign in with browser" })).toBeVisible();
    await expect(rail).toHaveCount(0);
});

for (const [query, hint] of [
    ["account-mismatch", "Unable to verify the current employee"],
    ["conversation&bind-retry", "Unable to load Workspace data"],
] as const) {
    test(`desktop tools stay reachable while authorization is blocked by ${query}`, async ({ page }) => {
        await page.goto(`/tests/renderer-feedback.html?tools&${query}`);
        if (query.includes("bind-retry")) {
            await page.getByRole("button", { name: "Library", exact: true }).click();
        }
        await expect(page.getByRole("alert").filter({ hasText: hint })).toBeVisible();
        await page.getByRole("button", { name: "Desktop tools", exact: true }).press("Enter");
        await expect(page.getByRole("button", { name: "Back to workspace" })).toBeVisible();
        await expect(page.locator(".vq-desktop-retry")).toHaveCount(0);
    });
}

for (const language of ["en", "zh"] as const) {
    test(`desktop shell restores account focus and switches contextual guides with Agent mode · ${language}`, async ({
        page,
    }) => {
        const zh = language === "zh";
        const theme = zh ? "dark" : "light";
        const toolsName = zh ? "本机工具" : "Desktop tools";
        const settingsName = zh ? "客户端设置" : "Desktop settings";
        const activate = (item: Locator) => (zh ? item.click() : item.press("Enter"));
        await page.goto(`/tests/renderer-feedback.html?tools&lang=${language}`);
        const sidebar = page.locator(".vq-sidebar");
        const tools = sidebar.getByRole("button", { name: toolsName, exact: true });
        const account = sidebar.locator(".vq-user-trigger");
        await expect(tools).toHaveText(toolsName);
        await expect(tools.locator("svg")).toBeVisible();
        await activate(page.locator(".vq-hamburger"));
        await expect(sidebar).toHaveAttribute("data-collapsed", "true");
        await expect(tools).toHaveText("");
        await expect(tools.locator("svg")).toBeVisible();
        if (zh) {
            await tools.hover();
            await expect(page.getByRole("tooltip")).toHaveText(toolsName);
            await page.mouse.move(0, 0);
        }
        const nav = sidebar.getByRole("navigation");
        const lastLink = nav.getByRole("link").last();
        async function previousHint(target: Locator) {
            await nav.evaluate((element) => {
                element.scrollTop = 0;
            });
            await page.keyboard.press("Shift+Tab");
            await expect(target).toBeFocused();
            await expect(target).toBeInViewport({ ratio: 1 });
            const label = await target.getAttribute("aria-label");
            if (!label) throw new Error("Missing collapsed navigation label");
            await expect(target).toHaveAccessibleDescription(label);
            await expect(page.getByRole("tooltip")).toHaveText(label);
        }
        await account.focus();
        await previousHint(tools);
        await previousHint(lastLink);
        await page.keyboard.press("Tab");
        await expect(tools).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(account).toBeFocused();
        await previousHint(tools);
        await activate(tools);
        await activate(page.getByRole("button", { name: zh ? "返回工作区" : "Back to workspace" }));
        await expect(account).toBeVisible();
        if (zh) {
            await account.click();
            await page.getByRole("menuitem", { name: "主题" }).hover();
            await page.getByRole("menuitemradio", { name: "深色主题", exact: true }).click();
            await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
        }

        async function settings() {
            await activate(account);
            const item = page.getByRole("menuitem", { name: settingsName, exact: true });
            await expect(item.locator("svg")).toBeVisible();
            await activate(item);
            const dialog = page.getByRole("dialog", { name: settingsName, exact: true });
            await expect(dialog.getByRole("textbox", { name: zh ? "服务端地址" : "Server origin" })).toHaveValue(
                "https://veriq.example",
            );
            await page.keyboard.press("Escape");
            await expect(dialog).toBeHidden();
            await expect(account).toBeFocused();
        }

        // Chromium checks the renderer's native guide URLs. The packaged guide suite checks the article bytes.
        async function guide(id: "web-account" | "test-agent", title: string) {
            const help = sidebar.getByRole("button", { name: zh ? "帮助" : "Help", exact: true });
            await activate(help);
            const dialog = page.getByRole("dialog");
            const frame = dialog.locator("iframe.desktop-guide-frame");
            const base = "veriq://guide/desktop/";
            const query = `lang=${language}&theme=${theme}`;
            const article = `${base}${id}.html?${query}`;
            await expect(dialog).toHaveAccessibleName(title);
            await expect(dialog).toHaveCSS("width", "425px");
            await expect(frame).toHaveAttribute("src", article);
            await expect(frame).toHaveAttribute("title", title);
            await activate(dialog.getByRole("button", { name: zh ? "查看全部指南" : "View all guides" }));
            await expect(frame).toHaveAttribute("src", `${base}index.html?page=${id}&${query}`);
            await activate(dialog.getByRole("button", { name: title, exact: true }));
            await expect(frame).toHaveAttribute("src", article);
            await page.keyboard.press("Escape");
            await expect(dialog).toBeHidden();
            await expect(help).toBeFocused();
        }

        for (const enable of [true, false]) {
            await settings();
            if (enable) await guide("web-account", zh ? "个人资料与会话" : "Profile and sessions");
            else await guide("test-agent", "Agent");
            await activate(account);
            const mode = page.getByRole("menuitem", { name: zh ? /Agent 模式/ : /Agent mode/ });
            if (zh) await mode.hover();
            else await mode.press("ArrowRight");
            const on = zh ? "启用" : "Enable";
            const off = zh ? "关闭" : "Turn off";
            const choice = (name: string) => page.getByRole("menuitemradio", { name, exact: true });
            await expect(choice(enable ? off : on)).toHaveAttribute("aria-checked", "true");
            await activate(choice(enable ? on : off));
            await expect(page.locator(".vq-desktop-agent")).toHaveCount(enable ? 1 : 0);
            await expect(account).toBeVisible();
            await expect(tools).toBeVisible();
        }
        await expect(page.locator(".vq-hamburger")).toBeVisible();
    });
}

for (const mode of ["console", "tools", "agent", "expanded page"]) {
    test(`desktop preference retry stays in the active pane in ${mode}`, async ({ page }) => {
        const conversation = mode === "agent" || mode === "expanded page";
        await page.goto(
            "/tests/renderer-feedback.html?tools&preference-outage" + (conversation ? "&conversation" : ""),
        );
        const retry = page.getByRole("alert").getByRole("button", { name: "Retry", exact: true });
        const account = page.locator(".vq-user-trigger");
        if (mode === "tools") {
            await page.getByRole("button", { name: "Desktop tools", exact: true }).click();
            await page.getByRole("button", { name: "Dark mode" }).press("Enter");
        } else {
            await account.press("Enter");
            await page.getByRole("menuitem", { name: "Theme", exact: true }).press("ArrowRight");
            await page.getByRole("menuitemradio", { name: "Dark theme" }).press("Enter");
        }
        await expect(retry).toBeInViewport();
        const chat = page.locator(".vq-desktop-chat");
        if (conversation) await expect(chat).toContainText("Could not sync preferences");
        if (mode === "expanded page") {
            await page.getByRole("link", { name: "Review profile" }).click();
            await page.getByRole("button", { name: "Expand page" }).click();
            await expect(chat).toBeHidden();
        }
        const pane = mode === "agent" ? chat : page.getByRole("main");
        await expect(pane).toContainText("Could not sync preferences");
        await expect(retry).toHaveCount(1);
        await expect(retry).toHaveCSS("height", "36px");
        await retry.press("Enter");
        await expect(retry).toHaveCount(0);
        await expect(pane).toBeFocused();
        await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    });
}
