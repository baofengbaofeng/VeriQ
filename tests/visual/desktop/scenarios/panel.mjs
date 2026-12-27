import { loadRenderer } from "./assets.mjs";
import { panelName } from "../../scenarios.mjs";
import assert from "node:assert/strict";

async function checkCancellation(page, task, attempt, changed) {
    const dialog = page.getByRole("dialog", { name: "Confirm task cancellation", exact: true });
    const description = dialog.locator(".vq-dialog-description");
    assert((await description.textContent()).includes(task), "The full task name must be present");
    assert.equal(await description.locator("code").textContent(), attempt);
    const alert = dialog.getByRole("alert");
    if (changed) assert.equal(await alert.textContent(), "Slot changed");
    else assert.equal(await alert.count(), 0);
    const button = dialog.getByRole("button", { name: "Confirm cancellation" });
    assert.equal(await button.isDisabled(), changed);
    // A visible DOM node may still be cut off by the scrollable description or action row.
    const visible = await dialog.evaluate((modal) => {
        const body = modal.querySelector(".vq-dialog-description");
        const identity = body.querySelector("code");
        const button = modal.querySelector(".vq-workspace-form-actions button");
        const alert = body.querySelector('[role="alert"]');
        const rect = (element) => element.getBoundingClientRect();
        const inside = (node, bounds) => {
            const { left, top, right, bottom, width, height } = rect(node);
            return (
                node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
                width > 0 &&
                height > 0 &&
                left >= bounds.left &&
                top >= bounds.top &&
                right <= bounds.right &&
                bottom <= bounds.bottom
            );
        };
        return (
            inside(modal, { left: 0, top: 0, right: innerWidth, bottom: innerHeight }) &&
            inside(body, rect(modal)) &&
            inside(identity.parentElement, rect(body)) &&
            inside(identity, rect(body)) &&
            inside(button, rect(modal)) &&
            body.scrollWidth <= body.clientWidth &&
            body.scrollHeight <= body.clientHeight &&
            (!alert || inside(alert, rect(body))) &&
            rect(body).bottom <= rect(button).top
        );
    });
    assert(visible, "Task, attempt ID, alert and confirmation action must fit without scrolling");
}

/**
 * Render the built Tauri frontend with synthetic invoke responses. No native permission is granted.
 */
