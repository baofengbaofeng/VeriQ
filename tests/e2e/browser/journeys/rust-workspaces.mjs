// Built React console, real cookie and CSRF authentication, no intercepted requests.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");
const baseURL = process.env.VERIQ_A;
assert.equal(new URL(baseURL).hostname, "127.0.0.1");
const browser = await chromium.launch({ chromiumSandbox: process.env.VERIQ_TRUSTED_TESTS !== "1" });
try {
    const context = await browser.newContext({ baseURL, locale: "en-US" });
    context.setDefaultTimeout(12000);
    const first = await context.newPage();
    const button = (root, name) => root.getByRole("button", { name, exact: true });
    const success = async (page) =>
        button(page.getByRole("dialog", { name: /^(?:操作成功|Operation succeeded)$/ }), /^(?:确定|OK)$/).click();
    await first.goto("/login");
    await first.getByRole("textbox", { name: "Email" }).fill("admin@example.test");
    await first.getByLabel("Password").fill(process.env.VERIQ_ADMIN_PASSWORD);
    const liveInbox = first.waitForResponse((r) => r.url() === baseURL + "/api/v1/notifications/stream");
    const audit = first.waitForResponse(
        (r) => r.url() === baseURL + "/api/v1/audit/ui-events" && r.request().method() === "POST",
    );
    await button(first, "Sign in").click();
    await expect(first.locator(".vq-account-sessions-table .vq-account-session-current")).toHaveAccessibleName(
        /^(?:当前会话|This session)$/,
    );
    assert.equal((await liveInbox).status(), 200);
    const receipt = await audit;
    assert.equal(receipt.status(), 200);
    const sent = receipt.request().postDataJSON().events;
    assert.ok(sent.some((e) => e.action === "viewAccount"));
    assert.deepEqual(
        (await receipt.json()).accepted,
        sent.map((e) => e.id),
    );
    await expect
        .poll(() => first.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("veriq.audit.ui."))))
        .toEqual([]);
    await first.getByRole("link", { name: /^(?:工作区设置|Workspace settings)$/, exact: true }).click();
    await button(first, /^(?:添加工作区|Add workspace)$/).click();
    const key = "qa_" + randomUUID();
    await first.locator("#workspace-key").fill(key);
    await first.locator("#workspace-name").fill("Checkout");
    const created = first.waitForResponse(
        (r) => r.url() === baseURL + "/api/v1/workspaces" && r.request().method() === "POST",
    );
    await button(first, /^(?:创建工作区|Create Workspace)$/).click();
    const create = await created;
    assert.equal(create.status(), 200);
    const workspace = await create.json();
    assert.equal(workspace.key, key);
    await success(first);
    const endpoint = baseURL + "/api/v1/workspaces/" + workspace.workspaceId;
    const picker = (page) => page.locator('input[role="combobox"][data-workspace-id]').first();
    await expect(picker(first)).toHaveAttribute("data-workspace-id", workspace.workspaceId);
    const second = await context.newPage();
    await second.goto("/workspaces");
    if ((await picker(second).getAttribute("data-workspace-id")) !== workspace.workspaceId) {
        await picker(second).fill(key);
        await second.getByRole("option").filter({ hasText: "Checkout" }).click();
    }
    await expect(picker(second)).toHaveAttribute("data-workspace-id", workspace.workspaceId);
    for (const page of [first, second]) {
        await button(page, /^(?:重命名工作区|Rename Workspace)$/).click();
        await expect(page.getByRole("dialog").getByRole("textbox")).toHaveValue("Checkout");
    }
    async function submit(page, name, status) {
        const dialog = page.getByRole("dialog", { name: /^(?:重命名工作区|Rename Workspace)$/ });
        await dialog.getByRole("textbox").fill(name);
        const reply = page.waitForResponse((r) => r.url() === endpoint && r.request().method() === "PATCH");
        await button(dialog, /^(?:重命名工作区|Rename Workspace)$/).click();
        const response = await reply;
        assert.equal(response.request().postDataJSON().expectedRevision, 1);
        assert.equal(response.status(), status);
    }
    await submit(first, "Confirmed", 200);
    await success(first);
    await submit(second, "Outdated", 409);
    const actual = await (await context.request.get(endpoint)).json();
    assert.equal(actual.key, key);
    assert.equal(actual.name, "Confirmed");
    assert.equal(actual.revision, 2);
    const report = first.waitForResponse((r) => r.url().startsWith(baseURL + "/api/v1/admin/audit?"));
    await first.goto("/admin/audit");
    const loaded = await report;
    assert.equal(loaded.status(), 200);
    const records = await (await context.request.get(loaded.url())).json();
    assert.ok(records.total > 0);
    await expect(first.locator(".vq-operation-audit-table tbody tr").first().locator("td").nth(1)).toBeVisible();
    await expect(first.locator(".vq-audit-query-error")).toHaveCount(0);
    await first.goto("/admin/users");
    await expect(first.locator(".vq-admin-user-table")).toBeVisible();
    await first.locator(".vq-admin-user-create-trigger").click();
    const employee = randomUUID() + "@example.test";
    await first.locator("#new-user-email").fill(employee);
    await first.locator("#new-user-name").fill("Test colleague");
    const employeePassword = randomUUID();
    await first.locator("#new-user-password").fill(employeePassword);
    const result = first.waitForResponse(
        (r) => r.url() === baseURL + "/api/v1/admin/users" && r.request().method() === "POST",
    );
    await first.locator(".vq-admin-user-create button[type=submit]").click();
    assert.equal((await result).status(), 201);
    await success(first);
    await expect(first.locator(".vq-admin-user-email").filter({ hasText: employee })).toBeVisible();
    const csrf = (await context.cookies()).find((c) => c.name === "veriq_csrf").value;
    const invitation = await context.request.post(endpoint + "/identity/invite", {
        headers: { "x-csrf-token": csrf, origin: baseURL },
        data: { email: employee, role: "VIEWER" },
    });
    assert.equal(invitation.status(), 200);
    const joined = await context.request.post(baseURL + "/api/v1/identity/accept-invite", {
        data: { token: (await invitation.json()).token, password: employeePassword },
    });
    assert.equal(joined.status(), 200);
    await first.goto("/workspaces?tab=members");
    await expect(picker(first)).toHaveAttribute("data-workspace-id", workspace.workspaceId);
    const row = first.locator("tbody tr").filter({ hasText: employee });
    await button(row, /^(?:编辑成员关系|Edit membership)$/).click();
    const editor = first.getByRole("dialog", { name: /^(?:编辑成员关系|Edit membership)$/ });
    await editor.getByRole("combobox").last().click();
    await first.getByRole("option").last().click();
    const mutation = first.waitForResponse(
        (r) => r.request().method() === "PUT" && r.url().startsWith(endpoint + "/members/"),
    );
    await button(editor, /^(?:保存成员|Save member)$/).click();
    const change = await mutation;
    assert.equal(change.status(), 200);
    assert.deepEqual(change.request().postDataJSON(), { expectedRevision: 1, role: "VIEWER", status: "DISABLED" });
    await success(first);
    const inactive = await context.request.get(endpoint + "/members?active=false");
    assert.equal((await inactive.json()).items[0].email, employee);
    console.log("PASS React membership revision and employee suspension");
    await first.getByRole("tab", { name: /^(?:邀请|Invitations)$/ }).click();
    await button(first, /^(?:邀请成员|Invite a member)$/).click();
    const email = randomUUID() + "@example.test";
    await first.locator("#workspace-invite-email").fill(email);
    const issuing = first.waitForResponse(
        (r) => r.url() === endpoint + "/invitations" && r.request().method() === "POST",
    );
    await first.getByRole("dialog").locator("button[type=submit]").click();
    assert.equal((await issuing).status(), 201);
    await success(first);
    const url = await first.getByRole("textbox", { name: /^(?:邀请链接|Invitation link)$/ }).inputValue();
    assert.ok(url.startsWith(baseURL + "/invitations/accept#token=vq_link_"));
    const guest = await browser.newContext({ baseURL, locale: "en-US" });
    try {
        const page = await guest.newPage();
        page.setDefaultTimeout(12000);
        await page.goto(url).catch(() => {
            throw Error("Unable to load invitation form");
        });
        await page.getByText("Create a new account", { exact: true }).click();
        await page.locator('input[name="displayName"]').fill("Invited Colleague");
        await page.locator('input[name="password"]').fill(randomUUID());
        const accepting = page.waitForResponse((r) => r.url() === baseURL + "/api/v1/auth/invitations/accept");
        await button(page, "Accept invitation").click();
        const result = await accepting;
        assert.equal(result.status(), 200);
        assert.equal((await result.json()).email, email);
        assert.ok(!page.url().includes("vq_link_"));
        console.log("PASS React invitation form, one-time private URL, fresh profile and fragment removal");
    } finally {
        await guest.close();
    }
    await first.goto("/workspaces?tab=role-policy");
    const matrix = first.locator(".vq-role-policy");
    await expect(matrix.locator("input:disabled")).toHaveCount(3);
    await matrix.getByRole("tab", { name: /^(?:Viewer|查看者)$/ }).click();
    const execute = matrix.locator('input[id$="-execute"]');
    await expect(execute).not.toBeChecked();
    await matrix
        .locator("label")
        .filter({ hasText: /执行工作区作业|Execute Workspace runs/ })
        .click();
    const saved = first.waitForResponse((r) => r.url() === endpoint + "/role-policy" && r.request().method() === "PUT");
    await button(matrix, /^(?:保存权限|Save permissions)$/).click();
    const policy = await saved;
    assert.equal(policy.status(), 200);
    assert.equal(policy.request().postDataJSON().version, 1);
    await success(first);
    await first.reload();
    await matrix.getByRole("tab", { name: /^(?:Viewer|查看者)$/ }).click();
    await expect(execute).toBeChecked();
    console.log("PASS React role policy owner recovery controls, save and reload");
    await first.goto("/runtimes");
    await expect(picker(first)).toHaveAttribute("data-workspace-id", workspace.workspaceId);
    const accountsLabel = /^(?:部署服务账号|Deployment service accounts)$/;
    const newLabel = /^(?:创建服务账号|Create service account)$/;
    const disableLabel = /^(?:禁用服务账号|Disable service account)$/;
    await first.getByRole("tab", { name: accountsLabel }).click();
    await button(first, newLabel).click();
    const newDialog = first.getByRole("dialog", { name: newLabel });
    const deployment = "Device host " + randomUUID();
    await newDialog.locator('input[name="name"]').fill(deployment);
    const serviceReply = first.waitForResponse(
        (r) => r.url() === endpoint + "/service-accounts" && r.request().method() === "POST",
    );
    await button(newDialog, newLabel).click();
    const service = await serviceReply;
    assert.equal(service.status(), 201);
    const account = (await service.json()).id;
    await success(first);
    const serviceRow = first.locator(".vq-runtime-accounts-table tbody tr").filter({ hasText: deployment });
    const issueLabel = /^(?:签发设备登记令牌|Issue enrollment token)$/;
    const issued = first.waitForResponse((r) => r.url() === endpoint + "/service-accounts/" + account + "/tokens");
    await button(serviceRow, issueLabel).click();
    assert.equal((await issued).status(), 201);
    await success(first);
    const secretInput = first.locator(".vq-one-time-token input");
    await expect(secretInput).toBeVisible();
    assert.ok(/^[a-f0-9]{64}$/.test(await secretInput.inputValue()));
    const delivery = first.getByRole("dialog", { name: /^(?:设备登记令牌已签发|Enrollment token issued)$/ });
    await button(delivery, /^(?:关闭|Close)$/).click();
    await expect(secretInput).toHaveCount(0);
    await button(serviceRow, disableLabel).click();
    const confirm = first.locator('[role="alertdialog"],[role="dialog"]').filter({ has: button(first, disableLabel) });
    await button(confirm, disableLabel).click();
    await success(first);
    await first.reload();
    await first.getByRole("tab", { name: accountsLabel }).click();
    await expect(serviceRow).toBeVisible();
    await expect(button(serviceRow, issueLabel)).toHaveCount(0);
    console.log("PASS React deployment account creation, one-time credential dismissal and persistent disable");
    {
        await first.goto("/workspaces?tab=attachments");
        const table = first.locator("table.vq-library-table");
        const name = "loop-" + randomUUID() + ".txt";
        const row = table.getByRole("row").filter({ hasText: name });
        const dialog = first.getByRole("dialog");
        const remove = /^(清理未引用附件|Clean up unused file)$/;
        for (const [version, label] of [
            ["V1", /^(上传附件|Upload attachment)$/],
            ["V2", /^(上传新版本|Upload new version)$/],
        ]) {
            await button(version === "V1" ? first : row, label).click();
            await dialog.locator('input[type="file"]').setInputFiles({
                name,
                mimeType: "text/plain",
                buffer: Buffer.from("Acceptance " + version),
            });
            await button(dialog, label).click();
            await success(first);
            await expect(row.getByRole("cell", { name: version, exact: true })).toBeVisible();
        }
        await button(row, /^(版本历史|Version history)$/).click();
        for (const version of ["V1", "V2"])
            await expect(dialog.getByRole("cell", { name: version, exact: true })).toBeVisible();
        await first.keyboard.press("Escape");
        await button(row, remove).click();
        await button(dialog, /^(取消|Cancel)$/).click();
        await expect(row).toBeVisible();
        await button(row, remove).click();
        const removal = first.waitForResponse(
            (r) => r.request().method() === "DELETE" && r.url().includes("/attachment-library/"),
        );
        await button(dialog, remove).click();
        assert.equal((await removal).status(), 200);
        await success(first);
        await expect(row).toHaveCount(0);
        const reload = first.waitForResponse((r) => r.url().includes("/attachment-library?"));
        await first.reload();
        assert.equal((await reload).status(), 200);
        await expect(table).toBeVisible();
        await expect(row).toHaveCount(0);
        console.log("PASS real multi-version attachment upload, history, cancel, cleanup and reload");
    }
    await first.goto("/notifications");
    await expect(first.locator(".vq-notification-table")).toBeVisible();
    await expect(first.locator(".vq-notification-empty [role=alert]")).toHaveCount(0);
    console.log(
        "PASS built React current session, notifications and stream, audit receipt and table, " +
            "workspace creation, immutable key, two-tab rename and stale revision refusal",
    );
} finally {
    await browser.close();
}
