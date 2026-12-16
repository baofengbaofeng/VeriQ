import { createWorkspace } from "../support/control-session";
/**
 * Verify real invitation issuance and confirmation receipts in an isolated browser case, disabling tracing,
 * video, and screenshots for pages holding credentials.
 */
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { editorScope, test } from "../support/editor-fixture";
import { chooseLanguage, chooseWorkspace, signOut } from "../support/console-controls";
import { installed } from "../support/install-console";

// Responses and copied fields of the issuance flow carry one-time credentials; browser acceptance still uses
// real interfaces but collects no UI or network traces for this case.
test.use({ screenshot: "off", trace: "off", video: "off" });

test("each tab keeps its authorized workspace title through reload and clears it on logout", async ({ page }) => {
    await installed(page);
    const first = await editorScope(page, `first-${randomUUID()}`, "/workspaces");
    const secondName = `第二工作区 & QA <${randomUUID().slice(0, 8)}>`;
    const second = await createWorkspace(page.request, first.headers, {
        key: `second-${randomUUID()}`,
        name: secondName,
    });
    const other = await page.context().newPage();
    await other.goto(`/quality/dashboard?workspaceId=${second.workspaceId}`);
    const tagline = "Reproducible verification, reliable software quality.";
    await expect(other).toHaveTitle(`VeriQ · ${secondName} · ${tagline}`);
    await other.goto("/account");
    await other.reload();
    await expect(other).toHaveTitle(`VeriQ · ${secondName} · ${tagline}`);
    await expect(page).toHaveTitle(`VeriQ · ${first.key} · ${tagline}`);
    await chooseWorkspace(other, first.workspaceId);
    await expect(other).toHaveTitle(`VeriQ · ${first.key} · ${tagline}`);
    await other.close();
    await signOut(page);
    await expect(page).toHaveTitle(`VeriQ · ${tagline}`);
});

/**
 * Submit an invitation by keyboard, confirm the shared result and dedicated delivery window appear in order,
 * and the real directory shows the role and pending status in the current language.
 */