export async function capturePanel({ root, playwright, capture, clock, cases, environment, options }) {
    const browser = await playwright.chromium.launch(options);
    environment.browser = browser.version();
    environment.surface = "Tauri renderer, simulated commands";
    const errors = [];
    try {
        for (const { profile, slots } of cases) {
            const page = await browser.newPage({
                viewport: { width: profile.width, height: profile.height },
                deviceScaleFactor: profile.scale,
                timezoneId: "UTC",
                locale: profile.language,
                colorScheme: profile.theme,
                reducedMotion: "reduce",
            });
            page.on("pageerror", (error) => errors.push(error.message));
            await page.clock.setFixedTime(new Date(clock));
            await page.addInitScript(({ language, theme }) => {
                localStorage.setItem("veriq.language", language);
                localStorage.setItem("veriq.theme", theme);
                const id = (n) => `90000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
                const user = {
                    id: id(1),
                    email: "employee@example.test",
                    displayName: "Test employee",
                    disabled: false,
                };
                const workspace = { id: id(2), name: "Release checks", role: "OWNER", archived: false, key: "release" };
                const device = { id: id(3), workspaceId: workspace.id };
                const list = { items: [workspace], page: 1, size: 10, total: 1, totalPages: 1 };
                const state = {
                    origin: "https://example.test",
                    user: { user },
                    workspace,
                    version: "0.1.0",
                    tray: true,
                    agent: {
                        device,
                        node: "24",
                        pid: 10001,
                        active: null,
                        online: true,
                        historyCount: 0,
                        bundleCount: 0,
                        headedAvailable: false,
                        browser: { available: false, source: "system" },
                    },
                };
                const stamp = () => new Date().toISOString();
                let sequence = 0;
                const status = (scope) => {
                    const count = window.slotCount;
                    const states = [
                        "running",
                        "running",
                        "idle",
                        "quarantined",
                        "preparing",
                        "stopping",
                        "reconciling",
                        "draining",
                    ];
                    const slots = states.slice(0, count).map((state, i) => ({
                        state,
                        slot: i + 1,
                        ...(state === "idle"
                            ? {}
                            : {
                                  attempt: id(10 + i),
                                  generation: window.generation ?? 1,
                                  name:
                                      i === 0
                                          ? `Release candidate browser regression · ${"navigation ".repeat(10)}`
                                          : `Run ${i + 1}`,
                                  startedAt: new Date(Date.now() - 17000).toISOString(),
                                  heartbeat: stamp(),
                                  cpuPercent: 18,
                                  memoryMiB: 484,
                              }),
                    }));
                    return {
                        ...scope,
                        snapshotVersion: (++sequence).toString(16).padStart(32, "0"),
                        online: true,
                        readOnly: window.viewer === true,
                        paused: false,
                        updatedAt: window.stale ? new Date(Date.now() - 15000).toISOString() : stamp(),
                        running: Math.min(2, count),
                        available: count >= 3 ? 1 : 0,
                        quarantined: count >= 4 ? 1 : 0,
                        reason: "memory",
                        cpuPercent: 44,
                        memoryMiB: 2400,
                        diskMiB: 50000,
                        uploadBacklog: 0,
                        effective: window.draining ? 1 : Math.min(3, count),
                        quota: 4,
                        slots,
                        settings: {
                            revision: 1,
                            limit: 6,
                            dynamic: true,
                            memoryMiB: 2048,
                            diskMiB: 4096,
                            transfers: 2,
                        },
                    };
                };
                window.__TAURI_INTERNALS__ = {
                    invoke: async (name, params) => {
                        if (name === "desktop_state") return state;
                        if (name === "account") return user;
                        if (name === "preferences" && !params?.patch) return { sorts: {}, timeZone: "UTC" };
                        if (name === "cloud_request" && params.command.operation === "listNotifications")
                            return { items: [], page: 1, size: 25, totalPages: 0, total: 0, unreadCount: 0 };
                        if (name === "workspaces") return list;
                        if (name === "workspace_detail" || name === "select_workspace") return workspace;
                        if (name === "agent" && params.command.op === "status" && window.slotCount >= 0)
                            return status(params.scope);
                        throw Error("OFFLINE");
                    },
                };
            }, profile);
            const button = (name) => page.getByRole("button", { name, exact: true });
            await loadRenderer(page, root, process.env.VERIQ_RENDERER_DIR ?? "out/tauri");
            await button(/^(Desktop tools|本机工具)$/).click();
            const trigger = button(/^(Concurrency|并发)$/);
            const dialog = page.getByRole("dialog", { name: /^(Concurrency|并发)$/ });
            await trigger.waitFor();
            assert.deepEqual(await page.getByRole("alert").allTextContents(), [], "Unexpected startup warning");
            for (const count of slots) {
                await page.evaluate((n) => {
                    window.slotCount = n;
                }, count);
                await trigger.press("Enter");
                await dialog
                    .getByText(count < 0 ? /Device offline|设备离线/ : /Last refresh|最近刷新/)
                    .first()
                    .waitFor();
                assert.equal(await dialog.locator(".agent-slot").count(), Math.max(0, count));
                assert.equal(await page.evaluate(() => devicePixelRatio), profile.scale);
                assert(
                    await dialog.evaluate((node) => {
                        const rect = node.getBoundingClientRect();
                        return rect.left >= 0 && rect.right <= innerWidth && node.scrollWidth <= node.clientWidth;
                    }),
                    "panel must fit the available width",
                );
                await capture(page, profile, panelName(count), "Open panel from device controls");
                if (count === 1) {
                    const slot = dialog.locator(".agent-slot");
                    const task = (await slot.locator(":scope > strong").textContent()).trim();
                    assert(task.length > 120);
                    const attempt = await slot.locator("details > code").textContent();
                    assert.equal(attempt, "90000000-0000-4000-8000-000000000010");
                    const cancel = button("Cancel task");
                    await cancel.press("Enter");
                    const confirm = button("Confirm cancellation");
                    await confirm.waitFor();
                    assert(await confirm.isEnabled());
                    await checkCancellation(page, task, attempt, false);
                    await page.evaluate(() => {
                        window.generation = 2;
                    });
                    await page.getByText("Slot changed", { exact: true }).waitFor();
                    assert(await confirm.isDisabled());
                    await checkCancellation(page, task, attempt, true);
                    await capture(page, profile, "slot-reused", "Change generation while cancellation is open");
                    await page.keyboard.press("Escape");
                    await confirm.waitFor({ state: "hidden" });
                    await page.evaluate(() => {
                        window.generation = 1;
                    });
                }
                if (count === 2) {
                    await page.evaluate(() => {
                        window.draining = true;
                    });
                    await page.getByText("Draining to 1").waitFor();
                    await capture(page, profile, "draining", "Lower effective limit below active count");
                    await page.evaluate(() => {
                        window.draining = false;
                    });
                }
                if (count === 8) {
                    await dialog.locator(".agent-slot").last().scrollIntoViewIfNeeded();
                    await capture(page, profile, "slots-end", "Scroll to the final slot");
                    await page.evaluate(() => {
                        window.stale = true;
                    });
                    await page.getByText("Data out of date", { exact: false }).first().waitFor();
                    assert.equal(await dialog.locator(".agent-slot").count(), 0);
                    await capture(page, profile, "stale", "Expire the last refresh");
                    await page.evaluate(() => {
                        window.stale = false;
                    });
                }
                if (count === 4) {
                    await button(/^(Concurrency & resources|并发与资源)$/).click();
                    await dialog.getByRole("spinbutton").first().waitFor();
                    await capture(page, profile, "settings", "Open resource settings from live panel");
                    const save = button(/^(Save|保存)$/);
                    assert(await save.isEnabled());
                    await page.evaluate(() => {
                        window.viewer = true;
                    });
                    await dialog.locator("fieldset.agent-options:disabled").waitFor();
                    assert(await save.isDisabled());
                    await button(/^(Back to slots|返回槽位)$/).click();
                    assert(await button(/^(Pause intake|暂停接单)$/).isDisabled());
                    assert.equal(await dialog.locator(".agent-slot").count(), 4);
                    assert.equal(await button(/^(Cancel task|取消任务)$/).count(), 0);
                    await page.evaluate(() => {
                        window.viewer = false;
                    });
                }
                await page.keyboard.press("Escape");
                await dialog.waitFor({ state: "hidden" });
                await page.waitForFunction(() => document.activeElement?.getAttribute("aria-haspopup") === "dialog");
                assert(await trigger.evaluate((node) => document.activeElement === node));
            }
            await page.close();
        }
        assert.deepEqual(errors, [], "Uncaught errors invalidate the panel capture");
    } finally {
        await browser.close();
    }
}
