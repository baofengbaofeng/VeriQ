import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import { installed, signInAdministrator } from "../support/install-console";
import { acknowledgeOperation } from "../support/editor-fixture";

import { loginSession } from "../support/control-session";

const api = "/api/v1/admin/config";

async function expectCenteredColumns(page: Page, ...titles: string[]) {
    const table = page.getByRole("table");
    for (const title of ["Line number", ...titles]) {
        const header = table.getByRole("columnheader", { name: title, exact: true });
        await expect(header).toHaveCSS("text-align", "center");
        const index = await header.evaluate((cell: HTMLTableCellElement) => cell.cellIndex);
        const cells = table.locator(`tbody > tr > td:nth-child(${index + 1}):not([colspan])`);
        await expect(cells.first()).toBeVisible();
        await expect
            .poll(() =>
                cells.evaluateAll((items) => items.every((cell) => getComputedStyle(cell).textAlign === "center")),
            )
            .toBe(true);
    }
}

test("instance filters validate role and synchronization status before pagination", async ({ page }) => {
    await installed(page);
    await signInAdministrator(page);
    for (const invalid of [
        "?view=groups&roles=api",
        "?view=history&statuses=offline",
        "?view=consumers&roles=compiler",
        "?view=consumers&statuses=pending",
        "?view=consumers&roles=api,api",
        "?view=consumers&statuses=applied,",
        "?view=consumers&roles=",
        "?view=consumers&statuses=offline&statuses=failed",
    ]) {
        expect((await page.request.get(api + invalid)).status(), invalid).toBe(422);
    }
    const filtered = `${api}?view=consumers&roles=api,worker&statuses=applied,syncing&size=1`;
    const first = await page.request.get(filtered);
    expect(first.status()).toBe(200);
    const { total, items } = await first.json();
    expect(total).toBeGreaterThan(0);
    expect(items).toHaveLength(1);
    expect(["api", "worker"]).toContain(items[0].role);
    expect(["applied", "syncing"]).toContain(items[0].status);
    const beyond = await page.request.get(`${filtered}&page=${total + 1}`);
    expect(await beyond.json()).toMatchObject({ total, items: [] });
});

