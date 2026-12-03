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
    location: "Isolated",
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
                versionNo: 1,
            },
            [`/workspaces/${workspaceId}/resource-version-options/env-version`]: { id: "env-version", versionNo: 1 },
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
        await code.fill("ABCDEFGHJKLM");
        await dialog
            .getByRole("button", { name: locale === "en" ? "Inspect device" : "检查设备", exact: true })
            .click();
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
    await isolatedApi(page);
    await page.goto("/runtimes");
    await expect(page.getByRole("heading", { name: runtime.name, exact: true })).toBeVisible();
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
    await expect(result).toContainText("Service token issued.");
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
    await isolatedApi(page);
    await page.goto("/runtimes");
    await page.getByRole("tab", { name: "Deployment service accounts", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Create service account", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Create service account", exact: true });
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Retained deployment account");
    await dialog.getByRole("button", { name: "Create service account", exact: true }).click();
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