test("shows an acknowledged result before returning to the invitation link", async ({ page }) => {
    await installed(page);
    const { workspaceId } = await editorScope(page, `invitation-result-${randomUUID()}`);
    const email = `invitation-result-${randomUUID()}@example.test`;
    await page.goto("/workspaces?tab=members");
    await chooseWorkspace(page, workspaceId);
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    const invite = page.getByRole("button", { name: "Invite a member", exact: true });
    const search = page.getByRole("searchbox", { name: "Search email", exact: true });
    await expect(invite).not.toHaveAttribute("title", /.+/);
    await invite.hover();
    await expect(page.getByRole("tooltip")).toHaveText("Invite a member");
    await expect(invite.locator("svg")).toBeVisible();
    const toolbar = page.locator(".vq-data-table-toolbar").filter({ has: search });
    const download = toolbar.getByRole("button", { name: "Download", exact: true });
    await expect(download).toBeVisible();
    await expect(toolbar.getByRole("button", { name: "Invite a member", exact: true })).toHaveCount(0);
    const heading = page.getByRole("tab", { name: "Invitations", exact: true });
    const header = page.locator(".vq-settings-tab-header").filter({ has: heading });
    const [titleBox, inviteBox, headerBox] = await Promise.all([
        heading.boundingBox(),
        invite.boundingBox(),
        header.boundingBox(),
    ]);
    if (!titleBox || !inviteBox || !headerBox) throw new Error("Invitation heading and create button must be visible");
    expect(inviteBox.x).toBeGreaterThanOrEqual(titleBox.x + titleBox.width);
    expect(Math.abs(inviteBox.x + inviteBox.width - headerBox.x - headerBox.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(inviteBox.y + inviteBox.height / 2 - titleBox.y - titleBox.height / 2)).toBeLessThanOrEqual(1);
    await invite.click();
    const create = page.getByRole("dialog", { name: "Invite a member", exact: true });
    const smtp = create.getByRole("checkbox", { name: /SMTP/ });
    await expect(smtp).toHaveCSS("border-radius", "6px");
    await expect(smtp).not.toBeChecked();
    await smtp.press("Space");
    await expect(smtp).toBeChecked();
    await smtp.press("Space");
    await expect(smtp).not.toBeChecked();
    const role = create.getByRole("combobox", { name: "Role", exact: true });
    await expect(role).toHaveAttribute("aria-required", "true");
    await expect(role.getByText("Viewer", { exact: true })).toBeVisible();
    await expect(role).toHaveAccessibleDescription("The member receives this role when they accept.");
    const roleCaption = create.locator("label").filter({ has: page.getByText("Role", { exact: true }) });
    const marker = roleCaption.getByText("*", { exact: true });
    await expect(marker).toHaveCSS("color", "rgb(166, 45, 45)");
    const [markBox, labelBox] = await Promise.all([
        marker.boundingBox(),
        roleCaption.getByText("Role", { exact: true }).boundingBox(),
    ]);
    if (!markBox || !labelBox) throw new Error("Required role marker and label must be visible");
    expect(markBox.x + markBox.width).toBeLessThanOrEqual(labelBox.x);
    const input = create.getByRole("textbox", { name: "Email", exact: true });
    await input.fill(email);
    const delivery = page.getByRole("dialog", { name: "Invitation link", exact: true, includeHidden: true });
    const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    let correctLink = false;
    let operationSummary = "";
    try {
        await input.press("Enter");
        await result.waitFor({ state: "visible" });
        if ((await delivery.count()) > 0) throw new Error("The invitation link opened before acknowledgement");
        operationSummary = (await result.textContent()) ?? "";
        const ok = result.getByRole("button", { name: "OK", exact: true });
        await expect(result).toBeFocused();
        await ok.click();
        const link = delivery.getByRole("textbox", { name: "Invitation link", exact: true });
        // The portal mounts before the keyboard focus handoff. Poll only a boolean so a failed
        // focus check cannot include the private one-time URL in its diagnostic.
        await expect.poll(() => delivery.evaluate((dialog) => dialog === document.activeElement)).toBe(true);
        correctLink = (await link.inputValue()).includes("/invitations/accept#token=");
        await page.keyboard.press("Escape");
        await delivery.waitFor({ state: "hidden" });
    } catch (error) {
        // Close the page holding credentials before handing it to the test reporter, preventing the
        // automatically generated accessibility snapshot on failure from recording the one-time link's raw value.
        await page.close();
        throw error;
    }
    expect(operationSummary).toContain("Invitation created");
    expect(correctLink).toBe(true);
    await expect(invite).toBeFocused();
    const table = page.getByRole("table", { name: "Invitations" });
    const row = table.getByRole("row", { name: new RegExp(email) });
    await expect(row.getByRole("cell", { name: "Viewer", exact: true })).toBeVisible();
    await expect(row.getByRole("cell", { name: "Pending", exact: true })).toBeVisible();
    await chooseLanguage(page, "zh");
    const localized = page
        .getByRole("table", { name: "邀请", exact: true })
        .getByRole("row", { name: new RegExp(email) });
    await expect(localized.getByRole("cell", { name: "查看者", exact: true })).toBeVisible();
    await expect(localized.getByRole("cell", { name: "待接受", exact: true })).toBeVisible();
});

/**
 * After a successful invitation, simulate a directory read rejection while keeping the real creation receipt;
 * the rejection hint is still queryable, and an issued link cannot re-enter the page after the receipt closes.
 */
test("an explicit invitation read denial suppresses deferred delivery", async ({ page }) => {
    await installed(page);
    const { workspaceId } = await editorScope(page, `invitation-denial-${randomUUID()}`);
    await page.goto("/workspaces?tab=members");
    await chooseWorkspace(page, workspaceId);
    await page.getByRole("tab", { name: "Invitations", exact: true }).click();
    await expect(page.getByText(/^No invitations yet\.?$/)).toBeVisible();
    const invite = page.getByRole("button", { name: "Invite a member", exact: true });
    await invite.click();
    const create = page.getByRole("dialog", { name: "Invite a member", exact: true });
    await create.getByRole("textbox", { name: "Email", exact: true }).fill(`missing-${randomUUID()}@example.test`);

    const pathname = `/api/v1/workspaces/${workspaceId}/invitations`;
    let denyReads = true;
    await page.route(
        (url) => url.pathname === pathname,
        async (route) => {
            if (!denyReads || route.request().method() !== "GET") return route.continue();
            await route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Invitation access was revoked" } });
        },
    );
    const created = page.waitForResponse(
        (response) => response.request().method() === "POST" && new URL(response.url()).pathname === pathname,
    );
    const delivery = page.getByRole("dialog", { name: "Invitation link", exact: true, includeHidden: true });
    const retry = page.getByRole("button", { name: "Retry invitations", exact: true, includeHidden: true });
    try {
        await create.getByRole("button", { name: "Create invitation", exact: true }).click();
        expect((await created).status()).toBe(201);
        const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
        await result.waitFor({ state: "visible" });
        await retry.waitFor({ state: "attached" });
        const deniedAgain = page.waitForResponse(
            (response) => response.request().method() === "GET" && new URL(response.url()).pathname === pathname,
        );
        await result.getByRole("button", { name: "OK", exact: true }).click();
        await retry.click();
        expect((await deniedAgain).status()).toBe(403);
        if ((await delivery.count()) > 0) throw new Error("A denied invitation link was made visible");
    } catch (error) {
        // If the page under repair still has the delivery box open, end the page first, then leave the
        // failure report on an operation step that contains no token or accessibility snapshot.
        await page.close();
        throw error;
    }
    await expect(invite).toBeDisabled();
    await expect(page.getByRole("alert")).toContainText("Invitation access was revoked");
    denyReads = false;
    await retry.click();
    await expect(page.getByRole("table", { name: "Invitations", exact: true })).toBeVisible();
    await expect(invite).toBeEnabled();
    await expect(delivery).toHaveCount(0);
});

test("an invalid provider URL leaves the directory and audit unchanged", async ({ page }) => {
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, `denied-${randomUUID()}`, null);
    const root = `/api/v1/workspaces/${workspaceId}`;
    const provider = {
        adapter: "OPENAI_COMPATIBLE",
        baseURL: "https://invalid host",
        name: "Rejected model",
        model: "example",
        enabled: true,
        apiKey: "isolated-test-only",
        monthlyBudgetUsd: 1,
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 2,
        maxOutputTokens: 2048,
        maxRequestUsd: 0.5,
    };
    const response = await page.request.post(root + "/ai/providers", { headers, data: provider });
    expect(response.status()).toBe(422);
    expect(await response.json()).toMatchObject({ code: "AI_ENDPOINT_INVALID" });
    for (const path of ["/ai/providers", "/audit?q=ai.provider_configured"]) {
        const after = await page.request.get(root + path);
        expect(after.status()).toBe(200);
        expect(await after.json()).toMatchObject({ items: [], total: 0 });
    }
    const custom = await page.request.post(root + "/ai/providers", {
        headers,
        data: { ...provider, name: "DeepSeek", baseURL: "https://api.deepseek.com" },
    });
    expect(custom.status()).toBe(201);
    expect(await custom.json()).toMatchObject({ baseURL: "https://api.deepseek.com" });
});

