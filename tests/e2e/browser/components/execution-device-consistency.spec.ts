import { identityFixture } from "../support/control-session";
import { expectTableTooltipByTab } from "../support/console-controls";
/**
 * The execution plan and device pages use real routes, production components, and a fully intercepted HTTP
 * boundary; any undeclared write fails, avoiding contact with manual acceptance data.
 */
import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { expect, test, type Page } from "../../support/interactive-test";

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
    access?: { permissions: string[]; systemAdmin: boolean },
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
        const workspace = {
            workspaceId,
            name: "Synthetic workspace",
            role,
            archived,
            permissions: access?.permissions,
        };
        const user = {
            id: "user-isolated",
            email: "isolated@example.test",
            displayName: "Synthetic owner",
            systemAdmin: access?.systemAdmin ?? false,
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

test("cancellation keeps keyboard focus in the receipt after the cancel button disappears", async ({ page }) => {
    await isolatedApi(page);
    const runId = "00000000-0000-4000-8000-000000000082";
    let finished = false;
    await page.route(`**/execution-plans/${plan.id}/trigger`, (route) =>
        route.fulfill({ json: { runId, decision: "ENQUEUED" } }),
    );
    await page.route(`**/runs/${runId}`, (route) =>
        route.fulfill({ json: { id: runId, state: finished ? "FINISHED" : "RUNNING", source: "CONNECTED_LOCAL" } }),
    );
    await page.route(`**/runs/${runId}/cancel`, (route) => {
        finished = true;
        return route.fulfill({ json: {} });
    });
    await page.goto("/execution-plans");
    await page.getByRole("button", { name: "Trigger", exact: true }).click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    const receipt = page.getByRole("dialog", { name: "Trigger status" });
    await receipt.getByRole("button", { name: "Cancel Run" }).click();
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(receipt.getByRole("button", { name: "Cancel Run" })).toHaveCount(0);
    await expect(receipt.getByRole("link", { name: "Run report" })).toBeFocused();
});

test("matrix preview retries the same revision without leaving the dialog or triggering a run", async ({ page }) => {
    const writes = await isolatedApi(page);
    const reads: string[] = [];
    await page.route("**/matrix-preview?*", async (route) => {
        reads.push(route.request().url());
        if (reads.length === 1) {
            return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "UNAVAILABLE" } });
        }
        const variant = {
            suiteEntryIndex: 0,
            caseVersionId: "case-version",
            datasetVersionId: null,
            rowKey: null,
            roleKey: "reader",
            browser: "chromium",
            compatibleRuntimeIds: [runtime.id],
        };
        return route.fulfill({ json: { items: [variant], page: 1, size: 10, total: 1, totalPages: 1 } });
    });
    await page.goto("/execution-plans");
    const label = { name: "Preview execution matrix", exact: true };
    const opener = page.getByRole("button", label);
    await opener.press("Enter");
    const dialog = page.getByRole("dialog", label);
    await expect(dialog.getByRole("alert")).toContainText("Could not load the execution matrix");
    const rowHeight = () =>
        dialog
            .locator("tbody tr")
            .first()
            .evaluate((row) => row.getBoundingClientRect().height);
    const errorHeight = await rowHeight();
    await dialog.getByRole("button", { name: "Retry" }).press("Enter");
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(dialog.getByRole("table")).toContainText(runtime.name);
    expect(Math.abs((await rowHeight()) - errorHeight)).toBeLessThanOrEqual(1);
    expect(reads).toHaveLength(2);
    expect(reads[1]).toBe(reads[0]);
    expect(new URL(reads[0]).searchParams.get("revision")).toBe(String(plan.revision));
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
    expect(writes).toEqual([]);
});

test("execution plan overlap feedback uses the console language", async ({ page }) => {
    await isolatedApi(page, "OWNER", "zh");
    await page.goto("/execution-plans");
    await page.getByRole("button", { name: "触发", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "操作失败", exact: true })).toContainText("此计划已有运行尚未结束");
});

