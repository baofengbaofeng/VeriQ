/**
 * The execution plan and device pages use real routes, production components, and a fully intercepted HTTP
 * boundary; any undeclared write fails, avoiding contact with manual acceptance data.
 */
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
) {
    const shownRuntime = { ...runtime, ...runtimeOverride };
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
        const workspace = { id: workspaceId, name: "Synthetic workspace", role, archived: false };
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
                    json: { code: "OK", data: { id: "token-isolated", token: "isolated-secret-value" } },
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
        if (response) return route.fulfill({ json: { code: "OK", data: response } });
        const data: Record<string, unknown> = {
            "/setup": { initialized: true },
            "/auth/session": { user, csrfToken: "synthetic" },
            "/account": user,
            "/workspaces": paged([workspace]),
            [`/workspaces/${workspaceId}`]: workspace,
            [`/workspaces/${workspaceId}/execution-plans`]: paged([plan]),
            [`/workspaces/${workspaceId}/execution-plans/${plan.id}`]: plan,
            [`/workspaces/${workspaceId}/service-accounts`]: paged([account]),
            [`/workspaces/${workspaceId}/runtimes`]: paged([shownRuntime]),
            [`/workspaces/${workspaceId}/runtimes/${runtime.id}`]: shownRuntime,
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
            [`/workspaces/${workspaceId}/resources/suite-resource/versions`]: paged([
                { id: "suite-version-newer", versionNo: 2 },
            ]),
        };
        return route.fulfill({ json: { code: "OK", data: data[path] ?? paged([]) } });
    });
    return writes;
}

