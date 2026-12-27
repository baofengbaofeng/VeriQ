/**
 * Chromium obtains a form card through a normal conversation, verifies the employee turn request and business
 * form navigation on click, then uses archiving to prove the old entry still requires authorization.
 */
import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { randomUUID } from "node:crypto";
import { conversationForm } from "../support/agent-conversation-form";
import { expect, test } from "../../support/interactive-test";
import { editorScope } from "../support/editor-fixture";
import { installed } from "../support/install-console";

test("an authorized Web form preserves the exact chat draft and repeated clicks recheck access", async ({
    page,
    baseURL,
}) => {
    await conversationForm(page, baseURL, "ENVIRONMENT", async ({ workspaceId, headers }, calls) => {
        const base = `/api/v1/workspaces/${workspaceId}`;
        const card = page.getByRole("button", { name: "Configure execution environments", exact: true });
        await expect(card).toBeVisible({ timeout: 15_000 });
        await expect(card).toHaveClass(/vq-btn-ghost/);
        await expect(card.locator("..")).toHaveCSS("justify-content", /^(flex-end|flow-end)$/);
        const url = page.url();
        const draft = page.getByRole("textbox", { name: "Message", exact: true });
        await draft.fill("Keep my pending message.");
        const verified = page.waitForResponse((response) => response.url().endsWith("/workspace-form"));
        await card.click();
        const verification = await verified;
        expect(verification.request().method()).toBe("GET");
        expect(verification.status()).toBe(200);
        const heading = page.getByRole("main").getByRole("heading", { name: "Execution environments", exact: true });
        const destination = `/resources/environments?workspaceId=${workspaceId}&fromAgentForm=1`;
        await expect(page).toHaveURL(destination);
        await expect(heading).toBeVisible();
        await expect(draft).toHaveValue("Keep my pending message.");
        await page.goBack();
        await expect(page).toHaveURL(url);
        await expect(heading).toHaveCount(0);
        await expect(draft).toHaveValue("Keep my pending message.");
        const repeated = page.waitForResponse(verification.url());
        await card.click();
        expect((await repeated).status()).toBe(200);
        await expect(heading).toBeVisible();
        await page.getByRole("button", { name: "New conversation", exact: true }).click();
        await expect(page).toHaveURL(destination);
        expect((await page.request.delete(base, { headers, data: { expectedRevision: 1 } })).status()).toBe(200);
        const closed = await page.request.get(verification.url());
        expect(closed.status(), await closed.text()).toBe(409);
        expect((await closed.json()).code).toBe("WORKSPACE_ARCHIVED");
        expect(calls()).toBe(1);
    });
});