for (const [tokens, locale] of [
    [false, "en"],
    [true, "en"],
    [false, "zh"],
    [true, "zh"],
] as const) {
    const zh = locale === "zh";
    const name = tokens ? "Service tokens" : "Service accounts";
    test(`${name} keeps headers and search through a failed read and keyboard retry${zh ? " (zh dark)" : ""}`, async ({
        page,
    }) => {
        const tab = zh ? (tokens ? "服务令牌" : "服务账号") : name;
        const retry = zh ? "重试" : "Retry";
        const writes = await isolatedApi(page, "OWNER", locale);
        const theme = zh ? "dark" : "light";
        await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), theme);
        const path = `/api/v1/workspaces/${workspaceId}/service-accounts${tokens ? `/${account.id}/tokens` : ""}`;
        const reads: string[] = [];
        const resume = Promise.withResolvers<void>();
        const item = tokens
            ? {
                  id: "f22f3f20-1adb-455c-a768-3bdeee441c12",
                  purpose: "EXECUTION",
                  expiresAt: "2027-01-01T00:00:00Z",
                  operations: [],
                  planIds: [],
                  revoked: false,
                  consumed: false,
              }
            : account;
        const term = tokens ? item.id : "Synthetic";
        await page.route(
            (url) => url.pathname === path && url.searchParams.get("q") === term,
            async (route) => {
                expect(route.request().method()).toBe("GET");
                reads.push(route.request().url());
                if (reads.length === 1)
                    return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "List unavailable" } });
                await resume.promise;
                return route.fulfill({ json: { items: [item], page: 1, size: 10, total: 1, totalPages: 1 } });
            },
        );
        await page.goto("/execution-plans");
        await page.getByRole("tab", { name: tab, exact: true }).click();
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        const panel = page.getByRole("tabpanel", { name: tab, exact: true });
        const table = panel.getByRole("table", { name: tab, exact: true });
        const search = panel.getByRole("searchbox", { name: zh ? `搜索${tab}` : `Search ${tab.toLowerCase()}` });
        const count = tokens ? 8 : 9;
        const state = table.getByRole("cell");
        await expect(table.getByRole("columnheader")).toHaveCount(count);
        await search.fill(term);
        try {
            await expect(panel.getByRole("button", { name: retry, exact: true })).toBeVisible();
            await expect(table.getByRole("columnheader")).toHaveCount(count);
            await expect(state).toHaveAttribute("colspan", String(count));
            await expect(state.getByRole("alert")).toContainText("List unavailable");
            await expect(panel.getByRole("button", { name: zh ? "下载" : "Download", exact: true })).toBeDisabled();
            await expect(panel.getByRole("button", { name: zh ? "筛选" : "Filter", exact: true })).toBeVisible();
            await expect(search).toHaveValue(term);
            await state.getByRole("button", { name: retry, exact: true }).press("Enter");
            await expect(search).toBeFocused();
            await expect(state.getByRole("status")).toBeVisible();
            await expect(state).toHaveCSS("height", "48px");
            await expect(state).toHaveAttribute("colspan", String(count));
        } finally {
            resume.resolve();
        }
        await expect(table.locator("tbody tr")).toContainText(tokens ? item.id.slice(-12) : term);
        await expect(search).toBeFocused();
        await expect(search).toHaveValue(term);
        expect(reads).toHaveLength(2);
        expect(reads[1]).toBe(reads[0]);
        expect(writes).toEqual([]);
    });
}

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
    await expect(create).toBeFocused();
    await create.press("Enter");
    const name = dialog.getByRole("textbox", { name: "Service account name", exact: true });
    await expect(name).toHaveValue("Retained account input");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
    await expect(create).toBeFocused();
    await create.press("Enter");
    await expect(name).toHaveValue("");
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
        const current = { ...account, workspaceId };
        const writes = await isolatedApi(page, "OWNER", locale, undefined, undefined, async (path, params) => {
            if (path.endsWith("/tokens")) history.push(path);
            if (!path.endsWith("/service-accounts")) return;
            const match = params.get("q") === "Archived" || params.get("id") === disabled.id;
            const items = match
                ? [disabled]
                : [current, { ...disabled, id: "previous", name: "Previous service ".repeat(9) }];
            return { items, page: 1, size: 100, total: items.length, totalPages: 1 };
        });
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), zh ? "dark" : "light");
        await page.setViewportSize({ width: 1280, height: 800 });
        const initial = Promise.withResolvers<void>();
        await page.route(
            "**/service-accounts?*",
            async (route) => {
                await initial.promise;
                await route.fulfill({
                    status: 503,
                    json: { code: "UNAVAILABLE", message: "Account list unavailable" },
                });
            },
            { times: 1 },
        );
        await page.goto("/execution-plans");
        await page.getByRole("tab", { name: zh ? "服务令牌" : "Service tokens", exact: true }).click();
        const toolbar = page.locator(".vq-plan-token-toolbar");
        await expect(toolbar).toHaveRole("group");
        await expect(toolbar).toHaveAccessibleName(zh ? "服务令牌" : "Service tokens");
        try {
            await expect(toolbar.getByRole("status")).toBeVisible();
        } finally {
            initial.resolve();
        }
        await expect(toolbar.getByRole("alert")).toContainText("Account list unavailable");
        await toolbar.getByRole("button", { name: zh ? "重试" : "Retry", exact: true }).press("Enter");
        const picker = page.getByRole("combobox", { name: zh ? "服务账号" : "Service account", exact: true });
        const issue = page.getByRole("button", { name: zh ? "签发令牌" : "Issue token", exact: true });
        const disable = page.getByRole("button", { name: zh ? "禁用账号" : "Disable account", exact: true });
        const enabledLabel = zh ? "已启用" : "Enabled";
        const disabledLabel = zh ? "已禁用" : "Disabled";
        const selection = picker.locator("..").locator(".vq-option-summary");
        await expect(picker).toHaveValue(`${account.name} ${enabledLabel}`);
        await expect(toolbar).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(picker).toBeFocused();
        await expect(selection.locator('[data-tone="success"]')).toHaveText(enabledLabel);
        await expect(issue).toBeVisible();
        const left = requirePresent(await toolbar.locator(".vq-workspace-picker").boundingBox());
        const middle = requirePresent(await issue.boundingBox());
        const right = requirePresent(await disable.boundingBox());
        expect([left.height, middle.height, right.height]).toEqual([36, 36, 36]);
        await expect(toolbar).toHaveCSS("height", "36px");
        expect(await toolbar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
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
        const confirmation = page.getByRole("dialog", {
            name: zh ? "禁用此服务账号？" : "Disable this service account?",
            exact: true,
        });
        await disable.press("Enter");
        await expect(confirmation).toContainText(
            zh ? "此账号名下的设备将无法再认证" : "Devices under this account will no longer authenticate",
        );
        await confirmation.getByRole("button", { name: zh ? "取消" : "Cancel", exact: true }).click();
        await expect(confirmation).toBeHidden();
        await expect(disable).toBeFocused();
        await expect(picker).toHaveValue(`${account.name} ${enabledLabel}`);
        await expect(issue).toBeEnabled();
        expect(writes).toEqual([]);

        const path = `/workspaces/${workspaceId}/service-accounts/${account.id}/disable`;
        await page.route(`**/api/v1${path}`, (route) => {
            const request = route.request();
            expect(request.method()).toBe("POST");
            writes.push({ path, body: request.postDataJSON() });
            if (writes.length === 1)
                return route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Account changed" } });
            current.disabled = true;
            return route.fulfill({ json: { data: current, requestId: crypto.randomUUID() } });
        });
        const confirm = confirmation.getByRole("button", { name: zh ? "确认" : "Confirm", exact: true });
        await disable.press("Enter");
        await confirm.press("Enter");
        const failure = page.getByRole("dialog", { name: zh ? "操作失败" : "Operation failed" });
        await expect(failure).toContainText("Account changed");
        await failure.getByRole("button", { name: zh ? "确定" : "OK", exact: true }).press("Enter");
        await expect(disable).toBeFocused();
        await expect(picker).toHaveValue(`${account.name} ${enabledLabel}`);
        await expect(issue).toBeEnabled();
        expect(writes).toEqual([{ path, body: {} }]);
        await disable.press("Enter");
        await confirm.click();
        const success = page.getByRole("dialog", { name: zh ? "操作成功" : "Operation succeeded" });
        await expect(success).toContainText(zh ? "服务账号已禁用" : "Service account disabled");
        await success.getByRole("button", { name: zh ? "确定" : "OK", exact: true }).press("Enter");
        await expect(picker).toHaveValue(`${account.name} ${disabledLabel}`);
        await expect(toolbar).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(picker).toBeFocused();
        await expect(selection.locator('[data-tone="neutral"]')).toHaveText(disabledLabel);
        await expect(disable).toHaveCount(0);
        await expect(issue).toHaveCount(0);
        expect(writes).toEqual([
            { path, body: {} },
            { path, body: {} },
        ]);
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
        await expect(code).toBeFocused();
        expect(writes).toEqual([]);
        await page.keyboard.press("Tab");
        await page.keyboard.press("Shift+Tab");
        await expect(code).toBeFocused();
        await expect(code).not.toHaveAttribute("aria-invalid");
        await code.fill("ABC");
        await inspect.click();
        await expect(code).toHaveAttribute("aria-invalid", "true");
        await code.fill("ABCDEFGHJKLM");
        await expect(code).not.toHaveAttribute("aria-invalid");
        expect(writes).toEqual([]);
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

test("device details recover browser mode without losing an unsaved concurrency quota", async ({ page }) => {
    const writes = await isolatedApi(page);
    let available = false;
    await page.route("**/devices/*/browser", (route) => {
        expect(route.request().method()).toBe("GET");
        if (!available) return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "UNAVAILABLE" } });
        return route.fulfill({ json: { health: "READY", headless: true, headedAvailable: true, revision: 1 } });
    });
    await page.goto("/runtimes");
    const opener = page.getByRole("button", { name: "View device details", exact: true });
    await opener.press("Enter");
    const sheet = page.getByRole("dialog", { name: runtime.name, exact: true });
    const quota = sheet.getByRole("spinbutton");
    await quota.fill("4");
    const headless = sheet.getByRole("radio", { name: "Headless" });
    await expect(headless).toBeDisabled();
    const retry = sheet.getByRole("alert").getByRole("button", { name: "Retry" });
    await expect(retry).toBeVisible();
    available = true;
    await retry.press("Enter");
    await expect(headless).toBeChecked();
    await expect(headless).toBeEnabled();
    await expect(quota).toHaveValue("4");
    await expect(sheet.getByRole("alert")).toHaveCount(0);
    await expect(sheet.getByRole("radiogroup", { name: /Browser mode/ })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(headless).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
    expect(writes).toEqual([]);
});

