// Built React resource directory with the live Rust API and no intercepted requests.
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
    context.setDefaultTimeout(15000);
    const page = await context.newPage();
    const button = (root, name) => root.getByRole("button", { name, exact: true });
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill("admin@example.test");
    await page.getByLabel("Password").fill(process.env.VERIQ_ADMIN_PASSWORD);
    await button(page, "Sign in").click();
    await expect(page.locator(".vq-account-sessions-table .vq-account-session-current")).toBeVisible({
        timeout: 12000,
    });
    const key = "CASE_" + randomUUID().toUpperCase();
    await page.goto("/resources/cases");
    await button(page, /^(?:新建用例|New case)$/).click();
    const submit = button(page, /^(?:创建资源|Create resource)$/);
    const form = page.locator("form").filter({ has: submit });
    await form.getByLabel(/^(?:标识|Key)$/, { exact: true }).fill(key.toLowerCase());
    await form.getByLabel(/^(?:名称|Name)$/, { exact: true }).fill(key);
    const created = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/resources"));
    await submit.click();
    const reply = await created;
    assert.equal(reply.status(), 201);
    const resource = await reply.json();
    assert.equal(resource.key, key);
    assert.equal(resource.caseSummary.draftStepCount, 1);
    const draftPath = "/resources/" + resource.id + "/draft";
    const first = page.waitForResponse((r) => r.url().endsWith(draftPath));
    await button(page, /^(?:确定|OK)$/).click();
    const draft = await (await first).json();
    assert.equal(draft.content.document.caseKey, key);
    const heading = page.getByRole("main").getByRole("heading", { name: key, exact: true, level: 1 });
    await expect(heading).toBeVisible({ timeout: 12000 });
    const loaded = page.waitForResponse((r) => r.url().endsWith(draftPath));
    await page.reload();
    assert.deepEqual(await (await loaded).json(), draft);
    await expect(heading).toBeVisible();
    await page.goto("/resources/cases");
    const search = page.getByLabel(/^(?:搜索名称或标识|Search name or key)$/).first();
    for (const [q, count] of [
        ["missing_" + key, 0],
        [key, 1],
    ]) {
        const done = page.waitForResponse(
            (r) => r.url().includes("/resources?") && new URL(r.url()).searchParams.get("q") === q,
        );
        await search.fill(q);
        assert.equal((await (await done).json()).total, count);
        await expect(page.getByRole("row", { name: new RegExp(key) })).toHaveCount(count);
    }
    console.log("PASS real React resource creation, persisted draft detail, reload and directory search");
    const catalogKey = "CATALOG_" + randomUUID().toUpperCase();
    // Separate author and publisher sessions. The receipt alone cannot authorize publication.
    const workspace = new URL(reply.url()).pathname.split("/")[4];
    const post = async (path, data, token, status = 200) => {
        const response = await fetch(new URL("/api/v1/" + path, baseURL), {
            method: "POST",
            headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
            body: JSON.stringify(data),
        });
        assert.equal(response.status, status, path);
        return response.json();
    };
    const admin = await post("login", { email: "admin@example.test", password: process.env.VERIQ_ADMIN_PASSWORD });
    const user = { email: randomUUID() + "@example.test", password: randomUUID() };
    const invite = await post(
        "workspaces/" + workspace + "/identity/invite",
        { email: user.email, role: "EDITOR" },
        admin.token,
    );
    await post("identity/accept-invite", { token: invite.token, password: user.password });
    const author = await browser.newPage({ baseURL, locale: "en-US" });
    author.setDefaultTimeout(15000);
    await author.goto("/login");
    await author.getByRole("textbox", { name: "Email" }).fill(user.email);
    await author.getByLabel("Password").fill(user.password);
    await button(author, "Sign in").click();
    await expect(author.locator(".vq-account-sessions-table .vq-account-session-current")).toBeVisible({
        timeout: 12000,
    });
    await author.goto("/resources/element-catalogs");
    await button(author, "New element catalog").click();
    const create = button(author, "Create resource");
    const entry = author.locator("form").filter({ has: create });
    await entry.getByLabel("Key", { exact: true }).fill(catalogKey);
    await entry.getByLabel("Name", { exact: true }).fill(catalogKey);
    const catalogCreated = author.waitForResponse(
        (r) => r.url().endsWith("/resources") && r.request().method() === "POST",
    );
    await create.click();
    const catalog = await (await catalogCreated).json();
    await button(author, "OK").click();
    const title = { name: catalogKey, exact: true, level: 1 };
    await expect(author.getByRole("heading", title)).toBeVisible({ timeout: 12000 });
    await expect(button(author, "Publish version")).toBeDisabled();
    const draftUrl = author.url();
    await page.goto(draftUrl);
    const ok = button(page, /^(?:确定|OK)$/);
    await expect(page.getByRole("heading", title)).toBeVisible({ timeout: 12000 });
    await expect(button(page, /^(?:编译校验|Compile and validate)$/)).toHaveCount(0);
    const editor = await post("login", user);
    const publishPath = "workspaces/" + workspace + "/resources/" + catalog.id + "/publish";
    const receipt = page.waitForResponse((r) => r.url().endsWith("/validation-receipt"), { timeout: 60000 });
    const publication = page.waitForResponse((r) => r.url().endsWith("/publish") && r.request().method() === "POST", {
        timeout: 60000,
    });
    await button(page, /^(?:发布版本|Publish version)$/).click();
    const proof = await (await receipt).json();
    assert.equal(proof.resourceId, catalog.id);
    assert.equal(proof.compilerTrust, "MANAGED");
    const published = await publication;
    assert.equal(published.status(), 201);
    assert.equal(published.request().postDataJSON().validationReceiptId, proof.id);
    await post(publishPath, published.request().postDataJSON(), editor.token, 403);
    const version = await published.json();
    assert.equal(version.versionNo, 1);
    await expect(page.getByRole("dialog").filter({ hasText: /发布成功|Version published/ })).toBeVisible();
    await ok.click();
    const reload = page.waitForResponse((r) => r.url().endsWith("/resources/" + catalog.id));
    await page.reload();
    const latest = await (await reload).json();
    assert.equal(latest.latestVersionId, version.id);
    assert.equal(latest.status, "PUBLISHED");
    const authorReload = author.waitForResponse((r) => r.url().endsWith("/resources/" + catalog.id));
    await author.reload();
    assert.equal((await (await authorReload).json()).latestVersionId, version.id);
    await expect(button(author, "Publish version")).toBeDisabled();
    console.log(
        "PASS original React editor submission, separate publisher validation, denied author publish and immutable reload",
    );

    const datasetKey = "DATA_" + randomUUID().toUpperCase();
    const field = { type: "string", required: true, nullable: false };
    const rows = ["keep", "discard"].map((key) => ({ key, values: { name: key, note: "sample" } }));
    const dataset = await post(
        "workspaces/" + workspace + "/resources",
        {
            kind: "DATASET",
            key: datasetKey,
            name: datasetKey,
            content: {
                kind: "DATASET",
                document: {
                    schemaVersion: "2.0",
                    shape: "TABLE",
                    fields: { name: field, note: field },
                    source: { kind: "STATIC", rows },
                },
            },
        },
        admin.token,
        201,
    );
    await page.goto("/resources/datasets/" + dataset.id + "?workspaceId=" + workspace);
    const removeRow = /^(删除行|Remove row)$/;
    const removeField = /^(删除字段|Remove field)$/;
    const dialog = page.getByRole("dialog");
    for (const label of [removeRow, removeField]) {
        const actions = button(page, label);
        await expect(actions).toHaveCount(2);
        await actions.last().click();
        await button(dialog, /^(取消|Cancel)$/).click();
        await expect(actions).toHaveCount(2);
        await actions.last().click();
        await button(dialog, label).click();
        await expect(actions).toHaveCount(1);
    }
    await button(page, /^(保存草稿|Save draft)$/).click();
    await ok.click();
    const persisted = page.waitForResponse((r) => r.url().endsWith("/resources/" + dataset.id + "/draft"));
    await page.reload();
    const saved = (await (await persisted).json()).content.document;
    assert.deepEqual(saved.fields, { name: field });
    assert.deepEqual(saved.source.rows, [{ key: "keep", values: { name: "keep" } }]);
    await expect(button(page, removeRow)).toHaveCount(1);
    await expect(button(page, removeField)).toHaveCount(1);
    console.log("PASS dataset row and field cancellation, removal, saved values and reload");
} finally {
    await browser.close();
}
