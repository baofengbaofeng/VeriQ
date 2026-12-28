import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "../../support/interactive-test";
import { installed, signInAdministrator } from "../support/install-console";
import { acknowledgeOperation } from "../support/editor-fixture";

import { loginSession } from "../support/control-session";
import { consoleFixture, pageData } from "../support/mock-console";

const api = "/api/v1/admin/config";

async function expectDraftFields(page: Page) {
    const dialog = page.getByRole("dialog", { name: "Create draft" });
    await expect(dialog.getByRole("table", { name: "Setting details" })).toHaveCount(0);
    await expect(dialog.getByLabel("Configuration method")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Validate configuration" })).toHaveCount(0);
    await expect(dialog.locator("textarea").and(dialog.getByLabel("Reason for change"))).toBeVisible();
    for (const field of await dialog.locator('input:visible, textarea, [role="combobox"]:visible').all()) {
        await expect(field).toHaveAccessibleDescription(/\S/);
    }
}

test("configuration read failures can be retried and remain distinct from an empty result", async ({ page }) => {
    await consoleFixture(page);
    let fail = true;
    await page.route("**/api/v1/admin/config?*", (route) =>
        fail
            ? route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Read failed", requestId: "test" } })
            : route.fulfill({ json: { ...pageData(), rights: [] } }),
    );
    await page.goto("/admin/config");
    const table = page.getByRole("table", { name: "Settings" });
    await expect(table.getByRole("alert")).toContainText("Read failed");
    await expect(table).not.toContainText("No data");
    fail = false;
    await table.getByRole("button", { name: "Retry" }).click();
    await expect(table.getByRole("cell", { name: "No data" })).toBeVisible();
    await expect(table.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("searchbox", { name: "Search configuration keys" })).toBeFocused();
});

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
        "?view=groups&source=other",
        "?view=groups&source=unconfigured&source=database",
        "?view=consumers&source=unconfigured",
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
    expect(before.items.map((r: { group: string }) => r.group).sort()).toEqual(["OAUTH", "SMTP"]);
    const oauthRow = before.items.find((item: { group: string }) => item.group === "OAUTH");
    expect(oauthRow).toMatchObject({ revision: "0", value: "unconfigured" });
    expect(oauthRow).not.toHaveProperty("source");
    for (const view of ["groups", "history", "proposals", "profiles"]) {
        for (const source of ["database", "unconfigured", "deployment", ""]) {
            expect((await page.request.get(api, { params: { view, source } })).status()).toBe(422);
        }
    }
    for (const group of ["OAUTH", "SMTP"]) {
        const result = await page.request.post(api, {
            headers,
            data: {
                group,
                action: "migrate",
                requestId: randomUUID(),
                label: "Retired",
                reason: "Retired",
                expectedRevision: "0",
            },
        });
        expect(result.status()).toBe(422);
    }
    const proposals = await read("proposals");
    for (const group of [
        "EMPLOYEE_OAUTH",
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
    await expect(page.getByRole("columnheader", { name: "Source", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Filter", exact: true })).toHaveCount(0);
    const oauth = page.getByRole("row").filter({ has: page.getByText("OAUTH", { exact: true }) });
    await expect(oauth.getByText("OAuth", { exact: true })).toBeVisible();
    await expect(oauth.getByText("Not configured", { exact: true })).toHaveCount(1);
    await expect(oauth.getByRole("button", { name: "Migrate deployment settings" })).toHaveCount(0);
    await expect(page.getByText("EMPLOYEE_OAUTH", { exact: true })).toHaveCount(0);
    await oauth.getByRole("button", { name: "Create draft" }).click();
    const dialog = page.getByRole("dialog", { name: "Create draft" });
    await expect(dialog.getByLabel("Issuer", { exact: false })).toBeVisible();
    await expect(dialog.getByLabel("Subject mapping", { exact: false })).toBeVisible();
    await expectDraftFields(page);
    await dialog.getByRole("button", { name: "Cancel" }).click();
});

test("OAuth checks each draft attempt and preserves multiline input across rejected mappings", async ({ page }) => {
    await installed(page);
    const { user } = await signInAdministrator(page);
    const read = async (view: string) => (await page.request.get(api, { params: { view, group: "OAUTH" } })).json();
    const state = () => Promise.all(["groups", "profiles", "proposals", "history"].map(read));
    const before = await state();
    await page.goto("/admin/config");
    await page.getByRole("row").filter({ hasText: "OAUTH" }).getByRole("button", { name: "Create draft" }).click();
    const dialog = page.getByRole("dialog", { name: "Create draft" });
    const fields = {
        "Version name": "Sign-in " + randomUUID(),
        Issuer: "https://issuer.example.test",
        Audience: "veriq",
        "Client ID": "desktop",
        Scope: "profile",
        "JWKS URL": "https://issuer.example.test/keys",
        "Introspection URL": "https://issuer.example.test/token",
        "Introspection client ID": "probe",
        "Reason for change": "Update sign-in\nVerify account mapping",
    };
    for (const [name, value] of Object.entries(fields)) {
        await dialog.getByRole("textbox", { name, exact: true }).fill(value);
    }
    await dialog.getByLabel("Introspection secret").fill(randomUUID());
    const mapping = dialog.getByLabel("Subject mapping");
    const create = dialog.getByRole("button", { name: "Create draft" });
    const actions: string[] = [];
    page.on("request", (r) => {
        if (r.url().endsWith(api) && r.method() === "POST") actions.push(r.postDataJSON().action);
    });
    await mapping.fill("duplicate=first\nduplicate=second");
    await create.click();
    await acknowledgeOperation(page, /Each subject must be unique/, "failed");
    expect(actions).toEqual([]);
    await mapping.fill("user=invalid");
    await create.press("Enter");
    await acknowledgeOperation(page, /Check the configuration/, "failed");
    expect(actions).toEqual(["validate"]);
    expect(await state()).toEqual(before);
    await expect(mapping).toHaveValue("user=invalid");
    await expect(dialog.getByLabel("Reason for change")).toHaveValue(fields["Reason for change"]);
    await mapping.fill("user=" + user.accountId);
    await create.click();
    await acknowledgeOperation(page, /Configuration change saved/);
    expect(actions).toEqual(["validate", "validate", "configure"]);
    const [groups, profiles, proposals, history] = await state();
    expect(profiles.total).toBe(before[1].total + 1);
    expect(proposals.total).toBe(before[2].total + 1);
    expect(proposals.items[0]).toMatchObject({ status: "draft", reason: fields["Reason for change"] });
    expect(groups).toEqual(before[0]);
    expect(history).toEqual(before[3]);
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
        reason: "Test profile\nVerify delivery",
        profile,
    };
    for (const modified of [
        { label: " " },
        { label: null },
        { reason: " \n " },
        { reason: "first\tsecond" },
        { reason: "first\rsecond" },
        { reason: "x".repeat(321) },
        { group: "INVITATION_SMTP" },
        { group: "AUTO_ARCHIVE_DAYS" },
        { profile: null },
        { profile: {} },
        {
            profile: {
                ...profile,
                transport: { security: "starttls", auth: { username: "team", passwordEnv: "VERIQ_SMTP_PASSWORD" } },
            },
        },
        { profile: { ...profile, transport: { security: "starttls", auth: { username: "team" } } } },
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
    await expect(dialog.getByLabel("Host")).toBeVisible();
    await expectDraftFields(page);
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
    const actions: string[] = [];
    page.on("request", (r) => {
        if (r.url().endsWith(api) && r.method() === "POST") actions.push(r.postDataJSON().action);
    });
    await dialog.getByLabel("Host").fill("not a hostname");
    await create.click();
    await acknowledgeOperation(page, /Check the configuration/, "failed");
    expect(actions).toEqual(["validate"]);
    await expect(dialog.getByLabel("Reason for change")).toHaveValue(draft.reason);
    await expect(dialog.getByLabel("Password")).toHaveValue(token);
    expect(await Promise.all(["profiles", "proposals", "history"].map(read))).toEqual(before);
    await dialog.getByLabel("Host").fill(profile.host);
    await dialog.getByLabel("Sender email").fill("second@example.test");
    await expect(create).toBeEnabled();
    await dialog.screenshot({ path: test.info().outputPath("managed-draft.png") });
    await create.click();
    await acknowledgeOperation(page, /Configuration change saved/);
    expect(actions).toEqual(["validate", "validate", "configure"]);
    const proposals = await read("proposals");
    const proposal = proposals.items[0];
    expect(proposal).toMatchObject({ reviewRequired: true, status: "draft", reason: draft.reason });
    expect(JSON.stringify(proposals)).not.toContain(token);
    const review = await post({ ...context, action: "inspect", reference: proposal.candidate });
    expect(await review.json()).toMatchObject({
        profile: { from: "second@example.test", transport: { auth: { password: "••••••••" } } },
    });
    await expect(page.getByRole("tab", { name: "Proposals", exact: true })).toHaveAttribute("aria-selected", "true");
    async function preview(actor: Page, name: string) {
        const trigger = actor
            .getByRole("row")
            .filter({ hasText: group })
            .getByRole("button", { name, exact: true })
            .first();
        await trigger.click();
        const summary = actor.getByRole("dialog", { name, exact: true });
        await expect(summary.getByRole("button", { name: /Review profile changes|Hide profile details/ })).toHaveCount(
            0,
        );
        const changes = summary.getByRole("table", { name: "Profile changes" });
        await expect(changes.getByRole("columnheader")).toHaveText(["Field", "Current value", "Proposed value"]);
        await expect(changes.getByText("second@example.test", { exact: true })).toBeVisible();
        await expect(changes).toContainText("••••••••");
        await expect(summary).not.toContainText(token);
        if (name === "Submit for review")
            await summary.screenshot({ path: test.info().outputPath("profile-changes.png") });
        await summary.getByRole("button", { name: "Cancel" }).click();
        await expect(trigger).toBeFocused();
    }
    await preview(page, "Submit for review");
    await preview(page, "Withdraw");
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
        const second = await other.newPage();
        await second.goto("/admin/config?tab=proposals");
        await preview(second, "Reject");
        await preview(second, "Approve");
        expect(
            (await other.request.post(api, { headers: reviewer.headers, data: change("approve", "2") })).status(),
        ).toBe(200);
    } finally {
        await other.close();
    }
    await page.goto("/admin/config?tab=proposals");
    await preview(page, "Publish");
    const published = await post(change("publish", "3"));
    expect(published.status()).toBe(200);
    const receipt = await published.json();
    for (const view of ["groups", "history", "proposals", "profiles"]) {
        const row = (await read(view)).items[0];
        expect(row).toMatchObject({ value: proposal.candidate, revision: receipt.revision });
        expect(row).not.toHaveProperty("source");
    }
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
    expect((await post(migrate)).status()).toBe(422);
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

test("runtime history compares scoped revisions, retries inspection and restores the original row", async ({
    page,
}) => {
    await consoleFixture(page);
    const current = randomUUID();
    const previous = randomUUID();
    const revision = (version: string, candidate: string, reason: string) => ({
        id: randomUUID(),
        version,
        revision: "3",
        generation: version,
        risk: "restricted",
        group: "SMTP",
        actor: "publisher@example.test",
        createdAt: `2026-12-0${version}T08:15:00Z`,
        value: current,
        candidate,
        reason,
    });
    const history = [
        revision("3", current, "Latest"),
        revision("2", previous, "Previous"),
        { ...revision("1", current, "Initial configuration"), actor: "system" },
    ];
    let unavailable = true;
    let canInspect = true;
    const inspections: unknown[] = [];
    const searches: string[] = [];
    await page.route(`**${api}*`, (route) => {
        const request = route.request();
        const params = new URL(request.url()).searchParams;
        if (request.method() === "GET") {
            expect(params.get("view")).toBe("history");
            const search = params.get("q") ?? "";
            if (params.has("group")) {
                expect(params.get("group")).toBe("SMTP");
                searches.push(search);
            }
            const rows = history.filter((row) => row.reason.toLowerCase().includes(search.toLowerCase()));
            return route.fulfill({
                json: {
                    ...pageData(rows),
                    size: Number(params.get("size")),
                    rights: canInspect ? ["view", "rollback"] : ["view"],
                    generation: "3",
                },
            });
        }
        const body = request.postDataJSON();
        inspections.push(body);
        expect(request.method()).toBe("POST");
        expect([current, previous]).toContain(body.reference);
        expect(body).toEqual({ group: "SMTP", action: "inspect", expectedRevision: "3", reference: body.reference });
        if (unavailable && body.reference === previous)
            return route.fulfill({ status: 409, json: { code: "REVISION_CHANGED", message: "Stale revision" } });
        const host = body.reference === current ? "primary.example.test" : "backup.example.test";
        const profile = { host, port: 587, from: "sender@example.test", transport: { security: "starttls" } };
        return route.fulfill({ json: { profile } });
    });
    await page.goto("/admin/config?tab=history");
    await expect(page.getByRole("cell", { name: "System", exact: true })).toBeVisible();
    const base = page.getByRole("row").filter({ hasText: "Latest" });
    const opener = base.getByRole("button", { name: "Compare revisions" });
    await opener.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Compare revisions" });
    await expect(dialog.getByRole("columnheader", { name: "Base revision #3" })).toBeVisible();
    const picker = dialog.getByRole("combobox", { name: "Revision to compare" });
    const review = dialog.getByRole("button", { name: /Review profile changes|Hide profile details/ });
    await expect(review).toHaveCount(0);
    await picker.click();
    await expect(page.getByRole("option").filter({ hasText: "Latest" })).toHaveAttribute("aria-disabled", "true");
    await picker.fill("Previous");
    await expect(page.getByRole("option")).toHaveCount(1);
    await expect(page.getByRole("option")).toContainText("Previous");
    await picker.press("ArrowDown");
    await picker.press("Enter");
    expect(searches).toContain("Previous");
    const summary = dialog.locator(".vq-revision-summary").getByRole("status");
    await expect(summary).toHaveText("Different values");
    const value = dialog.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Value" }) });
    await expect(value).toHaveAttribute("data-changed", "true");
    await expect(value.getByRole("cell")).toHaveText([current, previous]);
    const identifiers = value.locator("[data-vq-identifier]");
    await expect(identifiers).toHaveCount(2);
    for (const identifier of await identifiers.all()) {
        await expect(identifier).toHaveCSS("font-family", /monospace/);
        await expect(identifier).toHaveCSS("font-weight", "400");
    }
    await expect(review).toHaveCount(0);
    const changes = dialog.getByRole("table", { name: "Profile changes" });
    await expect(changes.getByRole("alert")).toContainText("The revision changed. Refresh and retry");
    await expect(changes.locator("tbody tr")).toHaveCSS("height", "48px");
    unavailable = false;
    await changes.getByRole("button", { name: "Retry" }).click();
    const field = (name: string) =>
        changes.getByRole("row").filter({ has: page.getByRole("rowheader", { name, exact: true }) });
    const host = field("Host");
    await expect(host.getByRole("cell")).toHaveText(["primary.example.test", "backup.example.test"]);
    await expect(changes.locator("..")).toBeFocused();
    await expect(host).toHaveAttribute("data-changed", "true");
    await expect(field("Port").getByRole("cell")).toHaveText(["587", "587"]);
    await expect(field("Port")).not.toHaveAttribute("data-changed");
    await expect(review).toHaveCount(0);
    await picker.click();
    await page.getByRole("option").filter({ hasText: "Initial configuration" }).click();
    await expect(dialog.getByRole("cell", { name: "System", exact: true })).toBeVisible();
    await expect(summary).toHaveText("Same value");
    await expect(value.getByRole("cell")).toHaveText([current, current]);
    await expect(value).not.toHaveAttribute("data-changed");
    await expect(host.getByRole("cell")).toHaveText(["primary.example.test", "primary.example.test"]);
    await expect(host).not.toHaveAttribute("data-changed");
    await expect(review).toHaveCount(0);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await picker.click();
    await expect(page.getByRole("listbox")).toBeVisible();
    await picker.press("Escape");
    await expect(page.getByRole("listbox")).toBeHidden();
    await expect(picker).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
    expect(inspections).toHaveLength(5);
    canInspect = false;
    await page.reload();
    await opener.click();
    await picker.click();
    await page.getByRole("option").filter({ hasText: "Previous" }).click();
    await expect(value.getByRole("cell")).toHaveText([current, previous]);
    await expect(changes).toHaveCount(0);
    expect(inspections).toHaveLength(5);
});
