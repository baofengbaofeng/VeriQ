import { identityFixture } from "../support/control-session";
/**
 * The execution plan and device pages use real routes, production components, and a fully intercepted HTTP
 * boundary; any undeclared write fails, avoiding contact with manual acceptance data.
 */
import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { expect, test, type Page } from "@playwright/test";

const workspaceId = "00000000-0000-4000-8000-000000000098";
const plan = {
    id: "plan-isolated",
    name: "Synthetic plan",
    suiteVersionId: "suite-version",
    environmentVersionId: "env-version",
    roleKeys: ["reader"],
    variables: {},
    browsers: ["chromium"],
    runtimeIds: ["device-isolated"],
    overlapPolicy: "QUEUE",
    maxCaseRetries: 0,
    revision: 1,
    archived: false,
};
const account = { id: "account-isolated", name: "Synthetic service", disabled: false };
const runtime = {
    id: "device-isolated",
    workspaceId,
    name: "Synthetic runtime",
    location: "CONNECTED_LOCAL",
    ownerType: "USER",
    ownerId: "user-isolated",
    status: "OFFLINE",
    trustStatus: "USER_REGISTERED",
    lastSeenAt: "2026-07-01T06:30:00Z",
    sharedWithWorkspace: false,
    sharedWithUserIds: [] as string[],
    allowCredentialDelivery: false,
    canManage: true,
    capabilities: { os: "linux", arch: "x64", engineVersion: "0.1", browsers: ["chromium"] },
};
async function isolatedApi(
    page: Page,
    role = "OWNER",
    locale = "en",
    tokenGate?: Promise<void>,
    runtimeOverride?: Partial<typeof runtime>,
    listResponse?: (path: string, params: URLSearchParams) => Promise<unknown>,
    archived = false,
) {
    const shownRuntime = {
        ...runtime,
        ...runtimeOverride,
        runtimeId: runtime.id,
        engineId: runtime.capabilities.engineVersion,
        online: runtimeOverride?.status === "ONLINE",
    };
    const writes: { path: string; body: Record<string, unknown> }[] = [];
    await page.addInitScript((locale) => localStorage.setItem("veriq.language", locale), locale);
    await page.route("**/api/v1/**", async (route) => {
        const req = route.request(),
            url = new URL(req.url()),
            path = url.pathname.replace("/api/v1", "");
        const paged = (items: unknown[]) => ({
            items,
            page: 1,
            size: 25,
            total: items.length,
            totalPages: items.length ? 1 : 0,
        });
        const workspace = { workspaceId, name: "Synthetic workspace", role, archived };
        const user = {
            id: "user-isolated",
            email: "isolated@example.test",
            displayName: "Synthetic owner",
            systemAdmin: false,
            disabled: false,
        };
        if (req.method() !== "GET") {
            writes.push({ path, body: req.postDataJSON() });
            if (path === `/workspaces/${workspaceId}/service-accounts`)
                return route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Synthetic account failure" } });
            if (path === `/workspaces/${workspaceId}/execution-plans/${plan.id}`)
                return route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Synthetic plan failure" } });
            if (path === `/workspaces/${workspaceId}/execution-plans/${plan.id}/trigger`)
                return route.fulfill({
                    status: 409,
                    json: { code: "PLAN_OVERLAP", message: "Earlier plan execution is unfinished" },
                });
            if (path === `/workspaces/${workspaceId}/service-accounts/${account.id}/tokens`) {
                await tokenGate;
                return route.fulfill({
                    json: { id: "token-isolated", token: "isolated-secret-value" },
                });
            }
            if (path === "/runtime/enrollments/inspect")
                return route.fulfill({
                    status: 400,
                    json: { code: "INVALID_CODE", message: "Synthetic approval failure" },
                });
            throw new Error("Unexpected isolated write: " + path);
        }
        const response = await listResponse?.(path, url.searchParams);
        if (response) return route.fulfill({ json: response });
        const data: Record<string, unknown> = {
            "/setup": { initialized: true },
            "/me": identityFixture(user),
            "/workspaces": paged([workspace]),
            [`/workspaces/${workspaceId}`]: workspace,
            [`/workspaces/${workspaceId}/execution-plans`]: paged([plan]),
            [`/workspaces/${workspaceId}/execution-plans/${plan.id}`]: plan,
            [`/workspaces/${workspaceId}/execution-plans/${plan.id}/step-files`]: {
                revision: plan.revision,
                files: {},
            },
            [`/workspaces/${workspaceId}/service-accounts`]: paged([account]),
            [`/workspaces/${workspaceId}/devices`]: paged([shownRuntime]),
            [`/workspaces/${workspaceId}/devices/${runtime.id}`]: shownRuntime,
            [`/workspaces/${workspaceId}/devices/${runtime.id}/browser`]: { health: "UNKNOWN" },
            [`/workspaces/${workspaceId}/devices/${runtime.id}/quota`]: { quota: 2, revision: 1 },
            [`/workspaces/${workspaceId}/resource-version-options/suite-version`]: {
                id: "suite-version",
                kind: "SUITE",
                resourceId: "suite-resource",
                versionNo: 1,
            },
            [`/workspaces/${workspaceId}/resource-version-options/env-version`]: {
                id: "env-version",
                kind: "ENVIRONMENT",
                resourceId: "env-resource",
                versionNo: 1,
            },
            [`/workspaces/${workspaceId}/resources/suite-resource`]: { id: "suite-resource", name: "Pinned suite" },
            [`/workspaces/${workspaceId}/resources/env-resource`]: { id: "env-resource", name: "Pinned environment" },
            [`/workspaces/${workspaceId}/resource-version-options`]: paged([
                { id: "suite-version-newer", versionNo: 2 },
            ]),
        };
        return route.fulfill({ json: data[path] ?? paged([]) });
    });
    return writes;
}