const deviceActions = [
    "New device approval",
    "Device sharing",
    "Revoke device",
    "Device trust",
    "Workspace credential delivery",
];
for (const sample of [
    { name: "execute only", permissions: ["execute"], owner: false, admin: false, visible: [] },
    { name: "environment only", permissions: ["manage_environment"], owner: false, admin: true, visible: [0, 2] },
    { name: "owner with edit", permissions: ["edit"], owner: true, admin: false, visible: [1] },
    { name: "admin with edit", permissions: ["edit"], owner: false, admin: true, visible: [3] },
    {
        name: "non-owner manager",
        permissions: ["edit", "manage_environment"],
        owner: false,
        admin: false,
        visible: [0, 2, 4],
    },
    {
        name: "owner and admin",
        permissions: ["edit", "execute", "manage_environment"],
        owner: true,
        admin: true,
        visible: [0, 1, 2, 3, 4],
    },
    { name: "archived", permissions: ["edit", "execute", "manage_environment"], owner: true, admin: true, visible: [] },
]) {
    test(`device capabilities follow separate grants · ${sample.name}`, async ({ page }) => {
        const writes = await isolatedApi(
            page,
            "EDITOR",
            "en",
            undefined,
            {
                canManage: sample.owner && sample.permissions.includes("edit"),
                ownerId: sample.owner ? "user-isolated" : "other",
                sharedWithWorkspace: true,
                trustStatus: "MANAGED",
            },
            undefined,
            sample.name === "archived",
            {
                permissions: ["view", ...sample.permissions],
                systemAdmin: sample.admin,
            },
        );
        await page.goto("/runtimes");
        await expect(page.getByRole("button", { name: "View device details" })).toBeVisible();
        for (const [index, name] of deviceActions.entries()) {
            await expect(page.getByRole("button", { name, exact: true })).toHaveCount(
                (sample.visible as number[]).includes(index) ? 1 : 0,
            );
        }
        expect(writes).toEqual([]);
    });
}

test("registered device access settings open in a centered dialog and return focus to the device", async ({ page }) => {
    const writes = await isolatedApi(page);
    await page.goto("/runtimes");
    await expect(page.getByRole("row", { name: new RegExp(runtime.name) })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save sharing", exact: true })).toHaveCount(0);
    const manage = page.getByRole("button", { name: "Device sharing", exact: true });
    await manage.click();
    const dialog = page.getByRole("dialog", { name: "Device sharing", exact: true });
    await expect(dialog).toHaveAttribute("data-vq-dialog", "center");
    await expect(dialog).toHaveAttribute("data-vq-dialog-size", "wide");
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
    await expect(dialog.getByRole("button", { name: "Save sharing" })).toBeDisabled();
    await page.keyboard.press("Escape");
    const revoke = page.getByRole("button", { name: "Revoke device", exact: true });
    await revoke.click();
    const confirmation = page.getByRole("dialog", { name: "Revoke device", exact: true });
    await expect(confirmation).toContainText("can no longer authenticate");
    await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(revoke).toBeFocused();
    expect(writes).toEqual([]);
});

test("browser mode feedback returns to the device controls on failure and success", async ({ page }) => {
    await isolatedApi(page);
    let headless = true;
    let rejected = false;
    const saved: unknown[] = [];
    await page.route("**/devices/*/quota", (route) => {
        const request = route.request();
        if (request.method() === "GET") return route.fulfill({ json: { quota: 2, revision: 1 } });
        expect(request.method()).toBe("PUT");
        saved.push(request.postDataJSON());
        return route.fulfill({ json: { quota: 8, revision: 2 } });
    });
    await page.route("**/devices/*/browser", (route) => {
        if (route.request().method() === "PUT") {
            if (!rejected) {
                rejected = true;
                return route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Device changed" } });
            }
            headless = false;
        }
        return route.fulfill({ json: { headless, health: "READY", headedAvailable: true, revision: 1 } });
    });
    await page.goto("/runtimes");
    await page.getByRole("button", { name: "View device details" }).click();
    const drawer = page.getByRole("dialog", { name: runtime.name });
    const choice = drawer.getByRole("radio", { name: "Windowed" });
    for (const result of ["Operation failed", "Operation succeeded"]) {
        await choice.click();
        const feedback = page.getByRole("dialog", { name: result });
        await feedback.getByRole("button", { name: "OK", exact: true }).press("Enter");
        await expect(choice).toBeFocused();
        await expect(choice).toBeChecked({ checked: !headless });
    }
    const quota = drawer.getByRole("spinbutton");
    for (const value of ["4", "8"]) {
        await quota.fill("9");
        await drawer.getByRole("button", { name: "Save", exact: true }).click();
        await expect(quota).toBeFocused();
        await expect(quota).toHaveAccessibleDescription(/1.*8/);
        await expect(quota).toHaveAttribute("aria-invalid", "true");
        await quota.fill(value);
        await expect(quota).not.toHaveAttribute("aria-invalid", "true");
        await expect(quota).not.toHaveAttribute("data-vq-native-invalid");
    }
    const save = drawer.getByRole("button", { name: "Save", exact: true });
    await save.press("Enter");
    const result = page.getByRole("dialog", { name: "Operation succeeded" });
    await expect(result).toContainText("Concurrency quota saved");
    await result.getByRole("button", { name: "OK", exact: true }).press("Enter");
    await expect(save).toBeDisabled();
    await expect(quota).toBeFocused();
    expect(saved).toEqual([{ quota: 8, expectedRevision: 1 }]);
});

test("device sharing keeps sorting above its dialog and returns removed grants to the matching checkbox", async ({
    page,
}) => {
    await isolatedApi(page);
    await page.route("**/members?*", (route) =>
        route.fulfill({
            json: {
                page: 1,
                size: 10,
                total: 1,
                totalPages: 1,
                items: [{ userId: "other", displayName: "Reviewer", email: "reviewer@example.test" }],
            },
        }),
    );
    await page.route("**/account/preferences", (route) => route.fulfill({ json: { sorts: {} } }));
    await page.goto("/runtimes");
    await page.getByRole("button", { name: "Device sharing" }).click();
    const dialog = page.getByRole("dialog", { name: "Device sharing" });
    const sort = dialog.getByRole("button", { name: "Sort", exact: true });
    await sort.click();
    const created = page.getByRole("menuitem", { name: "Created", exact: true });
    await created.hover();
    const ascending = page.getByRole("menuitemradio", { name: "Ascending" });
    const read = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname.endsWith("/members") && url.searchParams.get("sort") === "createdAt:asc";
    });
    await ascending.click();
    await read;
    await expect(ascending).toBeChecked();
    await page.keyboard.press("Escape");
    await expect(created).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(sort).toBeFocused();
    const share = dialog.getByRole("checkbox", { name: "Share with Reviewer", exact: true });
    const directory = dialog.getByRole("table");
    const headings = directory.getByRole("columnheader");
    await expect(headings.first().getByRole("checkbox")).toBeVisible();
    await expect(headings.nth(1)).toHaveText("#");
    await expect(directory.locator("tbody tr").first().getByRole("cell").nth(1)).toHaveText("1");
    for (const heading of [headings.first(), headings.nth(1), headings.nth(2), headings.last()]) {
        await expect(heading).toHaveCSS("position", "sticky");
    }
    const frame = dialog.locator(".vq-data-table:has(.vq-runtime-member-table)");
    await frame.evaluate((element) => (element.style.width = "425px"));
    const layout = await directory.evaluate((table) => {
        const viewport = table.parentElement;
        if (!viewport) throw new Error("Missing member table viewport");
        const read = () =>
            Array.from(table.querySelectorAll("thead tr, tbody tr"), (row) =>
                Array.from(row.children, (cell) => {
                    const { left, right, width } = cell.getBoundingClientRect();
                    return { left, right, width };
                }),
            );
        const before = read();
        viewport.scrollLeft = viewport.scrollWidth;
        return { before, after: read(), distance: viewport.scrollLeft };
    });
    for (const [index, row] of layout.before.entries()) {
        expect(row[3].left).toBeCloseTo(row[2].right, 0);
        expect(row[3].width / row[2].width).toBeCloseTo(254 / 160, 2);
        const shifted = layout.after[index];
        for (const fixed of [0, 1, 2, 4]) expect(shifted[fixed].left).toBeCloseTo(row[fixed].left, 0);
        expect(row[3].left - shifted[3].left).toBeCloseTo(layout.distance, 0);
    }
    expect(layout.distance).toBeGreaterThan(0);
    await frame.evaluate((element) => element.style.removeProperty("width"));
    await share.check();
    await dialog.getByRole("button", { name: "Remove Reviewer from sharing" }).press("Enter");
    await expect(share).not.toBeChecked();
    await expect(share).toBeFocused();
});

