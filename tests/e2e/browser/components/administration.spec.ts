import { expect, test } from "../../support/interactive-test";
import { consoleFixture, pageData, user } from "../support/mock-console";

test("retrying a failed directory search preserves the query and keyboard position", async ({ page }) => {
    await consoleFixture(page);
    let failed = false;
    await page.route("**/api/v1/admin/users?*", (route) => {
        const term = new URL(route.request().url()).searchParams.get("q");
        if (term === "owner" && !failed) {
            failed = true;
            return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Read failed" } });
        }
        return route.fulfill({ json: pageData(term === "owner" ? [user] : []) });
    });
    await page.goto("/admin/users");
    const search = page.getByRole("searchbox", { name: "Search email or display name" });
    await search.fill("owner");
    await search.press("Enter");
    await page.getByRole("button", { name: "Retry users" }).press("Enter");
    await expect(page.getByRole("cell", { name: user.email })).toBeVisible();
    await expect(search).toHaveValue("owner");
    await expect(search).toBeFocused();
});

test("an audit retry returns keyboard focus to the filter and keeps the selected period", async ({ page }) => {
    await consoleFixture(page);
    let failed = false;
    await page.route("**/api/v1/admin/audit?*", (route) => {
        const period = new URL(route.request().url()).searchParams.get("period");
        if (period === "30D" && !failed) {
            failed = true;
            return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Read failed" } });
        }
        return route.fulfill({ json: { ...pageData(), daily: [] } });
    });
    await page.goto("/admin/audit");
    const period = page.getByRole("button", { name: "30 days" });
    await period.click();
    await page.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Filter", exact: true })).toBeFocused();
    await expect(period).toHaveAttribute("aria-pressed", "true");
});

test("successful password change reveals a failed identity refresh without keeping the form", async ({ page }) => {
    await consoleFixture(page);
    await page.goto("/account");
    await page.getByRole("button", { name: "Change password", exact: true }).click();
    await page.route("**/api/v1/me", (route) =>
        route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Refresh unavailable" } }),
    );
    await page.getByLabel("Current password").fill(crypto.randomUUID());
    await page.locator('input[name="newPassword"]').fill(crypto.randomUUID());
    await page.getByRole("button", { name: "Change password and sign out" }).click();
    const receipt = page.getByRole("dialog", { name: "Operation succeeded" });
    await receipt.getByRole("button", { name: "OK" }).click();
    await expect(page.getByRole("alert")).toHaveText("Refresh unavailable");
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
});