test("runtime settings contain only OAuth and shared mail, retired controls reject writes", async ({ page }) => {
    await installed(page);
    const { headers } = await signInAdministrator(page);
    const read = async (view: string) => (await page.request.get(api, { params: { view } })).json();
    const before = await read("groups");
    expect(before.items.map((r: { group: string }) => r.group).sort()).toEqual(["EMPLOYEE_OAUTH", "SMTP"]);
    const proposals = await read("proposals");
    for (const group of [
        "DATABASE_URL",
        "AUTO_ARCHIVE_DAYS",
        "METADATA_RETENTION_DAYS",
        "HTTP_DATASET_MAX_PAGES",
        "AI_TARGETS",
        "AI_PROVIDERS",
        "EVIDENCE_TARGETS",
        "EVIDENCE_DATABASE_TARGETS",
        "ASSET_SOURCES",
        "EVIDENCE_SOURCES",
        "DELIVERY_TARGETS",
        "HTTP_DATASETS",
        "INVITATION_SMTP",
        "RECOVERY_SMTP",
    ]) {
        expect((await page.request.get(api, { params: { group } })).status()).toBe(422);
        const result = await page.request.post(api, {
            headers,
            data: {
                action: "draft",
                group,
                candidate: "disabled",
                requestId: randomUUID(),
                reason: "retired setting",
                expectedRevision: "0",
            },
        });
        expect(result.status(), group).toBe(422);
    }
    expect((await page.request.get(api + "?days=1")).status()).toBe(422);
    expect(await read("groups")).toEqual(before);
    expect(await read("proposals")).toEqual(proposals);
    await page.goto("/admin/config");
    await expect(page.getByRole("columnheader", { name: "Setting name" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Setting key" })).toBeVisible();
    await expectCenteredColumns(page, "Revision");
    await page
        .getByRole("row")
        .filter({ hasText: "EMPLOYEE_OAUTH" })
        .getByRole("button", { name: "Create draft" })
        .click();
    const dialog = page.getByRole("dialog", { name: "Create draft" });
    await expect(dialog.getByLabel("Issuer", { exact: false })).toBeVisible();
    await expect(dialog.getByLabel("Subject mapping", { exact: false })).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
});

test("managed profile validates without writes, masks secrets and requires independent publication", async ({
    page,
    browser,
}) => {
    test.setTimeout(100000);
    await installed(page);
    const { headers } = await signInAdministrator(page);
    const group = "SMTP";
    const read = async (view: string) => (await page.request.get(api, { params: { view, group } })).json();
    const post = (data: object) => page.request.post(api, { headers, data });
    const current = (await read("groups")).items[0];
    const context = { group, expectedRevision: current.revision };
    const before = await Promise.all(["profiles", "proposals", "history"].map(read));
    const port = Number(new URL(headers.Origin).port);
    const token = randomUUID();
    const profile = {
        host: "127.0.0.1",
        port,
        from: "first@example.test",
        transport: { security: "starttls", auth: { username: "mail", password: token } },
    };
    const draft = {
        ...context,
        action: "configure",
        label: "Shared mail",
        requestId: randomUUID(),
        reason: "Test profile",
        profile,
    };
    for (const modified of [
        { label: " " },
        { label: null },
        { group: "INVITATION_SMTP" },
        { group: "AUTO_ARCHIVE_DAYS" },
        { profile: null },
        { profile: {} },
        { profile: { ...profile, host: " " } },
        {
            profile: {
                ...profile,
                transport: { ...profile.transport, auth: { username: "mail", password: "••••••••" } },
            },
        },
        { profile: { ...profile, extra: true } },
        { candidate: "disabled" },
        { action: "migrate" },
        { action: "validate" },
    ]) {
        const rejected = await post({ ...draft, ...modified });
        expect(rejected.status()).toBe(422);
        expect(await rejected.text()).not.toContain(token);
    }
    expect((await post({ ...draft, expectedRevision: "9999999" })).status()).toBe(409);
    expect((await post({ ...context, action: "probe", entry: 0, host: "localhost" })).status()).toBe(422);
    await page.goto("/admin/config");
    const open = async () => {
        await page.getByPlaceholder("Search configuration keys").fill(group);
        await page.getByRole("row").filter({ hasText: group }).getByRole("button", { name: "Create draft" }).click();
    };
    await open();
    const dialog = page.getByRole("dialog", { name: "Create draft" });
    await dialog.getByLabel("Version name", { exact: false }).fill(draft.label);
    await dialog.getByLabel("Host").fill(profile.host);
    await dialog.getByRole("spinbutton", { name: "Port" }).fill(String(port));
    await dialog.getByLabel("Sender email").fill(profile.from);
    await dialog.getByLabel("Transport security").click();
    await page.getByRole("option", { name: "starttls", exact: true }).click();
    await dialog.getByLabel("Username").fill("mail");
    await dialog.getByLabel("Password").fill(token);
    await expect(dialog.getByLabel("Password")).toHaveAttribute("type", "password");
    await dialog.getByLabel("Reason for change").fill(draft.reason);
    const create = dialog.getByRole("button", { name: "Create draft" });
    await expect(create).toBeDisabled();
    await dialog.getByRole("button", { name: "Validate configuration" }).click();
    await expect(dialog.getByRole("status")).toContainText("Configuration validated");
    expect(await Promise.all(["profiles", "proposals", "history"].map(read))).toEqual(before);
    await dialog.getByLabel("Sender email").fill("second@example.test");
    await expect(create).toBeDisabled();
    await dialog.getByRole("button", { name: "Validate configuration" }).click();
    await expect(create).toBeEnabled();
    await dialog.screenshot({ path: test.info().outputPath("managed-draft.png") });
    await create.click();
    await acknowledgeOperation(page, /Configuration change saved/);
    const proposals = await read("proposals");
    const proposal = proposals.items[0];
    expect(proposal).toMatchObject({ reviewRequired: true, status: "draft" });
    expect(JSON.stringify(proposals)).not.toContain(token);
    const review = await post({ ...context, action: "inspect", reference: proposal.candidate });
    expect(await review.json()).toMatchObject({
        profile: { from: "second@example.test", transport: { auth: { password: "••••••••" } } },
    });
    await expect(page.getByRole("tab", { name: "Proposals", exact: true })).toHaveAttribute("aria-selected", "true");
    await page
        .getByRole("row")
        .filter({ hasText: group })
        .getByRole("button", { name: "Submit for review" })
        .first()
        .click();
    const summary = page.getByRole("dialog", { name: "Submit for review" });
    await summary.getByRole("button", { name: "Review profile changes" }).click();
    await expect(summary.getByText("second@example.test", { exact: true })).toBeVisible();
    await expect(summary).not.toContainText(token);
    await summary.screenshot({ path: test.info().outputPath("profile-changes.png") });
    await summary.getByRole("button", { name: "Cancel" }).click();
    const change = (action: string, proposalRevision: string) => ({
        ...context,
        action,
        proposalId: proposal.id,
        proposalRevision,
        reason: "Independent review",
        requestId: randomUUID(),
    });
    expect((await post(change("submit", "1"))).status()).toBe(200);
    expect((await post(change("approve", "2"))).status()).toBe(403);
    const account = { email: randomUUID() + "@example.test", password: "Review " + randomUUID() };
    expect(
        (
            await page.request.post("/api/v1/admin/users", {
                headers,
                data: { ...account, displayName: "Settings reviewer", systemAdmin: true },
            })
        ).status(),
    ).toBe(201);
    const other = await browser.newContext({ baseURL: headers.Origin });
    try {
        const reviewer = await loginSession(other.request, headers.Origin, account);
        expect(
            (await other.request.post(api, { headers: reviewer.headers, data: change("approve", "2") })).status(),
        ).toBe(200);
    } finally {
        await other.close();
    }
    const published = await post(change("publish", "3"));
    expect(published.status()).toBe(200);
    const receipt = await published.json();
    const active = { group, expectedRevision: receipt.revision };
    await expect
        .poll(
            async () => {
                const instances = await (
                    await page.request.get(api, { params: { view: "consumers", roles: "api", statuses: "applied" } })
                ).json();
                return instances.items.some((item: { applied: string }) => item.applied === receipt.generation);
            },
            { timeout: 20000 },
        )
        .toBe(true);
    const migrate = {
        ...active,
        action: "migrate",
        requestId: randomUUID(),
        reason: "Already published",
        label: "Old deployment",
    };
    expect((await post(migrate)).status()).toBe(409);
    const redacted = await (await post({ ...active, action: "inspect" })).json();
    expect(redacted.profile.transport.auth.password).toBe("••••••••");
    const altered = { ...redacted.profile, host: "other.example.test" };
    expect((await post({ ...draft, ...active, profile: altered })).status()).toBe(422);
    const retry = { ...draft, ...active, profile: redacted.profile };
    const accepted = await post(retry);
    expect(accepted.status()).toBe(200);
    expect(await (await post(retry)).json()).toEqual(await accepted.json());
    expect((await read("profiles")).total).toBe(before[0].total + 1);
    await page.goto("/admin/config");
    await open();
    await expect(dialog.getByLabel("Password")).toHaveValue("••••••••");
    await dialog.getByRole("button", { name: "Test active connection (TCP)" }).click();
    await expect(dialog.getByRole("status")).toHaveText("Active TCP port is reachable");
    await dialog.getByRole("button", { name: "Cancel" }).click();
});