test("plan list leads to an editing dialog and failure preserves the selected plan", async ({ page }) => {
    await isolatedApi(page);
    await page.goto(`/execution-plans?workspaceId=${workspaceId}&planId=${plan.id}`);
    await expect(page.getByRole("dialog", { name: plan.name, exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Plan list", exact: true, includeHidden: true })).toHaveAttribute(
        "aria-selected",
        "true",
    );
    await expect(page.getByRole("textbox", { name: "Plan name", exact: true })).toHaveCount(0);
    const edit = page.getByRole("button", { name: "Edit", exact: true });
    await edit.click();
    const dialog = page.getByRole("dialog", { name: "Edit plan", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("combobox", { name: "Suite", exact: true })).toHaveValue("Pinned suite");
    await expect(dialog.getByRole("combobox", { name: "Environment", exact: true })).toHaveValue("Pinned environment");
    const suiteVersion = dialog.getByRole("combobox", { name: "Suite version", exact: true });
    await expect(suiteVersion).toHaveValue("v1");
    await suiteVersion.click();
    await expect(page.getByRole("option", { name: "v2", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.screenshot({ path: test.info().outputPath("plan-edit-dialog.png") });
    await dialog.getByRole("textbox", { name: "Plan name", exact: true }).fill("Retained plan input");
    await dialog.getByRole("button", { name: "Save plan", exact: true }).click();
    await expect(page.getByRole("dialog").filter({ hasText: "Synthetic plan failure" })).toBeVisible();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Operation failed", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("textbox", { name: "Plan name", exact: true })).toHaveValue("Retained plan input");
    await expect(dialog.getByRole("button", { name: "Save plan", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Create plan", exact: true })).toBeFocused();
});

test("execution plan overlap feedback uses the console language", async ({ page }) => {
    await isolatedApi(page, "OWNER", "zh");
    await page.goto("/execution-plans");
    await page.getByRole("button", { name: "触发", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "操作失败", exact: true })).toContainText("此计划已有运行尚未结束");
});

test("plan service accounts and tokens are separate tasks and failed creation retains input", async ({ page }) => {
    await isolatedApi(page);
    await page.goto("/execution-plans");
    await page.getByRole("tab", { name: "Service accounts", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Service account name", exact: true })).toHaveCount(0);
    const toolbar = page
        .getByRole("tabpanel", { name: "Service accounts", exact: true })
        .locator(".vq-data-table-toolbar");
    const download = toolbar.getByRole("button", { name: "Download", exact: true });
    const create = toolbar.getByRole("button", { name: "Create account", exact: true });
    await expect(create).toBeVisible();
    const left = requirePresent(await download.boundingBox());
    const right = requirePresent(await create.boundingBox());
    expect(right.x).toBeGreaterThan(left.x + left.width);
    expect(right.y).toBeCloseTo(left.y, 0);
    await create.click();
    const dialog = page.getByRole("dialog", { name: "Create account", exact: true });
    await dialog.getByRole("textbox", { name: "Service account name", exact: true }).fill("Retained account input");
    await dialog.getByRole("button", { name: "Create account", exact: true }).click();
    await expect(page.getByRole("dialog").filter({ hasText: "Synthetic account failure" })).toBeVisible();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Operation failed", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("textbox", { name: "Service account name", exact: true })).toHaveValue(
        "Retained account input",
    );
    await expect(dialog.getByRole("button", { name: "Create account", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await page.getByRole("tab", { name: "Service tokens", exact: true }).click();
    const tokens = page.getByRole("tabpanel", { name: "Service tokens", exact: true });
    await expect(tokens.getByRole("combobox", { name: "Service account", exact: true })).toHaveValue(
        `${account.name} Enabled`,
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
});

for (const locale of ["en", "zh"])
    test(`token account picker stays beside actions and switches history on selection (${locale})`, async ({
        page,
    }) => {
        const zh = locale === "zh";
        const disabled = { id: "account-disabled", name: "Archived service", disabled: true };
        const history: string[] = [];
        const writes = await isolatedApi(page, "OWNER", locale, undefined, undefined, async (path, params) => {
            if (path.endsWith("/tokens")) history.push(path);
            if (!path.endsWith("/service-accounts")) return;
            const match = params.get("q") === "Archived" || params.get("id") === disabled.id;
            const items = match
                ? [disabled]
                : [account, { ...disabled, id: "previous", name: "Previous service ".repeat(9) }];
            return { items, page: 1, size: 100, total: items.length, totalPages: 1 };
        });
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), zh ? "dark" : "light");
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto("/execution-plans");
        await page.getByRole("tab", { name: zh ? "服务令牌" : "Service tokens", exact: true }).click();
        const picker = page.getByRole("combobox", { name: zh ? "服务账号" : "Service account", exact: true });
        const issue = page.getByRole("button", { name: zh ? "签发令牌" : "Issue token", exact: true });
        const disable = page.getByRole("button", { name: zh ? "禁用账号" : "Disable account", exact: true });
        const enabledLabel = zh ? "已启用" : "Enabled";
        const disabledLabel = zh ? "已禁用" : "Disabled";
        const selection = picker.locator("..").locator(".vq-option-summary");
        await expect(picker).toHaveValue(`${account.name} ${enabledLabel}`);
        await expect(selection.locator('[data-tone="success"]')).toHaveText(enabledLabel);
        await expect(issue).toBeVisible();
        const left = requirePresent(await picker.boundingBox());
        const middle = requirePresent(await issue.boundingBox());
        const right = requirePresent(await disable.boundingBox());
        expect(left.x + left.width).toBeLessThan(middle.x);
        expect(middle.x + middle.width).toBeLessThan(right.x);
        expect(left.y + left.height / 2).toBeCloseTo(middle.y + middle.height / 2, 0);
        expect(middle.y).toBeCloseTo(right.y, 0);
        await picker.click();
        const options = page.getByRole("listbox", { name: zh ? "服务账号" : "Service account", exact: true });
        const headers = options.locator(".vq-option-header > span");
        await expect(headers).toHaveText([zh ? "账号名称" : "Account name", zh ? "状态" : "Status", ""]);
        await expect(headers.last()).toHaveCSS("width", "50px");
        const active = options.getByRole("option", { name: `${account.name} ${enabledLabel}`, exact: true });
        await expect(active).toHaveAttribute("aria-selected", "true");
        await expect(active.locator(":scope > span")).toHaveText([account.name, enabledLabel]);
        await expect(active.locator('[data-tone="success"]')).toHaveText(enabledLabel);
        expect(
            await active
                .locator(":scope > span")
                .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().x)),
        ).toEqual(
            await headers.evaluateAll((cells) => cells.slice(0, 2).map((cell) => cell.getBoundingClientRect().x)),
        );
        const badge = options.getByRole("option", { name: /Previous service/ }).locator('[data-tone="neutral"]');
        await expect(badge).toHaveText(disabledLabel);
        expect(
            await badge.evaluate((el) => el.getBoundingClientRect().width <= (el.parentElement?.clientWidth ?? 0)),
        ).toBe(true);
        await picker.fill("Archived");
        await expect(page.getByRole("option", { name: /Archived service/ })).toBeVisible();
        expect(history.at(-1)).toContain(`/${account.id}/tokens`);
        await picker.press("ArrowDown");
        await picker.press("Enter");
        await expect(picker).toHaveValue(`${disabled.name} ${disabledLabel}`);
        await expect(selection.locator(".vq-option-name")).toHaveText(disabled.name);
        await expect(selection.locator('[data-tone="neutral"]')).toHaveText(disabledLabel);
        await expect.poll(() => history.at(-1)).toContain(`/${disabled.id}/tokens`);
        await expect(issue).toHaveCount(0);
        await expect(disable).toHaveCount(0);
        await picker.click();
        await active.click();
        await expect.poll(() => history.at(-1)).toContain(`/${account.id}/tokens`);
        await expect(issue).toBeVisible();
        await expect(disable).toBeVisible();
        expect(writes).toEqual([]);
    });

for (const locale of ["en", "zh"])
    test(`device page starts with registered devices and approval is a short dialog (${locale})`, async ({ page }) => {
        const writes = await isolatedApi(page, "OWNER", locale);
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.addInitScript(
            (language) => localStorage.setItem("veriq.theme", language === "zh" ? "dark" : "light"),
            locale,
        );
        await page.goto("/runtimes");
        await expect(
            page.getByRole("tab", { name: locale === "en" ? "Registered devices" : "已登记设备", exact: true }),
        ).toHaveAttribute("aria-selected", "true");
        await expect(
            page.getByRole("textbox", { name: locale === "en" ? "Approval code" : "设备审批码", exact: true }),
        ).toHaveCount(0);
        const approvalName = locale === "en" ? "New device approval" : "新增设备审批";
        await expect(page.getByRole("tab", { name: approvalName, exact: true })).toHaveCount(0);
        const entry = page.getByRole("button", { name: approvalName, exact: true });
        await expect(entry).toHaveClass(/vq-btn-primary/);
        await expect(entry.locator("svg")).toBeVisible();
        await page.screenshot({ path: test.info().outputPath(`device-list-${locale}.png`) });
        await entry.press("Enter");
        const dialog = page.getByRole("dialog", {
            name: locale === "en" ? "Approve a device" : "审批设备",
            exact: true,
        });
        await page.screenshot({ path: test.info().outputPath(`approval-${locale}.png`) });
        const code = dialog.getByRole("textbox", {
            name: locale === "en" ? "Approval code" : "设备审批码",
            exact: true,
        });
        const inspect = dialog.getByRole("button", {
            name: locale === "en" ? "Inspect device" : "检查设备",
            exact: true,
        });
        await expect(code).not.toBeFocused();
        await inspect.click();
        await expect(code).toHaveAttribute("aria-invalid", "true");
        expect(writes).toEqual([]);
        await code.focus();
        await expect(code).not.toHaveAttribute("aria-invalid");
        await code.fill("ABCDEFGHJKLM");
        await inspect.click();
        await expect(page.getByRole("dialog").filter({ hasText: "Synthetic approval failure" })).toBeVisible();
        await page.getByRole("button", { name: locale === "en" ? "OK" : "确定", exact: true }).click();
        await expect(code).toHaveValue("ABCDEFGHJKLM");
        expect(writes).toEqual([{ path: "/runtime/enrollments/inspect", body: { userCode: "ABCDEFGHJKLM" } }]);
        await dialog.getByRole("button", { name: locale === "en" ? "Close" : "关闭", exact: true }).click();
        await expect(entry).toBeFocused();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
        const viewDetails = page.getByRole("button", {
            name: locale === "en" ? "View device details" : "查看设备详情",
            exact: true,
        });
        await viewDetails.press("Enter");
        const detail = page.getByRole("dialog", { name: runtime.name, exact: true });
        await expect(detail).toHaveAttribute("data-vq-dialog", "sheet");
        await expect(detail).toHaveCSS("width", "425px");
        await expect(detail.locator(".vq-sheet-resizer")).toBeVisible();
        await expect(detail).toBeFocused();
        await expect(detail.getByRole("spinbutton")).toHaveValue("2");
        await detail.getByRole("button", { name: locale === "en" ? "Refresh" : "刷新", exact: true }).click();
        await expect(detail.getByRole("spinbutton")).toBeEnabled();
        await expect(detail.getByRole("spinbutton")).toHaveValue("2");
        await detail.press("Escape");
        await expect(viewDetails).toBeFocused();
        await page.getByRole("button", { name: locale === "en" ? "Help" : "帮助", exact: true }).click();
        const guide = page.getByRole("dialog");
        const helpTitle = { name: locale === "en" ? "Execution devices" : "执行设备", exact: true };
        await expect(guide.frameLocator("iframe").getByRole("heading", helpTitle)).toBeVisible();
        const opened = page.waitForEvent("popup");
        await guide
            .getByRole("link", { name: locale === "en" ? "View all guides" : "查看全部指南", exact: true })
            .click();
        const index = await opened;
        await expect(index.frameLocator("#guide-frame").getByRole("heading", helpTitle)).toBeVisible();
        await index.close();
    });

test("viewer has a list without creation and approval controls", async ({ page }) => {
    await isolatedApi(page, "VIEWER");
    await page.goto("/execution-plans");
    await expect(page.getByRole("table", { name: "Plan list", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Create plan", exact: true })).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Service accounts", exact: true })).toHaveCount(0);
    await page.goto("/runtimes");
    await expect(page.getByRole("table", { name: "Registered devices", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "New device approval", exact: true })).toHaveCount(0);
});

test("registered device access settings open in a centered dialog and return focus to the device", async ({ page }) => {
    const writes = await isolatedApi(page);
    await page.goto("/runtimes");
    await expect(page.getByRole("row", { name: new RegExp(runtime.name) })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save sharing", exact: true })).toHaveCount(0);
    const manage = page.getByRole("button", { name: "Device sharing", exact: true });
    await manage.click();
    const dialog = page.getByRole("dialog", { name: "Device sharing", exact: true });
    await expect(dialog).toHaveAttribute("data-vq-dialog", "center");
    await expect(dialog).toBeFocused();
    const offset = await dialog.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return Math.hypot(
            rect.left + rect.width / 2 - window.innerWidth / 2,
            rect.top + rect.height / 2 - window.innerHeight / 2,
        );
    });
    expect(offset).toBeLessThan(1);
    await expect(dialog.getByRole("button", { name: "Save sharing", exact: true })).toBeVisible();
    const sharing = dialog.getByRole("radio", { name: "Share with the Workspace", exact: true });
    await expect(sharing).not.toBeFocused();
    await sharing.check();
    await sharing.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(manage).toBeFocused();
    await manage.click();
    await expect(dialog.getByRole("radio", { name: "Share with the Workspace", exact: true })).not.toBeChecked();
    const revoke = dialog.getByRole("button", { name: "Revoke device", exact: true });
    await revoke.click();
    const confirmation = page.getByRole("dialog", { name: "Revoke device", exact: true });
    await expect(confirmation).toContainText("can no longer authenticate");
    await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(revoke).toBeFocused();
    expect(writes).toEqual([]);
});

test("registered device table keeps its columns and resets the backend query", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(() => localStorage.setItem("veriq.time-zone.user-isolated", "Asia/Shanghai"));
    const gate = Promise.withResolvers<void>();
    const requests: URLSearchParams[] = [];
    await isolatedApi(page, "VIEWER", "en", undefined, undefined, async (path, params) => {
        if (!path.endsWith("/devices")) return;
        requests.push(params);
        if (params.has("q")) await gate.promise;
        const items = params.has("q")
            ? []
            : [{ ...runtime, runtimeId: runtime.id, engineId: runtime.capabilities.engineVersion, online: false }];
        return { items, page: 1, size: 25, total: items.length, totalPages: Number(!!items.length) };
    });
    await page.goto("/runtimes", { waitUntil: "domcontentloaded" });
    const table = page.getByRole("table", { name: "Registered devices" });
    const rowHeight = () =>
        table
            .locator("tbody tr")
            .first()
            .evaluate((row) => row.getBoundingClientRect().height);
    await expect(table.getByText(runtime.name)).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "Sharing" })).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "Last seen" })).toBeVisible();
    await expect(table.locator("time")).toHaveAttribute("datetime", runtime.lastSeenAt);
    await expect(table.locator("time")).toHaveText("2026-07-01 14:30:00");
    const loadedHeight = await rowHeight();
    const search = page.getByRole("searchbox", { name: "Search devices" });
    await search.fill("missing");
    try {
        await expect(table.getByRole("columnheader", { name: "Name" })).toBeVisible();
        const spinner = table.getByRole("status", { name: "Loading devices…" });
        await expect(spinner.locator("svg")).toBeVisible();
        await expect(spinner).toHaveText("");
        expect(Math.abs((await rowHeight()) - loadedHeight)).toBeLessThanOrEqual(1);
    } finally {
        gate.resolve();
    }
    await expect(table.getByText("No data")).toBeVisible();
    expect(requests.at(-1)?.get("q")).toBe("missing");
    expect(await rowHeight()).toBe(loadedHeight);
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(table.getByText(runtime.name)).toBeVisible();
    const cells = table.locator("tbody tr").first().getByRole("cell");
    await expect(cells.nth(0)).toHaveText("1");
    await expect(cells.nth(1)).toHaveText(runtime.name);
    const details = table.getByRole("button", { name: "View device details" });
    await expect(table.getByRole("button", { name: "Device sharing" })).toHaveCount(0);
    await details.click();
    const dialog = page.getByRole("dialog", { name: runtime.name });
    await expect(dialog).toHaveAttribute("data-vq-dialog", "sheet");
    await expect(dialog).toBeFocused();
    await expect(dialog.getByRole("rowheader", { name: "Status:" })).toBeVisible();
    await expect(dialog.getByText(runtime.id, { exact: true })).toHaveCSS("font-weight", "400");
    await expect(dialog.getByRole("columnheader")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(details).toBeFocused();
    const movement = await table.evaluate((element) => {
        const frame = element.parentElement;
        const [first, second, middle, ...others] = element.querySelectorAll("thead th");
        const last = others.at(-1);
        if (!(frame && first && second && middle && last)) throw new Error("Missing scroll frame or table headings");
        frame.style.maxInlineSize = "32rem";
        frame.scrollLeft = 0;
        const left = (cell: Element) => cell.getBoundingClientRect().left;
        const before = [left(first), left(second), left(middle), left(last)];
        frame.scrollLeft = frame.scrollWidth;
        return [first, second, middle, last].map((cell, index) => left(cell) - before[index]);
    });
    expect(movement[0]).toBeCloseTo(0, 0);
    expect(movement[1]).toBeCloseTo(0, 0);
    expect(movement[2]).toBeLessThan(0);
    expect(movement[3]).toBeCloseTo(0, 0);
});

test("device status exclusion and search use the same backend page and All resets both", async ({ page }) => {
    const requests: URLSearchParams[] = [];
    await isolatedApi(page, "VIEWER", "en", undefined, undefined, async (path, params) => {
        if (!path.endsWith("/devices")) return;
        requests.push(params);
        const items = params.get("excludeStatus") === "OFFLINE" ? [] : [runtime];
        const number = Number(params.get("page"));
        return { items, page: number, size: 10, total: items.length ? 11 : 0, totalPages: items.length ? 2 : 0 };
    });
    await page.goto("/runtimes");
    const table = page.getByRole("table", { name: "Registered devices" });
    await expect(table.getByText(runtime.name)).toBeVisible();
    const search = page.getByRole("searchbox", { name: "Search devices" });
    await search.fill("Synthetic");
    await expect.poll(() => requests.at(-1)?.get("q")).toBe("Synthetic");
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect.poll(() => requests.at(-1)?.get("page")).toBe("2");
    const filter = page.getByRole("button", { name: "Filter", exact: true });
    await filter.press("Enter");
    await page.getByRole("menuitem", { name: "Exclude device status", exact: true }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "Offline", exact: true }).click();
    await expect(page.getByRole("menuitemradio", { name: "Offline", exact: true })).toBeChecked();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(filter).toBeFocused();
    await expect(table.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    expect(Object.fromEntries(requirePresent(requests.at(-1)))).toEqual({
        page: "1",
        size: "10",
        q: "Synthetic",
        includeRevoked: "true",
        excludeStatus: "OFFLINE",
    });
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(table.getByText(runtime.name)).toBeVisible();
    expect(Object.fromEntries(requirePresent(requests.at(-1)))).toEqual({
        page: "1",
        size: "10",
        includeRevoked: "true",
    });
});

test("archived workspaces keep both device and account tables read-only", async ({ page }) => {
    const writes = await isolatedApi(page, "OWNER", "en", undefined, undefined, undefined, true);
    await page.goto("/runtimes");
    await expect(page.getByRole("button", { name: "View device details", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Device sharing", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "New device approval", exact: true })).toHaveCount(0);
    const deviceTab = page.getByRole("tab", { name: "Registered devices", exact: true });
    const accountTab = page.getByRole("tab", { name: "Deployment service accounts", exact: true });
    await deviceTab.press("ArrowRight");
    await expect(accountTab).toBeFocused();
    await accountTab.press("Enter");
    await expect(page.getByRole("table", { name: "Deployment service accounts", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Create service account", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Issue enrollment token", exact: true })).toHaveCount(0);
    expect(writes).toEqual([]);
});

test("reports reset search and outcome through the backend", async ({ page }) => {
    const requests: URLSearchParams[] = [];
    await isolatedApi(page, "OWNER", "en", undefined, undefined, async (path, params) => {
        if (!path.endsWith("/runs")) return;
        requests.push(params);
        return { items: [], page: 1, size: 25, total: 0, totalPages: 0 };
    });
    await page.goto("/reports");
    const search = page.getByRole("searchbox", { name: "Search run history" });
    await search.fill("missing");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Filter reports" });
    await dialog.getByRole("combobox", { name: "Archive status" }).click();
    await page.getByRole("option", { name: "Unarchived", exact: true }).click();
    await dialog.getByRole("combobox", { name: "Outcome" }).click();
    await dialog.getByRole("option", { name: "Passed", exact: true }).click();
    await dialog.getByRole("combobox", { name: "Outcome" }).press("Escape");
    await dialog.getByRole("button", { name: "Apply filters" }).click();
    await expect
        .poll(() =>
            requests.some(
                (params) =>
                    params.get("archived") === "false" &&
                    params.get("outcomes") === "PASSED" &&
                    params.get("q") === "missing",
            ),
        )
        .toBe(true);
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect.poll(() => requests.at(-1)?.has("archived")).toBe(false);
    await expect(page.getByRole("table", { name: "Run history" }).getByText("No data")).toBeVisible();
});

test("token issuance blocks closing while pending and delivers the secret once after acknowledgment", async ({
    page,
}) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const writes = await isolatedApi(page, "OWNER", "en", gate);
    await page.goto("/execution-plans");
    await page.getByRole("tab", { name: "Service accounts", exact: true }).click();
    await page.getByRole("button", { name: "Manage service tokens", exact: true }).click();
    await page.getByRole("button", { name: "Issue token", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Issue token", exact: true });
    await form.getByRole("checkbox", { name: plan.name, exact: true }).check();
    await form.getByRole("button", { name: "Issue token", exact: true }).click();
    const pending = page.getByRole("dialog", { name: "Operation feedback", exact: true });
    await expect(pending).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(pending).toBeVisible();
    await expect(page.getByRole("textbox", { name: "One-time token" })).toHaveCount(0);
    release();
    const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    await expect(result).toContainText("Service token issued");
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(result).toHaveCount(0);
    await expect(form).toHaveCount(0);
    const delivery = page.getByRole("dialog", { name: "One-time token", exact: true });
    const token = delivery.getByRole("textbox", { name: "One-time token" });
    await expect(token).toHaveValue("isolated-secret-value");
    await expect(token).toHaveJSProperty("readOnly", true);
    await delivery.getByRole("button", { name: "Dismiss token", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "One-time token" })).toHaveCount(0);
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("isolated-secret-value");
    expect(writes).toEqual([
        {
            path: `/workspaces/${workspaceId}/service-accounts/${account.id}/tokens`,
            body: { purpose: "EXECUTION", operations: ["trigger", "read", "cancel"], planIds: [plan.id] },
        },
    ]);
});

test("deployment account creation is a dialog and rejection preserves its draft", async ({ page }) => {
    const writes = await isolatedApi(page);
    await page.goto("/runtimes");
    await page.getByRole("tab", { name: "Deployment service accounts", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Create service account", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Create service account", exact: true });
    const input = dialog.getByRole("textbox", { name: "Name", exact: true });
    const submit = dialog.getByRole("button", { name: "Create service account", exact: true });
    await input.fill("   ");
    await submit.click();
    await expect(input).toHaveAttribute("aria-invalid", "true");
    expect(writes).toEqual([]);
    await input.focus();
    await expect(input).not.toHaveAttribute("aria-invalid");
    await input.fill("Retained deployment account");
    await input.press("Enter");
    const result = page.getByRole("dialog", { name: "Operation failed", exact: true });
    await expect(result).toContainText("Synthetic account failure");
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(result).toHaveCount(0);
    await expect(dialog.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("Retained deployment account");
});

test("deployment enrollment token uses progress and acknowledged one-time delivery", async ({ page }) => {
    await isolatedApi(page);
    await page.goto("/runtimes");
    await page.getByRole("tab", { name: "Deployment service accounts", exact: true }).click();
    const issue = page.getByRole("button", { name: "Issue enrollment token", exact: true });
    await issue.click();
    const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    await expect(result).toContainText("Enrollment token issued");
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(result).toHaveCount(0);
    const delivery = page.getByRole("dialog", { name: "Enrollment token issued", exact: true });
    await expect(delivery.getByRole("textbox", { name: "One-time enrollment token", exact: true })).toHaveValue(
        "isolated-secret-value",
    );
    await expect(delivery.getByRole("button")).toHaveCount(2);
    await expect(delivery.getByRole("button", { name: "Copy", exact: true })).toBeEnabled();
    await delivery.getByRole("button", { name: "Close", exact: true }).click();
    await expect(delivery).toHaveCount(0);
    await expect(issue).toBeFocused();
});

test("workspace administrators can inspect credential approval for devices shared with selected members", async ({
    page,
}) => {
    await isolatedApi(page, "OWNER", "en", undefined, { canManage: false, sharedWithUserIds: ["user-isolated"] });
    await page.goto("/runtimes");
    await page.getByRole("button", { name: "Workspace credential delivery", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Workspace credential delivery", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Save credential delivery", exact: true })).toBeDisabled();
});

test("plan and account confirmations return to the opener without submitting", async ({ page }) => {
    const writes = await isolatedApi(page);
    await page.goto("/execution-plans");
    const cancel = async (name: string) => {
        const opener = page.getByRole("button", { name, exact: true }).first();
        await opener.click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        await expect(dialog).toHaveAccessibleName(/.+/);
        await page.keyboard.press("Escape");
        await expect(opener).toBeFocused();
    };
    await cancel("Archive");
    await page.getByRole("tab", { name: "Service tokens", exact: true }).click();
    await cancel("Disable account");
    await page.goto("/runtimes");
    await page.getByRole("tab", { name: "Deployment service accounts", exact: true }).click();
    await cancel("Disable service account");
    expect(writes).toEqual([]);
});

test("execution file defaults and local replacements open separate previews without triggering a run", async ({
    page,
}) => {
    const writes = await isolatedApi(page);
    const versionId = "00000000-0000-4000-8000-000000000023";
    await page.route("**/execution-plans/*/step-files", (route) =>
        route.fulfill({
            json: { revision: plan.revision, files: { [versionId]: { versionId, name: "default.txt" } } },
        }),
    );
    await page.route("**/attachment-library/*/content", (route) =>
        route.fulfill({ contentType: "text/plain", body: "Example default" }),
    );
    await page.goto("/execution-plans");
    await page.getByRole("button", { name: "Trigger", exact: true }).click();
    const files = page.getByRole("dialog").first();
    await expect(files).toContainText("default.txt");
    const preview = async (text: string) => {
        await files.getByRole("button", { name: "Attachment preview" }).last().click();
        await expect(page.getByRole("dialog").last()).toContainText(text);
        await page.keyboard.press("Escape");
        await expect(files).toBeVisible();
    };
    await preview("Example default");
    const library = files.getByRole("button", { name: "Select from library" });
    await library.click();
    await expect(page.getByRole("dialog", { name: "Select from library" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(library).toBeFocused();
    await files
        .locator("input[type=file]")
        .first()
        .setInputFiles({ name: "replacement.txt", mimeType: "text/plain", buffer: Buffer.from("Example replacement") });
    await preview("Example replacement");
    await page.keyboard.press("Escape");
    await expect(files).toBeHidden();
    expect(writes).toEqual([]);
});