test("archive opens the selected workspace and requires the original confirmation", async ({ page, baseURL }) => {
    await conversationForm(page, baseURL, "WORKSPACE_ARCHIVE", async ({ workspaceId }, calls) => {
        const entry = `/workspaces?workspaceId=${workspaceId}&fromAgentForm=1`;
        const card = page.getByRole("button", { name: "Review workspace archive settings", exact: true });
        await card.click();
        await expect(page).toHaveURL(entry);
        const panel = page.getByRole("main");
        await expect(panel.getByRole("button", { name: "Rename Workspace", exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Close Agent window", exact: true }).click();
        const archive = panel.getByRole("button", { name: "Archive Workspace", exact: true });
        await archive.click();
        const dialog = page.getByRole("dialog", { name: "Archive Workspace", exact: true });
        await expect(dialog).toBeVisible();
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(dialog).toHaveCount(0);
        const base = `/api/v1/workspaces/${workspaceId}`;
        expect((await (await page.request.get(base)).json()).archived).toBe(false);
        await expect(page).toHaveURL(entry);
        await archive.click();
        const result = page.waitForResponse(
            (response) => response.url().endsWith(base) && response.request().method() === "DELETE",
        );
        await dialog.getByRole("button", { name: "Archive Workspace", exact: true }).click();
        const confirmed = await result;
        expect(confirmed.status()).toBe(200);
        expect(await confirmed.request().headerValue("x-veriq-agent-form")).toMatch(/^[a-f\d-]{36}$/i);
        expect((await (await page.request.get(base)).json()).archived).toBe(true);
        await expect(dialog).toHaveCount(0);
        expect(calls()).toBe(1);
    });
});

test("the sheet keeps its draft while a linked dataset opens its actual detail page and returns", async ({
    page,
    baseURL,
}) => {
    await page.setViewportSize({ width: 1920, height: 900 });
    await conversationForm(page, baseURL, "HTTP_DATASET", async ({ workspaceId, headers }) => {
        const entry = page.url();
        const document = {
            schemaVersion: "2.0",
            shape: "TABLE",
            fields: { title: { type: "string", required: true, nullable: false } },
            source: { kind: "STATIC", rows: [{ key: "one", values: { title: "Pinned row" } }] },
        };
        const seeded = await page.request.post(`/api/v1/workspaces/${workspaceId}/resources`, {
            headers,
            data: {
                kind: "DATASET",
                name: "Inline dataset",
                key: "INLINE_DATASET",
                content: { kind: "DATASET", document },
            },
        });
        expect(seeded.status(), await seeded.text()).toBe(201);
        const sheet = page.getByRole("dialog", { name: "Agent", exact: true });
        const draft = sheet.getByRole("textbox", { name: "Message", exact: true });
        await draft.fill("Draft in the active drawer");
        await sheet.getByRole("button", { name: "Configure HTTP datasets", exact: true }).click();
        const panel = page.getByRole("main");
        await expect(page).toHaveURL(`/resources/datasets?workspaceId=${workspaceId}&fromAgentForm=1`);
        const details = panel.getByRole("link", {
            name: "Manage Inline dataset (INLINE_DATASET)",
            exact: true,
        });
        await expect(draft).toHaveValue("Draft in the active drawer");
        await details.click();
        await expect(panel.getByRole("heading", { name: "Inline dataset", exact: true })).toBeVisible();
        await expect(panel.getByRole("tablist", { name: "Dataset editor", exact: true })).toBeVisible();
        await page.goBack();
        await expect(details).toBeVisible();
        await page.goBack();
        await expect(page).toHaveURL(entry);
        await expect(draft).toHaveValue("Draft in the active drawer");
    });
});

test("the inbox preserves the draft until the employee opens the private reply", async ({ page, baseURL }) => {
    await conversationForm(page, baseURL, "NOTIFICATION_INBOX", async ({ workspaceId, headers }) => {
        const draft = page.getByRole("textbox", { name: "Message", exact: true });
        const card = page.getByRole("button", { name: "View my notifications", exact: true });
        await expect(card).toBeVisible();
        await draft.fill("Keep this pending reply");
        // The unshown second private session produces a real delayed delivery. The reply visible on the
        // current screen actively confirms and cancels delivery per product rules.
        const sessions = `/api/v1/workspaces/${workspaceId}/agent/sessions`;
        const created = await page.request.post(sessions, {
            headers,
            data: { title: `Unopened notification ${randomUUID()}` },
        });
        expect(created.status(), await created.text()).toBe(201);
        const sessionId = (await created.json()).id;
        const reply = await page.request.post(`${sessions}/${sessionId}/turns/stream`, {
            headers,
            data: { requestId: randomUUID(), text: "Prepare a private inbox notice" },
        });
        expect(reply.status(), await reply.text()).toBe(200);
        async function inboxNotice() {
            const list = await page.request.get("/api/v1/notifications");
            expect(list.status()).toBe(200);
            return (await list.json()).items.find(
                (row: { sessionId?: string; kind: string }) =>
                    row.kind === "AGENT_REPLY" && row.sessionId === sessionId,
            );
        }
        await expect.poll(inboxNotice).toBeTruthy();
        const notice = await inboxNotice();
        await card.click();
        await expect(page).toHaveURL("/notifications");
        await expect(draft).toHaveValue("Keep this pending reply");
        await page.getByRole("button", { name: "Close Agent window", exact: true }).click();
        const panel = page.getByRole("main");
        const read = page.waitForResponse(
            (response) =>
                response.request().method() === "POST" && response.url().endsWith(`/notifications/${notice.id}/read`),
        );
        await panel
            .getByRole("row")
            .filter({ hasText: notice.sessionTitle })
            .getByRole("button", { name: "Go to", exact: true })
            .click();
        expect((await read).status()).toBe(200);
        const agent = page.getByRole("dialog", { name: "Agent", exact: true });
        await expect(agent.locator(".vq-agent-thread-title")).toHaveText(notice.sessionTitle);
        await expect(agent.getByText(notice.preview, { exact: true })).toBeVisible();
        await expect(page).toHaveURL("/notifications");
    });
});

test("a separate browser signs in at the verified form URL and continues in its own session", async ({
    page,
    browser,
    baseURL,
}) => {
    await installed(page, baseURL);
    const { workspaceId } = await editorScope(page, `browser-login-${randomUUID()}`);
    const browserProfile = await browser.newContext({ baseURL });
    try {
        const external = await browserProfile.newPage();
        const path = `/workspaces?tab=members&workspaceId=${workspaceId}&fromAgentForm=1`;
        await external.goto(path);
        await expect(external.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
        expect(new URL(external.url()).pathname).toBe("/workspaces");
        await external.getByRole("textbox", { name: "Email" }).fill("browser-admin@example.com");
        await external.getByLabel("Password").fill("Browser password 123!");
        await external.getByRole("button", { name: "Sign in", exact: true }).click();
        await expect(external.getByRole("table", { name: "Members", exact: true })).toBeVisible();
        expect(new URL(external.url()).pathname + new URL(external.url()).search).toBe(path);
    } finally {
        await browserProfile.close();
    }
});

test("desktop card opens the native destination only after reading the authorized turn", async ({ page }) => {
    await page.goto("/tests/workspace-form-bridge-fixture.html");
    const open = page.locator("#root button");
    await expect(open).toHaveText(/Manage identities and credential versions|管理身份与固定凭证版本/);
    await expect(page.locator("#checks")).toHaveText("0");
    await expect(page.locator("#launches")).toHaveText("[]");
    await open.click();
    await expect(page.locator("#checks")).toHaveText("1");
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.locator("#launches")).toHaveText("[]");
    await page.getByLabel("Allow the next authorization").check();
    await open.click();
    await expect(page.locator("#checks")).toHaveText("2");
    const launches = page.locator("#launches");
    await expect(launches).toContainText("AUTH_CREDENTIALS");
    const workspaceId = "22222222-2222-4222-8222-222222222222";
    expect(JSON.parse(requirePresent(await launches.textContent()))).toEqual([
        {
            destination: {
                platform: "desktop",
                workspaceId,
                tab: "management",
                href: `/workspaces?tab=auth-credentials&workspaceId=${workspaceId}&fromAgentForm=1`,
            },
            ref: {
                workspaceId,
                sessionId: "33333333-3333-4333-8333-333333333333",
                turnId: "44444444-4444-4444-8444-444444444444",
                capability: "AUTH_CREDENTIALS",
            },
        },
    ]);
});

/**
 * The Web cards open normal management pages. Check the selected workspace and writes independently of
 * the additional directory reads permitted to the administrator.
 */
for (const scenario of [
    {
        capability: "WORKSPACE_MEMBERS",
        label: "Manage workspace members and roles",
        reads: ["/api/v1/admin/users"],
    },
    { capability: "DEVICE_CREDENTIAL_DELIVERY", label: "Review device credential delivery", reads: ["/devices"] },
    {
        capability: "CI_PLAN_TOKENS",
        label: "Manage CI service accounts and plan tokens",
        reads: ["/service-accounts"],
    },
]) {
    test(`Web management card opens the selected ${scenario.capability} domain`, async ({ page, baseURL }) => {
        await conversationForm(page, baseURL, scenario.capability, async ({ workspaceId }) => {
            const paths = new Set<string>();
            const writes: string[] = [];
            page.on("request", (request) => {
                const path = new URL(request.url()).pathname;
                if (request.method() === "GET") paths.add(path);
                else if (
                    path.startsWith("/api/v1/admin/") ||
                    (path.startsWith("/api/v1/workspaces/") && !path.includes("/agent/"))
                ) {
                    writes.push(path);
                }
            });
            await page.getByRole("button", { name: scenario.label, exact: true }).click();
            const panel = page.getByRole("main");
            await expect(page).toHaveURL(
                (url) =>
                    url.searchParams.get("workspaceId") === workspaceId &&
                    url.searchParams.get("fromAgentForm") === "1",
            );
            if (scenario.capability === "WORKSPACE_MEMBERS") {
                await expect(panel.getByRole("table", { name: "Members", exact: true })).toBeVisible();
                await expect(panel.getByRole("tab", { name: "Invitations" })).toBeVisible();
                await expect(
                    panel.getByRole("tab", { name: "Members", exact: true, selected: true }).first(),
                ).toBeVisible();
            } else if (scenario.capability === "DEVICE_CREDENTIAL_DELIVERY") {
                await expect(
                    panel
                        .getByRole("table", { name: "Registered devices", exact: true })
                        .getByRole("cell", { name: "No data", exact: true }),
                ).toBeVisible();
                await expect(panel.getByRole("heading", { name: "Deployment service accounts" })).toHaveCount(0);
                await expect(panel.getByRole("button", { name: "Inspect device" })).toHaveCount(0);
                await expect(panel.getByRole("tab", { name: "Registered devices", selected: true })).toBeVisible();
            } else {
                await expect(panel.getByText("No data", { exact: true })).toBeVisible();
                await expect(panel.getByRole("tab", { name: "Plan tokens", exact: true })).toBeVisible();
                await expect(panel.getByRole("heading", { name: "Plan list", exact: true })).toHaveCount(0);
                expect(paths.has(`/api/v1/workspaces/${workspaceId}/execution-plans`)).toBe(false);
                expect(paths.has(`/api/v1/workspaces/${workspaceId}/devices`)).toBe(false);
            }
            expect(writes).toEqual([]);
            for (const suffix of scenario.reads)
                expect(paths).toContain(
                    suffix.startsWith("/api/") ? suffix : `/api/v1/workspaces/${workspaceId}${suffix}`,
                );
        });
    });
}