test("workspace evidence sensitivity defaults off and rejects invalid or stale writes", async ({ page }) => {
    await installed(page);
    const { headers, workspaceId } = await editorScope(page, "policy-" + randomUUID(), null);
    const path = "/api/v1/workspaces/" + workspaceId + "/quality/evidence-policy";
    const connections = path.replace("evidence-policy", "evidence-connections");
    const before = await (await page.request.get(connections, { headers })).json();
    for (const [kind, settings] of [
        ["GIT", { url: "https://code.example.test/project", branch: "--tags", role: "SOURCE", auth: "NONE" }],
        ["SSH", { host: "logs.example.test", port: 22, username: "qa", paths: ["/tmp/unsafe;cat"] }],
        ["LOCAL", { paths: ["relative/path"] }],
        ["ELK", { url: "https://search.example.test", indices: ["logs-*/_search"] }],
        ["DATABASE", {}],
    ]) {
        const denied = await page.request.post(connections, {
            headers,
            data: { kind, settings, enabled: false, name: "Rejected" },
        });
        expect(denied.status()).toBe(kind === "DATABASE" ? 400 : 422);
    }
    expect(await (await page.request.get(connections, { headers })).json()).toEqual(before);
    const read = async () => (await page.request.get(path, { headers })).json();
    expect(await read()).toEqual({ sensitive: false, revision: 0 });
    for (const data of [
        { revision: 0 },
        { sensitive: "yes", revision: 0 },
        { sensitive: true, revision: -1 },
        { sensitive: true, revision: 0, extra: true },
    ]) {
        const response = await page.request.put(path, { headers, data });
        expect([400, 422]).toContain(response.status());
    }
    expect(await read()).toEqual({ sensitive: false, revision: 0 });
    await chooseWorkspace(page, workspaceId);
    await page.goto("/workspaces?tab=evidence-sources");
    const panel = page.getByRole("region", { name: "Test data sensitivity" });
    await expect(panel).toHaveCSS("border-top-color", "rgb(245, 158, 11)");
    await expect(panel).toHaveCSS("background-color", "rgb(255, 251, 235)");
    const theme = await page.evaluate(() => document.documentElement.dataset.theme);
    await page.evaluate(() => {
        document.documentElement.dataset.theme = "dark";
    });
    await expect(panel).toHaveCSS("border-top-color", "rgba(245, 158, 11, 0.3)");
    await expect(panel).toHaveCSS("background-color", "rgba(245, 158, 11, 0.1)");
    await page.evaluate((value) => {
        if (value) document.documentElement.dataset.theme = value;
        else delete document.documentElement.dataset.theme;
    }, theme);
    const sensitive = panel.getByRole("checkbox");
    await expect(sensitive).toBeVisible();
    await expect(sensitive).not.toBeChecked();
    await expect(panel.getByRole("button", { name: "Save" })).toHaveCount(0);
    const label = panel.locator("label");
    const geometry = await label.evaluate((el) => {
        const row = el.parentElement?.getBoundingClientRect();
        const bounds = el.getBoundingClientRect();
        const checkbox = el.querySelector("input")?.getBoundingClientRect();
        return {
            gap: (row?.right ?? 0) - bounds.right,
            centered: Math.abs((checkbox?.top ?? 0) + (checkbox?.height ?? 0) / 2 - bounds.top - bounds.height / 2),
        };
    });
    expect(Math.abs(geometry.gap)).toBeLessThan(2);
    expect(geometry.centered).toBeLessThan(2);
    const writes: unknown[] = [];
    page.on("request", (r) => {
        if (r.url().endsWith(path) && r.method() === "PUT") writes.push(r.postDataJSON());
    });
    const saved = () => page.waitForResponse((r) => r.url().endsWith(path) && r.request().method() === "PUT");
    const acknowledge = async () => {
        const feedback = page.getByRole("dialog").filter({ hasText: "Test data sensitivity saved" });
        await expect(feedback).toBeVisible();
        await expect(panel.getByText("Test data sensitivity saved")).toHaveCount(0);
        await feedback.getByRole("button", { name: "OK", exact: true }).click();
        await expect(feedback).toBeHidden();
    };
    const enabling = saved();
    await label.click();
    expect((await enabling).ok()).toBeTruthy();
    await acknowledge();
    await expect(sensitive).toBeChecked();
    expect((await page.request.put(path, { headers, data: { sensitive: false, revision: 0 } })).status()).toBe(409);
    expect(await read()).toEqual({ sensitive: true, revision: 1 });
    await page.reload();
    await expect(sensitive).toBeChecked();
    const dialog = page.getByRole("dialog", { name: "Disable sensitive data protection?" });
    await sensitive.press("Space");
    await expect(dialog).toContainText("Playwright");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(sensitive).toBeChecked();
    await label.click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(sensitive).toBeChecked();
    expect(writes).toEqual([{ sensitive: true, revision: 0 }]);
    await label.click();
    const disabling = saved();
    await dialog.getByRole("button", { name: "Disable protection", exact: true }).click();
    expect((await disabling).ok()).toBeTruthy();
    await acknowledge();
    await expect(sensitive).not.toBeChecked();
    expect(await read()).toEqual({ sensitive: false, revision: 2 });
    expect(writes).toEqual([
        { sensitive: true, revision: 0 },
        { sensitive: false, revision: 1 },
    ]);
    await page.route("**" + path, async (route) => {
        if (route.request().method() === "PUT") await route.abort();
        else await route.continue();
    });
    await label.click();
    const failure = page.getByRole("dialog");
    await expect(failure).toBeVisible();
    await expect(failure).not.toContainText("Test data sensitivity saved");
    await failure.getByRole("button", { name: "OK", exact: true }).click();
    await expect(sensitive).not.toBeChecked();
    await expect(sensitive).toBeEnabled();
    expect(await read()).toEqual({ sensitive: false, revision: 2 });
});