for (const locale of ["en", "zh"] as const) {
    const zh = locale === "zh";
    for (const [list, title, query, action] of [
        [
            "devices",
            zh ? "已登记设备" : "Registered devices",
            zh ? "搜索设备" : "Search devices",
            zh ? "设备共享" : "Device sharing",
        ],
        [
            "service-accounts",
            zh ? "部署服务账号" : "Deployment service accounts",
            zh ? "搜索部署账号" : "Search deployment accounts",
            zh ? "签发设备登记令牌" : "Issue enrollment token",
        ],
        [
            "execution-plans",
            zh ? "计划列表" : "Plan list",
            zh ? "搜索执行计划" : "Search execution plans",
            zh ? "查看计划" : "View plan",
        ],
        [
            "members",
            zh ? "允许使用此设备的成员" : "Members allowed to use this device",
            zh ? "搜索工作区成员" : "Search workspace members",
            zh ? "共享给 Synthetic 11" : "Share with Synthetic 11",
        ],
    ] as const) {
        test(`${list} discards stale actions on a failed page 2 refresh in ${locale}`, async ({ page }) => {
            const members = list === "members";
            const offPage = "22222222-2222-4222-8222-000000000001";
            const writes = await isolatedApi(page, "OWNER", locale, undefined, {
                sharedWithUserIds: members ? [offPage] : [],
            });
            const reads: string[] = [];
            const retry = Promise.withResolvers<void>();
            await page.route(`**/api/v1/workspaces/${workspaceId}/${list}?*`, async (route) => {
                const request = route.request();
                const params = new URL(request.url()).searchParams;
                expect(request.method()).toBe("GET");
                if (params.has("userIds")) {
                    expect(params.get("userIds")).toBe(offPage);
                    return route.fulfill({
                        json: {
                            items: [{ userId: offPage, displayName: "Saved grant", email: "saved@example.test" }],
                            page: 1,
                            size: 1,
                            total: 1,
                            totalPages: 1,
                        },
                    });
                }
                if (params.get("q") !== "Synthetic") return route.fallback();
                const current = Number(params.get("page"));
                const size = Number(params.get("size"));
                if (current === 2) reads.push(request.url());
                if (current === 2 && reads.length === 2)
                    return route.fulfill({
                        status: 503,
                        json: { code: "UNAVAILABLE", message: "Directory unavailable" },
                    });
                if (current === 2 && reads.length === 3) await retry.promise;
                const total = reads.length === 3 ? 12 : 21;
                const offset = (current - 1) * size;
                const items = Array.from({ length: Math.min(size, total - offset) }, (_, index) => {
                    const number = offset + index + 1;
                    const id = `row-${number}`;
                    const name = `Synthetic ${number}`;
                    if (members) return { userId: id, displayName: name, email: `member${number}@example.test` };
                    if (list === "service-accounts") return { ...account, id, name };
                    if (list === "execution-plans") return { ...plan, id, name };
                    return {
                        ...runtime,
                        id,
                        name,
                        runtimeId: id,
                        engineId: runtime.capabilities.engineVersion,
                        online: false,
                    };
                });
                return route.fulfill({
                    json: { items, page: current, size, total, totalPages: Math.ceil(total / size) },
                });
            });
            const theme = zh ? "dark" : "light";
            await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), theme);
            await page.goto(list === "execution-plans" ? "/execution-plans" : "/runtimes");
            await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
            if (list === "service-accounts") await page.getByRole("tab", { name: title }).click();
            if (members) await page.getByRole("button", { name: zh ? "设备共享" : "Device sharing" }).click();
            const table = page.getByRole("table", { name: title, exact: true });
            const search = page.getByRole("searchbox", { name: query });
            const control = table
                .getByRole("row")
                .filter({ hasText: "Synthetic 11" })
                .getByRole(members ? "checkbox" : "button", { name: action, exact: true });
            const saved = table.getByRole("checkbox", { name: zh ? "共享给 Saved grant" : "Share with Saved grant" });
            const navigation = page.getByRole("navigation", { name: title, exact: true });
            const pages = navigation.locator(".vq-page");
            const count = page.locator(".vq-data-table").filter({ has: table }).locator(".vq-data-table-count");
            await search.fill("Synthetic");
            await expect(pages).toHaveText(["1", "2", "3"]);
            await pages.nth(1).press("Enter");
            await expect.poll(() => reads.length).toBe(1);
            await expect(control).toBeEnabled();
            if (members) await expect(saved).toBeChecked();
            await expect(pages.nth(1)).toHaveAttribute("aria-current", "page");
            await expect(table.getByText("Synthetic 20", { exact: true })).toBeVisible();
            if (!members) await expect(count).toContainText("21");
            const columns = await table.getByRole("columnheader").count();
            await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
            try {
                await expect(page.getByRole("alert").filter({ hasText: "Directory unavailable" })).toBeVisible();
                await expect(control).toHaveCount(0);
                if (members) await expect(table.getByRole("columnheader").getByRole("checkbox")).toBeDisabled();
                await expect(table.getByRole("columnheader")).toHaveCount(columns);
                const state = table.getByRole("cell").filter({ has: page.getByRole("alert") });
                await expect(state).toHaveAttribute("colspan", String(columns));
                expect(await state.evaluate((cell) => cell.getBoundingClientRect().height)).toBeCloseTo(48, 0);
                if (members) {
                    await expect(navigation).toHaveCount(0);
                    await expect(saved).toHaveCount(0);
                } else {
                    await expect(count).toContainText(zh ? "共 0 条" : "of 0 entries");
                    await expect(pages).toHaveText(["1"]);
                    await expect(pages).toHaveAttribute("aria-current", "page");
                    await expect(navigation.locator("button:not(.vq-page):enabled")).toHaveCount(0);
                }
                await state.getByRole("button", { name: zh ? "重试" : "Retry" }).press("Enter");
                await expect(search).toBeFocused();
                await expect(search).toHaveValue("Synthetic");
                await expect.poll(() => reads.length).toBe(3);
                await expect(control).toHaveCount(0);
            } finally {
                retry.resolve();
            }
            await expect(control).toBeEnabled();
            if (members) await expect(saved).toBeChecked();
            await expect(search).toBeFocused();
            await expect(pages).toHaveText(["1", "2"]);
            await expect(pages.nth(1)).toHaveAttribute("aria-current", "page");
            await expect(table.getByText("Synthetic 12", { exact: true })).toBeVisible();
            await expect(table.getByText("Synthetic 20", { exact: true })).toHaveCount(0);
            if (!members) await expect(count).toContainText(zh ? "共 12 条" : "of 12 entries");
            expect(reads).toEqual([reads[0], reads[0], reads[0]]);
            expect(writes).toEqual([]);
        });
    }
}