test("plan list leads to an editing dialog and failure preserves the selected plan", async ({ page }) => {
    await isolatedApi(page);
    await page.goto(`/execution-plans?workspaceId=${workspaceId}&planId=${plan.id}`);
    await expect(page.getByRole("heading", { name: "Execution plans", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Plan list", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("textbox", { name: "Plan name", exact: true })).toHaveCount(0);
    const edit = page.getByRole("button", { name: "Edit", exact: true });
    await edit.click();
    const dialog = page.getByRole("dialog", { name: "Edit plan", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("combobox", { name: "Suite resource", exact: true })).toContainText("Pinned suite");
    await expect(dialog.getByRole("combobox", { name: "Environment resource", exact: true })).toContainText(
        "Pinned environment",
    );
    const suiteVersion = dialog.getByRole("combobox", { name: "Suite version", exact: true });
    await expect(suiteVersion).toContainText("1 — suite-version");
    await suiteVersion.click();
    await expect(page.getByRole("option", { name: "2 — suite-version-newer", exact: true })).toBeVisible();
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
    await expect(edit).toBeFocused();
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
    await page.getByRole("button", { name: "Create account", exact: true }).click();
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
    await expect(page.getByRole("combobox", { name: "Service account", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
});

for (const locale of ["en", "zh"])
    test(`device page starts with registered devices and approval is a short dialog (${locale})`, async ({ page }) => {
        const writes = await isolatedApi(page, "OWNER", locale);
        await page.goto("/runtimes");
        await expect(
            page.getByRole("tab", { name: locale === "en" ? "Registered devices" : "已登记设备", exact: true }),
        ).toHaveAttribute("aria-selected", "true");
        await expect(
            page.getByRole("textbox", { name: locale === "en" ? "Approval code" : "设备审批码", exact: true }),
        ).toHaveCount(0);
        await page.getByRole("tab", { name: locale === "en" ? "Approve device" : "审批设备", exact: true }).click();
        await page.getByRole("button", { name: locale === "en" ? "Approve device" : "审批设备", exact: true }).click();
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
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
    });

test("viewer has a list without creation and approval controls", async ({ page }) => {
    await isolatedApi(page, "VIEWER");
    await page.goto("/execution-plans");
    await expect(page.getByRole("table", { name: "Plan list", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Create plan", exact: true })).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Service accounts", exact: true })).toHaveCount(0);
    await page.goto("/runtimes");
    await expect(page.getByRole("heading", { name: "Registered devices", exact: true })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Approve device", exact: true })).toHaveCount(0);
});

test("registered device access settings open in a dialog and return focus to the device", async ({ page }) => {
    const writes = await isolatedApi(page);
    await page.goto("/runtimes");
    await expect(page.getByRole("row", { name: new RegExp(runtime.name) })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save sharing", exact: true })).toHaveCount(0);
    const manage = page.getByRole("button", { name: "Manage device", exact: true });
    await manage.click();
    const dialog = page.getByRole("dialog", { name: runtime.name, exact: true });
    await expect(dialog.getByRole("button", { name: "Save sharing", exact: true })).toBeVisible();
    await dialog.getByRole("checkbox", { name: "Share with the Workspace", exact: true }).check();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(manage).toBeFocused();
    await manage.click();
    await expect(dialog.getByRole("checkbox", { name: "Share with the Workspace", exact: true })).toBeChecked();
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
    const gate = Promise.withResolvers<void>();
    const requests: URLSearchParams[] = [];
    await isolatedApi(page, "VIEWER", "en", undefined, undefined, async (path, params) => {
        if (!path.endsWith("/runtimes")) return;
        requests.push(params);
        if (params.has("q")) await gate.promise;
        const items = params.has("q") ? [] : [runtime];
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
    await expect(table.getByText("No matching devices")).toBeVisible();
    expect(requests.at(-1)?.get("q")).toBe("missing");
    expect(await rowHeight()).toBe(loadedHeight);
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(table.getByText(runtime.name)).toBeVisible();
    const details = table.getByRole("button", { name: "View device details" });
    await expect(table.getByRole("button", { name: "Manage device" })).toHaveCount(0);
    await details.click();
    const dialog = page.getByRole("dialog", { name: runtime.name });
    await expect(dialog.getByRole("rowheader", { name: "Status:" })).toBeVisible();
    await expect(dialog.getByRole("columnheader")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(details).toBeFocused();
    const sticky = await table.evaluate((element) => {
        const frame = element.parentElement;
        const [first, second, middle, ...others] = element.querySelectorAll("thead th");
        const last = others.at(-1);
        if (!(frame && first && second && middle && last)) throw new Error("Missing scroll frame or table headings");
        frame.style.maxInlineSize = "32rem";
        frame.scrollLeft = 0;
        const left = (cell: Element) => cell.getBoundingClientRect().left;
        const before = [left(first), left(second), left(middle), left(last)];
        frame.scrollLeft = frame.scrollWidth;
        return [
            left(first) === before[0],
            left(second) === before[1],
            left(middle) < before[2],
            left(last) === before[3],
        ];
    });
    expect(sticky).toEqual([true, true, true, true]);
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
    await dialog.getByRole("combobox", { name: "Outcome" }).click();
    await dialog.getByRole("option", { name: "Passed", exact: true }).click();
    await dialog.getByRole("combobox", { name: "Outcome" }).press("Escape");
    await dialog.getByRole("button", { name: "Apply filters" }).click();
    await expect
        .poll(() => requests.some((params) => params.get("outcomes") === "PASSED" && params.get("q") === "missing"))
        .toBe(true);
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(page.getByRole("table", { name: "Run history" }).getByText("No runs in this Workspace")).toBeVisible();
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
    const pending = page.getByRole("dialog", { name: "Operation in progress", exact: true });
    await expect(pending).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(pending).toBeVisible();
    await expect(page.getByText("isolated-secret-value", { exact: true })).toHaveCount(0);
    release();
    const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    await expect(result).toContainText("Service token issued");
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(result).toHaveCount(0);
    await expect(form).toHaveCount(0);
    const delivery = page.getByRole("dialog", { name: "One-time token", exact: true });
    await expect(delivery).toContainText("isolated-secret-value");
    await delivery.getByRole("button", { name: "Dismiss token", exact: true }).click();
    await expect(page.getByText("isolated-secret-value", { exact: true })).toHaveCount(0);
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
    await delivery.getByRole("button", { name: "Dismiss token", exact: true }).click();
    await expect(delivery).toHaveCount(0);
    await expect(issue).toBeFocused();
});

test("workspace administrators can inspect credential approval for devices shared with selected members", async ({
    page,
}) => {
    await isolatedApi(page, "OWNER", "en", undefined, { canManage: false, sharedWithUserIds: ["user-isolated"] });
    await page.goto("/runtimes");
    await page.getByRole("button", { name: "Manage device", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: runtime.name, exact: true });
    await expect(dialog.getByRole("heading", { name: "Workspace credential delivery", exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Save credential delivery", exact: true })).toBeDisabled();
});