test("a restored draft tooltip leaves the previous row available to the pointer", async ({ page }) => {
    await consoleFixture(page);
    const entries = ["SMTP", "OAUTH"].map((group) => ({
        group,
        revision: "0",
        value: "unconfigured",
    }));
    await page.route("**/api/v1/admin/config?*", (route) =>
        route.fulfill({ json: { ...pageData(entries), rights: ["edit", "revoke"] } }),
    );
    await page.goto("/admin/config");
    const trigger = page.getByRole("button", { name: "Create draft" }).last();
    await trigger.click();
    await expect(page.getByRole("dialog", { name: "Create draft" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(page.getByRole("tooltip", { name: "Create draft" })).toBeVisible();
    await page.getByRole("button", { name: "Emergency disable" }).first().click();
    await expect(page.getByRole("dialog", { name: "Emergency disable" })).toBeVisible();
});

test("session revocation names the user, allows cancellation and recovers from denial", async ({ page }) => {
    await consoleFixture(page);
    const target = { ...user, id: crypto.randomUUID(), displayName: "Review member", systemAdmin: false };
    const requests: string[] = [];
    await page.route("**/api/v1/admin/users?*", (route) => route.fulfill({ json: pageData([user, target]) }));
    await page.route("**/api/v1/admin/users/*/sessions/revoke", (route) => {
        requests.push(new URL(route.request().url()).pathname);
        return requests.length === 1
            ? route.fulfill({ status: 403, json: { code: "DENIED", message: "Permission denied" } })
            : route.fulfill({ json: {} });
    });
    await page.goto("/admin/users");
    const action = { name: "Revoke sessions", exact: true };
    const trigger = page.getByRole("row").filter({ hasText: target.displayName }).getByRole("button", action);
    const dialog = page.getByRole("dialog", action);
    await trigger.press("Enter");
    await expect(dialog).toContainText(target.displayName);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await trigger.click();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(trigger).toBeFocused();
    expect(requests).toEqual([]);
    for (const status of ["Operation failed", "Operation succeeded"]) {
        await trigger.click();
        await dialog.getByRole("button", action).press("Enter");
        const result = page.getByRole("dialog", { name: status });
        await expect(result).toContainText(status === "Operation failed" ? "Permission denied" : "Sessions revoked");
        await result.getByRole("button", { name: "OK" }).click();
        await expect(trigger).toBeFocused();
    }
    const endpoint = `/api/v1/admin/users/${target.id}/sessions/revoke`;
    expect(requests).toEqual([endpoint, endpoint]);
});

test("a failed configuration read retries in the same draft without losing its name or reason", async ({ page }) => {
    await consoleFixture(page);
    const entry = { group: "SMTP", revision: "7", value: crypto.randomUUID() };
    await page.route("**/api/v1/admin/config?*", (route) =>
        route.fulfill({ json: { ...pageData([entry]), rights: ["edit"] } }),
    );
    const actions: string[] = [];
    const retry = Promise.withResolvers<void>();
    await page.route("**/api/v1/admin/config", async (route) => {
        const { action, group, expectedRevision } = route.request().postDataJSON();
        expect({ group, expectedRevision }).toEqual({ group: "SMTP", expectedRevision: "7" });
        actions.push(action);
        if (actions.length === 1) return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
        await retry.promise;
        return route.fulfill({ json: { profile: { host: "mail.example.test", from: "team@example.test", port: 25 } } });
    });
    await page.goto("/admin/config");
    const trigger = page.getByRole("button", { name: "Create draft" });
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "Create draft" });
    const submit = dialog.getByRole("button", { name: "Create draft" });
    const name = dialog.getByLabel("Version name");
    const reason = dialog.getByLabel("Reason for change");
    await name.fill("Mail draft");
    await reason.fill("Update delivery");
    await expect(submit).toBeDisabled();
    try {
        await dialog.getByRole("button", { name: "Retry", exact: true }).press("Enter");
        await expect(dialog.getByRole("status", { name: "Loading configuration" }).locator("svg")).toBeVisible();
        await expect(name).toBeFocused();
    } finally {
        retry.resolve();
    }
    await expect(dialog.getByLabel("Host")).toHaveValue("mail.example.test");
    await expect(name).toHaveValue("Mail draft");
    await expect(name).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog.getByLabel("Host")).toBeFocused();
    await expect(reason).toHaveValue("Update delivery");
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Validate configuration" })).toHaveCount(0);
    await expect(submit).toBeEnabled();
    await dialog.getByLabel("Host").fill("new.example.test");
    await expect(submit).toBeEnabled();
    await dialog.getByLabel("Transport security").click();
    await page.keyboard.press("Escape");
    await expect(dialog.getByLabel("Transport security")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    expect(actions).toEqual(["inspect", "inspect"]);
});

test("proposal review opens the difference table immediately and retries a failed read", async ({ page }) => {
    await consoleFixture(page, "zh");
    await page.addInitScript(() => localStorage.setItem("veriq.theme", "dark"));
    const entry = {
        group: "SMTP",
        revision: "2",
        value: "disabled",
        candidate: crypto.randomUUID(),
        id: crypto.randomUUID(),
        status: "pending",
        mine: false,
    };
    await page.route("**/api/v1/admin/config?*", (route) =>
        route.fulfill({ json: { ...pageData([entry]), rights: ["approve"] } }),
    );
    const host = `${"a".repeat(180)}.example.test`;
    const reads: string[] = [];
    await page.route("**/api/v1/admin/config", async (route) => {
        const { action, reference } = route.request().postDataJSON();
        expect(action).toBe("inspect");
        reads.push(reference);
        if (reads.length === 1) return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
        return route.fulfill({ json: { profile: { host, transport: { auth: { password: "••••••••" } } } } });
    });
    await page.goto("/admin/config?tab=proposals");
    const approve = page.getByRole("button", { name: "批准", exact: true });
    await approve.click();
    const dialog = page.getByRole("dialog", { name: "批准" });
    await expect(dialog.getByRole("button", { name: /查看配置差异|收起配置详情/ })).toHaveCount(0);
    const comparison = dialog.getByRole("table", { name: "配置差异", exact: true });
    await expect(comparison.getByRole("alert")).toContainText("无法读取配置，请重试");
    await expect(comparison.locator("tbody tr")).toHaveCSS("height", "48px");
    await comparison.getByRole("button", { name: "重试" }).press("Enter");
    await expect(comparison.getByRole("columnheader")).toHaveText(["字段", "当前值", "目标值"]);
    const row = comparison.getByRole("row").filter({ hasText: "主机" });
    await expect(row.getByRole("rowheader")).toHaveAccessibleDescription("有差异");
    await expect(row.getByRole("cell")).toHaveText(["", host]);
    await expect(comparison.locator("..")).toBeFocused();
    await expect(comparison.getByText("••••••••", { exact: true })).toBeVisible();
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await dialog.screenshot({ path: test.info().outputPath("profile-changes-dark.png") });
    await expect(dialog.getByRole("button", { name: /查看配置差异|收起配置详情/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(approve).toBeFocused();
    expect(reads).toEqual([entry.candidate, entry.candidate]);
});

test("draft submission requires a positive check and blocks repeat requests while waiting", async ({ page }) => {
    await consoleFixture(page);
    const entry = { group: "SMTP", revision: "0", value: "unconfigured" };
    await page.route("**/api/v1/admin/config?*", (route) =>
        route.fulfill({ json: { ...pageData([entry]), rights: ["edit"] } }),
    );
    const actions: string[] = [];
    const release = Promise.withResolvers<void>();
    await page.route("**/api/v1/admin/config", async (route) => {
        const { action } = route.request().postDataJSON();
        actions.push(action);
        if (action === "inspect") {
            const profile = { host: "mail.example.test", port: 465, from: "a@example.test" };
            return route.fulfill({ json: { profile } });
        }
        if (actions.length === 2) {
            await release.promise;
            return route.fulfill({ json: { valid: false } });
        }
        return route.fulfill({ json: {} });
    });
    await page.goto("/admin/config");
    await page.getByRole("button", { name: "Create draft" }).click();
    const dialog = page.getByRole("dialog", { name: "Create draft" });
    await dialog.getByLabel("Version name").fill("Check once");
    await dialog.getByLabel("Reason for change").fill("Keep my input");
    const create = dialog.getByRole("button", { name: "Create draft" });
    const error = page.getByRole("dialog", { name: "Operation failed" });
    try {
        await create.click();
        await expect.poll(() => actions).toEqual(["inspect", "validate"]);
        await expect(page.locator('form.vq-admin-user-create button[type="submit"]')).toBeDisabled();
        await page.keyboard.press("Enter");
        await page.keyboard.press("Escape");
    } finally {
        release.resolve();
    }
    await error.getByRole("button", { name: "OK" }).click();
    await expect(dialog.getByLabel("Reason for change")).toHaveValue("Keep my input");
    await create.click();
    await error.getByRole("button", { name: "OK" }).click();
    expect(actions).toEqual(["inspect", "validate", "validate"]);
});

test("row actions open separate draft forms and restore focus without carrying edits across forms", async ({
    page,
}) => {
    await consoleFixture(page);
    const entry = { group: "OAUTH", revision: "1", value: crypto.randomUUID() };
    const profile = { id: crypto.randomUUID(), label: "Existing login" };
    await page.route("**/api/v1/admin/config?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        if (params.get("view") === "profiles") {
            expect(params.get("group")).toBe(entry.group);
            return route.fulfill({ json: pageData([profile]) });
        }
        return route.fulfill({ json: { ...pageData([entry]), rights: ["edit", "revoke"] } });
    });
    const requests: string[] = [];
    await page.route("**/api/v1/admin/config", (route) => {
        const { action, reference } = route.request().postDataJSON();
        requests.push(action);
        const issuer = reference === profile.id ? "https://new.example.test" : "https://old.example.test";
        return route.fulfill({ json: { profile: { issuer } } });
    });
    await page.goto("/admin/config");
    const draft = page.getByRole("button", { name: "Create draft" });
    await expect(page.getByRole("button", { name: "Migrate deployment settings" })).toHaveCount(0);
    await expect(page.getByRole("columnheader", { name: "Source", exact: true })).toHaveCount(0);
    await draft.click();
    const dialog = page.getByRole("dialog", { name: "Create draft" });
    await expect(dialog.getByLabel("Configuration method")).toHaveCount(0);
    await expect(dialog.getByLabel("Issuer")).toHaveValue("https://old.example.test");
    await dialog.getByLabel("Version name").fill("Login");
    await dialog.getByLabel("Reason for change").fill("Refresh access");
    await page.keyboard.press("Escape");
    await expect(draft).toBeFocused();
    const existing = page.getByRole("button", { name: "Select existing profile" });
    await existing.click();
    const selection = page.getByRole("dialog", { name: "Select existing profile" });
    await expect(selection).toHaveCSS("width", "480px");
    await expect(selection.getByLabel("Version name")).toHaveCount(0);
    await selection.getByLabel("Reason for change").fill("Reuse settings");
    const save = selection.getByRole("button", { name: "Create draft" });
    await expect(save).toBeDisabled();
    const picker = selection.getByPlaceholder("Search profiles");
    await picker.click();
    const option = page.getByRole("option", { name: /Existing login/ });
    await expect(option).toContainText(profile.id.slice(-12));
    await picker.press("Escape");
    await expect(picker).toBeFocused();
    await picker.press("ArrowDown");
    await expect(option).toBeVisible();
    await picker.press("Enter");
    await expect(save).toBeEnabled();
    await expect(selection.getByRole("button", { name: /Review profile changes|Hide profile details/ })).toHaveCount(0);
    const comparison = selection.getByRole("table", { name: "Profile changes" });
    await expect(selection).toHaveCSS("width", "480px");
    expect(await selection.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(comparison.getByRole("cell")).toHaveText(["https://old.example.test", "https://new.example.test"]);
    await selection.getByRole("button", { name: "Cancel" }).click();
    await expect(existing).toBeFocused();
    await draft.click();
    await expect(dialog.getByLabel("Issuer")).toHaveValue("https://old.example.test");
    await expect(dialog.getByLabel("Version name")).toHaveValue("");
    await expect(dialog.getByLabel("Reason for change")).toHaveValue("");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(draft).toBeFocused();
    await page.getByRole("button", { name: "Emergency disable" }).click();
    const disable = page.getByRole("dialog", { name: "Emergency disable" });
    await expect(disable.getByRole("button", { name: "Emergency disable" })).toBeDisabled();
    await expect(disable.getByRole("table", { name: "Profile changes" })).toHaveCount(0);
    await disable.getByLabel("Reason for change").fill("Maintenance");
    await expect(disable.getByRole("button", { name: "Emergency disable" })).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(disable).toHaveCount(0);
    expect(requests).toEqual(["inspect", "inspect", "inspect", "inspect"]);
});

for (const language of ["en", "zh"]) {
    test(`a failed users page hides old roles and retries page two in ${language}`, async ({ page }) => {
        await consoleFixture(page, language);
        const zh = language === "zh";
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), zh ? "dark" : "light");
        const reads: string[] = [];
        let unavailable = true;
        await page.route("**/api/v1/admin/users?*", (route) => {
            expect(route.request().method()).toBe("GET");
            const url = new URL(route.request().url());
            reads.push(url.search);
            const number = Number(url.searchParams.get("page"));
            const size = Number(url.searchParams.get("size"));
            if (number === 2 && unavailable)
                return route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Read denied" } });
            const offset = (number - 1) * size;
            const items = Array.from({ length: number === 1 ? size : 1 }, (_, index) => ({
                ...user,
                id: crypto.randomUUID(),
                displayName: `Reader ${offset + index + 1}`,
                email: `reader-${offset + index + 1}@example.test`,
                systemAdmin: false,
            }));
            return route.fulfill({ json: { items, page: number, size, total: size + 1, totalPages: 2 } });
        });
        await page.goto("/admin/users");
        const table = page.getByRole("table", { name: zh ? "全部用户" : "All users" });
        const area = page.locator(".vq-data-table").filter({ has: table });
        const search = area.getByRole("searchbox");
        await search.fill("Reader");
        await search.press("Enter");
        await expect.poll(() => reads.at(-1)).toContain("q=Reader");
        await expect(table.getByText("Reader 1", { exact: true })).toBeVisible();
        const pages = area.locator(".vq-page");
        await pages.nth(1).press("Enter");
        const retry = area.getByRole("button", { name: zh ? "重试用户列表" : "Retry users", exact: true });
        await expect(retry).toBeVisible();
        const query = reads.at(-1);
        expect(query).toContain("page=2");
        await expect(table.getByRole("switch")).toHaveCount(0);
        await expect(table.getByRole("columnheader")).toHaveCount(7);
        await expect(table.getByRole("cell")).toHaveAttribute("colspan", "7");
        await expect(table.getByRole("alert")).toContainText("Read denied");
        await expect(table.locator("tbody tr")).toHaveCSS("height", "48px");
        await expect(pages).toHaveText(["1"]);
        unavailable = false;
        await retry.press("Enter");
        await expect(table.getByText("Reader 11", { exact: true })).toBeVisible();
        await expect(search).toBeFocused();
        await expect(search).toHaveValue("Reader");
        expect(reads.at(-1)).toBe(query);
        await expect(pages.nth(1)).toHaveAttribute("aria-current", "page");
    });
}