test("an unsaved device sharing choice survives repeated read failures without a save receipt", async ({ page }) => {
    const writes = await isolatedApi(page, "OWNER", "zh");
    await page.addInitScript(() => localStorage.setItem("veriq.theme", "dark"));
    let reads = 0;
    await page.route("**/devices?*", (route) => {
        if (++reads === 1 || reads > 3) return route.fallback();
        return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Refresh failed " + reads } });
    });
    await page.goto("/runtimes");
    const sharing = page.getByRole("button", { name: "设备共享" });
    await sharing.click();
    const dialog = page.getByRole("dialog", { name: "设备共享" });
    const choice = dialog.getByRole("radio", { name: "共享给工作区", exact: true });
    await choice.check();
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    for (const count of [2, 3]) {
        await expect(dialog.getByRole("alert")).toContainText("Refresh failed " + count);
        await expect(choice).toHaveCount(0);
        await dialog.getByRole("button", { name: "重试" }).press("Enter");
    }
    await expect(choice).toBeChecked();
    await expect(dialog.locator(".vq-runtime-controls")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(sharing).toBeFocused();
    expect(reads).toBe(4);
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
    const columns = String(await table.getByRole("columnheader").count());
    const loadedHeight = await rowHeight();
    const search = page.getByRole("searchbox", { name: "Search devices" });
    await search.fill("missing");
    try {
        await expect(table.getByRole("columnheader", { name: "Name" })).toBeVisible();
        const spinner = table.getByRole("status", { name: "Loading devices…" });
        await expect(spinner.locator("svg")).toBeVisible();
        await expect(spinner).toHaveText("");
        await expect(table.getByRole("cell")).toHaveAttribute("colspan", columns);
        expect(Math.abs((await rowHeight()) - loadedHeight)).toBeLessThanOrEqual(1);
    } finally {
        gate.resolve();
    }
    await expect(table.getByText("No data")).toBeVisible();
    await expect(table.getByRole("cell")).toHaveAttribute("colspan", columns);
    expect(requests.at(-1)?.get("q")).toBe("missing");
    expect(await rowHeight()).toBe(loadedHeight);
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(table.getByText(runtime.name)).toBeVisible();
    const cells = table.locator("tbody tr").first().getByRole("cell");
    await expect(cells.nth(0)).toHaveText("1");
    await expect(cells.nth(1)).toHaveText(runtime.name);
    const name = cells.nth(1).getByText(runtime.name, { exact: true });
    await expectTableTooltipByTab(page, name, runtime.id);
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

for (const count of [0, 1, 100]) {
    test(`device member lookup uses a bounded batch for ${count} off-page grants`, async ({ page }) => {
        const ids = Array.from({ length: count }, (_, n) => "22222222-2222-4222-8222-" + String(n).padStart(12, "0"));
        const reads: URLSearchParams[] = [];
        let active = 0,
            peak = 0;
        await isolatedApi(page, "OWNER", "en", undefined, { sharedWithUserIds: ids }, async (path, params) => {
            if (!path.endsWith("/members")) return;
            reads.push(params);
            const exact = params.get("userIds")?.split(",") ?? (params.has("userId") ? [params.get("userId")!] : []);
            active++;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 80));
            active--;
            const rows = exact.length ? exact : ["33333333-3333-4333-8333-333333333333"];
            const items = rows.map((userId) => ({ userId, displayName: "Member " + userId.slice(-4), email: "" }));
            return { page: 1, size: items.length, total: items.length, totalPages: 1, items };
        });
        await page.goto("/runtimes");
        const start = performance.now();
        await page.getByRole("button", { name: "Device sharing" }).click();
        const dialog = page.getByRole("dialog", { name: "Device sharing" });
        await expect(dialog.getByRole("checkbox", { name: /Member 3333/ })).toBeVisible();
        const selected = dialog.getByRole("checkbox", { checked: true });
        await expect(selected).toHaveCount(count, { timeout: 15000 });
        console.log("Device grants", {
            count,
            requests: reads.length,
            peak,
            elapsedMs: Math.round(performance.now() - start),
        });
        expect(reads).toHaveLength(count ? 2 : 1);
        if (count) {
            expect(reads[1]?.get("userIds")).toBe(ids.join(","));
            expect(reads[1]?.get("size")).toBe(String(count));
            await expect(selected.first()).toHaveAccessibleName(/Member 0000/);
            await expect(selected.last()).toHaveAccessibleName(new RegExp("Member " + ids[count - 1]?.slice(-4)));
        }
    });
}

for (const missing of [true, false]) {
    const locale = missing ? "en" : "zh";
    test(`device sharing identifies unavailable grants before removing one (${locale})`, async ({ page }) => {
        const ids: [string, string] = ["22222222-2222-4222-8222-000000000001", "33333333-3333-4333-8333-000000000002"];
        const writes = await isolatedApi(page, "OWNER", locale, undefined, { sharedWithUserIds: ids });
        const queries: string[] = [];
        await page.route(`**/api/v1/workspaces/${workspaceId}/members?*`, async (route) => {
            const params = new URL(route.request().url()).searchParams;
            const exact = params.get("userIds");
            if (exact) {
                queries.push(exact);
                if (!missing)
                    return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Lookup failed" } });
            }
            return route.fulfill({
                json: { page: 1, size: Number(params.get("size")), total: 0, totalPages: 0, items: [] },
            });
        });
        const title = missing ? "Device sharing" : "设备共享";
        const label = missing ? "Unavailable member" : "无法读取成员详情";
        await page.addInitScript((dark) => localStorage.setItem("veriq.theme", dark ? "dark" : "light"), !missing);
        await page.goto("/runtimes");
        await page.getByRole("button", { name: title }).click();
        const dialog = page.getByRole("dialog", { name: title });
        const checkboxes = dialog.getByRole("checkbox", { name: new RegExp(label) });
        await expect(checkboxes).toHaveCount(2);
        expect(queries).toEqual([ids.join(",")]);
        await expect(dialog).not.toContainText("{id}");
        for (const id of ids) {
            const checkbox = dialog.getByRole("checkbox", { name: new RegExp(id) });
            await expect(checkbox).toBeChecked();
            const row = dialog.getByRole("row").filter({ has: page.getByRole("checkbox", { name: new RegExp(id) }) });
            const tail = row.locator("[data-vq-identifier]");
            await expect(tail).toHaveText(id.slice(-12));
            await expect(row).not.toContainText(id);
            await checkbox.press("Tab");
            await expect(page.getByRole("tooltip")).toContainText(id);
            await page.keyboard.press("Escape");
            await expect(dialog).toBeVisible();
        }
        await dialog.getByRole("button", { name: new RegExp(ids[0]) }).press("Enter");
        await expect(dialog.getByRole("searchbox")).toBeFocused();
        await expect(checkboxes).toHaveCount(1);
        await expect(checkboxes).toHaveAccessibleName(new RegExp(ids[1]));
        await expect(checkboxes).toBeChecked();
        expect(queries.at(-1)).toBe(ids[1]);
        await checkboxes.press("Space");
        await expect(dialog.getByRole("searchbox")).toBeFocused();
        await expect(checkboxes).toHaveCount(0);
        expect(writes).toEqual([]);
    });
}

test("device sharing cancels a pending member batch on close and does not restore stale names", async ({ page }) => {
    const id = "22222222-2222-4222-8222-000000000001";
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let lookups = 0;
    await isolatedApi(page, "OWNER", "en", undefined, { sharedWithUserIds: [id] }, async (path, params) => {
        if (!path.endsWith("/members")) return;
        const items = [];
        if (params.has("userIds") && ++lookups === 1) {
            await held;
            items.push({ userId: id, email: "", displayName: "Stale member" });
        }
        return { page: 1, size: 10, total: items.length, totalPages: items.length, items };
    });
    await page.addInitScript(() => {
        const send = window.fetch.bind(window);
        window.fetch = (url, init) => {
            const request = new Request(url, init);
            if (new URL(request.url).searchParams.has("userIds")) {
                request.signal.addEventListener("abort", () => {
                    document.documentElement.dataset.memberAbort = "true";
                });
            }
            return send(request);
        };
    });
    await page.goto("/runtimes");
    const open = page.getByRole("button", { name: "Device sharing" });
    const dialog = page.getByRole("dialog", { name: "Device sharing" });
    try {
        await open.click();
        await expect.poll(() => lookups).toBe(1);
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await expect(page.locator("html")).toHaveAttribute("data-member-abort", "true");
        await open.click();
        await expect.poll(() => lookups).toBe(2);
    } finally {
        release();
    }
    await expect(dialog.getByRole("checkbox", { name: /Unavailable member/ })).toBeChecked();
    await expect(dialog.getByText("Stale member")).toHaveCount(0);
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
    await page.getByRole("menuitemradio", { name: "Pending", exact: true }).press("Enter", { timeout: 3000 });
    await expect.poll(() => requests.at(-1)?.get("excludeStatus")).toBe("PENDING");
    expect(requests.at(-1)?.get("page")).toBe("1");
    expect(requests.at(-1)?.get("q")).toBe("Synthetic");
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
    await expect(input).toBeFocused();
    await input.fill("Retained deployment account");
    await expect(input).not.toHaveAttribute("aria-invalid");
    await input.press("Enter");
    const result = page.getByRole("dialog", { name: "Operation failed", exact: true });
    await expect(result).toContainText("Synthetic account failure");
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(result).toHaveCount(0);
    await expect(dialog.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("Retained deployment account");
    const create = page.getByRole("button", { name: "Create service account", exact: true });
    await dialog.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
    await expect(create).toBeFocused();
    await create.press("Enter");
    await expect(input).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(create).toBeFocused();
    expect(writes).toHaveLength(1);
});

for (const [path, tab, action] of [
    ["/runtimes", "Deployment service accounts", "Create service account"],
    ["/execution-plans", "Service accounts", "Create account"],
] as const) {
    test(`${tab} refresh retries only the read after creation succeeded`, async ({ page }) => {
        await isolatedApi(page);
        const created = { ...account, id: "created-account", name: "Deployment team" };
        let submitted = 0;
        let followUps = 0;
        await page.route("**/api/v1/workspaces/*/service-accounts**", (route) => {
            if (route.request().method() === "POST") {
                submitted++;
                return route.fulfill({ json: created, status: 201 });
            }
            if (!submitted) return route.fallback();
            if (new URL(route.request().url()).searchParams.has("id")) {
                return route.fulfill({ json: { items: [created], page: 1, size: 1, total: 1, totalPages: 1 } });
            }
            if (++followUps < 3) {
                return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "List unavailable" } });
            }
            return route.fulfill({ json: { items: [created], page: 1, size: 10, total: 1, totalPages: 1 } });
        });
        await page.goto(path);
        await page.getByRole("tab", { name: tab, exact: true }).click();
        const create = page.getByRole("button", { name: action, exact: true });
        await create.click();
        const form = page.getByRole("dialog", { name: action });
        await form.getByRole("textbox", { name: "Name" }).fill(created.name);
        await form.getByRole("button", { name: action }).click();
        await page.getByRole("dialog", { name: "Operation succeeded" }).getByRole("button", { name: "OK" }).click();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(create).toBeFocused();
        const panel = page.getByRole("region", { name: tab, exact: true }).filter({ has: create });
        const refresh = panel.getByRole("button", { name: "Refresh" });
        for (const readCount of [1, 2]) {
            await expect(panel.getByRole("alert")).toContainText("Service account changes saved");
            await expect(refresh).toBeEnabled();
            await expect.poll(() => followUps).toBe(readCount);
            await refresh.press("Enter");
        }
        await expect(panel.getByRole("row").getByText(created.name, { exact: true })).toBeVisible();
        await expect(panel.getByRole("alert")).toHaveCount(0);
        await expect(panel).toBeFocused();
        expect(submitted).toBe(1);
    });
}

test("refreshing saved device sharing cannot submit a second grant", async ({ page }) => {
    const writes = await isolatedApi(page);
    let grants = 0;
    let reads = 0;
    await page.route("**/devices/*/grants", (route) => {
        grants++;
        return route.fulfill({ json: { ...runtime, sharedWithWorkspace: true } });
    });
    await page.route("**/devices?*", (route) => {
        if (!grants || ++reads > 1) return route.fallback();
        return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Read failed" } });
    });
    await page.goto("/runtimes");
    await page.getByRole("button", { name: "Device sharing" }).click();
    const dialog = page.getByRole("dialog", { name: "Device sharing" });
    await dialog.getByRole("radio", { name: "Share with the Workspace" }).check();
    await dialog.getByRole("button", { name: "Save sharing" }).click();
    await page.getByRole("dialog", { name: "Operation succeeded" }).getByRole("button", { name: "OK" }).click();
    await expect(dialog.getByRole("alert")).toContainText("Device settings saved");
    await dialog.getByRole("button", { name: "Refresh" }).press("Enter");
    await expect.poll(() => reads).toBe(2);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(dialog.locator(".vq-runtime-controls")).toBeFocused();
    expect(grants).toBe(1);
    expect(writes).toEqual([]);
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

test("an executor without download access can inspect filenames without requesting their contents", async ({
    page,
}) => {
    const workspace = { workspaceId, name: "Run only", role: "EXECUTOR", permissions: ["view", "execute"] };
    const writes = await isolatedApi(page, "EXECUTOR", "en", undefined, undefined, async (path) => {
        if (path === "/workspaces") return { items: [workspace], page: 1, size: 25, total: 1, totalPages: 1 };
        return path === `/workspaces/${workspaceId}` ? workspace : undefined;
    });
    const versionId = crypto.randomUUID();
    await page.route("**/execution-plans/*/step-files", (route) =>
        route.fulfill({
            json: { revision: plan.revision, files: { [versionId]: { versionId, name: "restricted.txt" } } },
        }),
    );
    let downloads = 0;
    await page.route("**/attachment-library/*/content", (route) => {
        downloads++;
        return route.fulfill({ status: 403 });
    });
    await page.goto("/execution-plans");
    const trigger = page.getByRole("button", { name: "Trigger", exact: true });
    await trigger.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Execution input files" });
    await expect(dialog).toContainText("restricted.txt");
    await expect(dialog.getByRole("button", { name: "Attachment preview" })).toHaveCount(0);
    await expect(dialog.locator('input[type="file"]')).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    const refreshAccess = async (permissions: string[]) => {
        workspace.permissions = permissions;
        const read = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/workspaces", {
            timeout: 12000,
        });
        await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        expect((await read).status()).toBe(200);
    };
    await trigger.press("Enter");
    await expect(dialog).toContainText("restricted.txt");
    await refreshAccess(["view"]);
    await expect(dialog).toBeHidden();
    await expect(trigger).toHaveCount(0);
    await refreshAccess(["view", "execute"]);
    await expect(trigger).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(downloads).toBe(0);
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
    const replacement = {
        id: crypto.randomUUID(),
        name: "saved.txt",
        source: "LIBRARY",
        type: "text",
        version: 2,
        references: 0,
        sizeBytes: 8,
        uploader: "Owner",
        createdAt: "2026-07-01T10:00:00Z",
    };
    await page.route("**/attachment-library?*", (route) =>
        route.fulfill({ json: { items: [replacement], page: 1, size: 10, total: 1, totalPages: 1 } }),
    );
    await page.route(`**/attachment-library/${replacement.id}/content`, (route) =>
        route.fulfill({ contentType: "text/plain", body: "Saved v2" }),
    );
    await library.press("Enter");
    await page.getByRole("button", { name: "Use this version" }).press("Enter");
    await expect(files).toContainText("saved.txt");
    await preview("Saved v2");
    await files.getByRole("button", { name: "Restore default file" }).press("Enter");
    await expect(files).not.toContainText("saved.txt");
    await preview("Example default");
    await files
        .locator("input[type=file]")
        .first()
        .setInputFiles({ name: "replacement.txt", mimeType: "text/plain", buffer: Buffer.from("Example replacement") });
    await preview("Example replacement");
    await page.keyboard.press("Escape");
    await expect(files).toBeHidden();
    expect(writes).toEqual([]);
});

test("device approval resets inspected identity and access grants when replacing the code or closing", async ({
    page,
}) => {
    const writes = await isolatedApi(page, "OWNER", "en", undefined, undefined, async (path) => {
        if (!path.endsWith("/members")) return;
        return {
            items: [{ userId: "reviewer", displayName: "Reviewer", email: "reviewer@example.test" }],
            page: 1,
            size: 10,
            total: 1,
            totalPages: 1,
        };
    });
    await page.route("**/runtime/enrollments/inspect", (route) =>
        route.fulfill({ json: { id: runtime.id, name: runtime.name, capabilities: runtime.capabilities } }),
    );
    await page.goto("/runtimes");
    const entry = page.getByRole("button", { name: "New device approval" });
    const dialog = page.getByRole("dialog", { name: "Approve a device" });
    const code = dialog.getByRole("textbox", { name: "Approval code" });
    const sharing = dialog.getByRole("combobox", { name: "Sharing" });
    const member = dialog.getByRole("checkbox", { name: /Reviewer/ });
    const inspect = async (value: string) => {
        await code.fill(value);
        await dialog.getByRole("button", { name: "Inspect device" }).press("Enter");
        await expect(sharing).toContainText("Private");
        await sharing.click();
        await page.getByRole("option", { name: "Share with selected members" }).click();
        await expect(member).not.toBeChecked();
        await member.check();
    };
    await entry.press("Enter");
    await inspect("ABCDEFGHJKLM");
    await inspect("MNOPQRSTUVWX");
    await expect(dialog.getByRole("searchbox", { name: "Search workspace members" })).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).press("Enter");
    await expect(entry).toBeFocused();
    await entry.press("Enter");
    await expect(code).toHaveValue("");
    await expect(sharing).toHaveCount(0);
    await inspect("ABCDEFGHJKLM");
    await page.keyboard.press("Escape");
    await expect(entry).toBeFocused();
    await entry.press("Enter");
    await expect(code).toHaveValue("");
    await expect(dialog.getByRole("button", { name: "Approve device" })).toHaveCount(0);
    expect(writes).toEqual([]);
});

test("approved device retries only the list and clears the failed refresh message", async ({ page }) => {
    const writes = await isolatedApi(page);
    let deny = false;
    let approvals = 0;
    await page.route("**/devices?*", (route) =>
        deny
            ? route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Device list unavailable" } })
            : route.fallback(),
    );
    await page.route("**/runtime/enrollments/inspect", (route) =>
        route.fulfill({ json: { id: runtime.id, name: runtime.name, capabilities: runtime.capabilities } }),
    );
    await page.route("**/runtime/enrollments/*/approve", (route) => {
        approvals++;
        deny = true;
        expect(route.request().postDataJSON()).toEqual({
            userCode: "ABCDEFGHJKLM",
            workspaceId,
            private: true,
            sharedWithUserIds: [],
        });
        return route.fulfill({ json: { ...runtime, runtimeId: runtime.id } });
    });
    await page.goto("/runtimes");
    const row = page.getByRole("row").filter({ hasText: runtime.name });
    await expect(row).toBeVisible();
    await page.getByRole("button", { name: "New device approval" }).press("Enter");
    const dialog = page.getByRole("dialog", { name: "Approve a device" });
    await dialog.getByRole("textbox", { name: "Approval code" }).fill("ABCDEFGHJKLM");
    await dialog.getByRole("button", { name: "Inspect device" }).press("Enter");
    const approve = dialog.getByRole("button", { name: "Approve device", exact: true });
    await expect(approve).toBeEnabled();
    await approve.press("Enter");
    const result = page.getByRole("dialog", { name: "Operation succeeded" });
    await result.getByRole("button", { name: "OK", exact: true }).press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(row).toHaveCount(0);
    const failure = page.getByRole("alert");
    await expect(failure).toContainText("Device list unavailable");
    await expect(failure).toContainText("Device approved");
    deny = false;
    await failure.getByRole("button", { name: "Retry" }).press("Enter");
    await expect(row).toBeVisible();
    await expect(page.getByRole("searchbox", { name: "Search devices" })).toBeFocused();
    await expect(failure).toHaveCount(0);
    expect(approvals).toBe(1);
    expect(writes).toEqual([]);
});

test("account and token read errors stay on their own tabs and retry without writes", async ({ page }) => {
    const writes = await isolatedApi(page);
    let rejectAccounts = true;
    let rejectTokens = false;
    await page.route("**/api/v1/workspaces/*/service-accounts**", (route) => {
        const tokens = new URL(route.request().url()).pathname.endsWith("/tokens");
        if (tokens ? rejectTokens : rejectAccounts) {
            return route.fulfill({
                status: 503,
                json: { code: "UNAVAILABLE", message: "Synthetic read failure" },
            });
        }
        return route.fallback();
    });
    await page.goto("/execution-plans");
    const accounts = page.getByRole("tab", { name: "Service accounts" });
    const tokens = page.getByRole("tab", { name: "Service tokens" });
    const retry = page.getByRole("button", { name: "Retry" });
    await accounts.click();
    await expect(page.getByRole("alert").filter({ hasText: /.+/ })).toBeVisible();
    rejectAccounts = false;
    await tokens.click();
    await expect(page.getByRole("table", { name: "Service tokens" })).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: /.+/ })).toHaveCount(0);
    await accounts.click();
    await expect(page.getByRole("table", { name: "Service accounts" })).toBeVisible();
    rejectTokens = true;
    await tokens.click();
    await expect(retry).toBeVisible();
    rejectTokens = false;
    await retry.press("Enter");
    await expect(page.getByRole("table", { name: "Service tokens" })).toBeVisible();
    await expect(retry).toHaveCount(0);
    expect(writes).toEqual([]);
});

test("closing device sharing after losing the list returns to the surviving device search", async ({ page }) => {
    const writes = await isolatedApi(page);
    await page.goto("/runtimes");
    await page.getByRole("button", { name: "Device sharing" }).click();
    const dialog = page.getByRole("dialog", { name: "Device sharing" });
    await expect(dialog.getByRole("radio", { name: "Share with members" })).toBeChecked();
    await page.route("**/devices?*", (route) =>
        route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Read unavailable" } }),
    );
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await expect(dialog.getByRole("alert")).toContainText("Read unavailable");
    await expect(dialog.getByRole("button", { name: "Save sharing" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("searchbox", { name: "Search devices" })).toBeFocused();
    await expect(page.getByRole("button", { name: "Device sharing" })).toHaveCount(0);
    expect(writes).toEqual([]);
});

for (const language of ["en", "zh"] as const) {
    test(`plan device choices retain keyboard focus on load and expired-device removal (${language})`, async ({
        page,
    }) => {
        const zh = language === "zh";
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), zh ? "dark" : "light");
        const expired = "34d0f66b-1111-4222-a1b2-bbde4455cc66";
        const selected = { ...plan, runtimeIds: [expired] };
        const queries: URLSearchParams[] = [];
        const writes = await isolatedApi(page, "OWNER", language, undefined, undefined, async (path, query) => {
            if (path.endsWith("/execution-plans"))
                return {
                    items: [selected],
                    page: 1,
                    size: 10,
                    total: 1,
                    totalPages: 1,
                };
            if (path.endsWith("/execution-plans/" + plan.id)) return selected;
            if (!path.endsWith("/devices")) return;
            queries.push(query);
            if (query.has("ids")) return { items: [], page: 1, size: 1, total: 0, totalPages: 0 };
            const current = Number(query.get("page"));
            const items = Array.from({ length: current === 1 ? 100 : 1 }, (_, i) => {
                const index = (current - 1) * 100 + i + 1;
                return {
                    runtimeId: "11111111-0000-4000-8111-" + String(index).padStart(12, "0"),
                    name: "Candidate " + index,
                    trustStatus: "MANAGED",
                };
            });
            return { items, page: current, size: 100, total: 101, totalPages: 2 };
        });
        await page.goto(`/execution-plans?workspaceId=${workspaceId}&planId=${plan.id}`);
        await page.getByRole("button", { name: zh ? "编辑" : "Edit", exact: true }).click();
        const dialog = page.getByRole("dialog", {
            name: zh ? "编辑计划" : "Edit plan",
            exact: true,
        });
        const viewport = dialog.getByRole("region", {
            name: zh ? "执行设备" : "Runtimes",
            exact: true,
        });
        const table = viewport.getByRole("table");
        await expect(table.locator("tbody tr")).toHaveCount(101);
        const more = dialog.getByRole("button", {
            name: zh ? "加载更多" : "Load more",
            exact: true,
        });
        await more.click();
        await expect(table.locator("tbody tr")).toHaveCount(102);
        await expect(more).toHaveCount(0);
        await expect.soft(viewport).toBeFocused({ timeout: 2000 });
        const remove = table.getByRole("checkbox", {
            name: (zh ? "移除 " : "Remove ") + expired,
            exact: true,
        });
        await expect(remove).toBeChecked();
        await table.getByText(expired.slice(-12), { exact: true }).hover();
        await expect(page.getByRole("tooltip").filter({ hasText: expired })).toBeVisible();
        await remove.press("Space");
        await expect(remove).toHaveCount(0);
        await expect(viewport).toBeFocused();
        const last = table.getByRole("checkbox", { name: /Candidate 101$/ });
        await last.click();
        await expect(last).toBeChecked();
        await expect(last).toBeFocused();
        const choices = queries.filter((q) => q.get("purpose") === "PLAN");
        expect(choices.map((q) => [q.get("page"), q.get("size")])).toEqual([
            ["1", "100"],
            ["2", "100"],
        ]);
        expect(queries.some((q) => q.get("ids") === expired && q.get("includeRevoked") === "true")).toBe(true);
        expect(writes).toEqual([]);
    });
}
