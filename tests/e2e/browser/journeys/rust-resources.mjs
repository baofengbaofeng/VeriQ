// Built React resource directory with the live Rust API and no intercepted requests.
import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { buffer } from "node:stream/consumers";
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
    // Parallel journeys may create or revoke other workspaces while the browser is running.
    const { workspaceId: workspace, key: workspaceKey } = await post(
        "workspaces",
        { requestId: randomUUID(), name: "Step attachments " + randomUUID().slice(-12) },
        admin.token,
    );
    const scope = "?workspaceId=" + workspace;
    // Directory pages use the tab's current selection. Confirm it before any resource write.
    const directory = async (tab, path) => {
        await tab.goto(path + scope);
        const picker = tab.getByRole("banner").locator('input[role="combobox"][data-workspace-id]');
        await expect(picker).toBeVisible();
        if ((await picker.getAttribute("data-workspace-id")) !== workspace) {
            await picker.fill(workspaceKey);
            await tab
                .getByRole("option")
                .and(tab.locator(`[data-workspace-id="${workspace}"]`))
                .click();
        }
        await expect(picker).toHaveAttribute("data-workspace-id", workspace);
    };
    const key = "CASE_" + randomUUID().toUpperCase();
    await directory(page, "/resources/cases");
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
    assert.equal(resource.workspaceId, workspace);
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
    await directory(page, "/resources/cases");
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
    await directory(author, "/resources/element-catalogs");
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
        "PASS original React editor submission, separate publisher validation, denied author publish " +
            "and immutable reload",
    );

    await checkStepFile(page, workspace, resource, draft, catalogKey, version);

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

// Uploading creates an immutable file. Editing a step and saving the parent draft are separate decisions.
async function checkStepFile(page, workspace, resource, initial, catalogKey, version) {
    const root = "/api/v1/workspaces/" + workspace;
    const draft = root + "/resources/" + resource.id + "/draft";
    const library = root + "/attachment-library";
    const name = "step-" + randomUUID().slice(-12) + ".txt";
    const text = "VeriQ step attachment · 合成样本 " + randomUUID();
    const bytes = Buffer.from(text);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const match = (path, method) => (r) => r.request().method() === method && new URL(r.url()).pathname === path;
    const button = (parent, name) => parent.getByRole("button", { name, exact: true });
    const drawer = page.getByRole("dialog", { name: /^(步骤配置|Step configuration)$/ });
    const open = button(page, /^(编辑步骤|Edit step) open$/);
    const action = drawer.getByRole("combobox", { name: /^(动作|Action)$/ });
    const pickerName = /^(从附件库选择|Select from library)$/;
    const picker = page.getByRole("dialog", { name: pickerName });
    const row = picker.getByRole("row").filter({ hasText: name });
    const selected = drawer.getByRole("list", { name: /^(已选文件|Selected files)$/ });
    const cancel = button(drawer, /^(取消|Cancel)$/);
    const choose = async (field, label) => {
        await field.click();
        await page.getByRole("listbox").getByRole("option", { name: label, exact: true }).click();
    };
    const configure = async () => {
        await choose(
            page.getByRole("combobox", { name: /^(元素目录版本|Catalog version)$/ }),
            catalogKey + " · v" + version.versionNo,
        );
        await open.press("Enter");
        await choose(action, /^(上传文件|Upload file)$/);
        await choose(drawer.getByRole("combobox", { name: /^(元素 Key|Element key)$/ }), "name");
    };
    const reload = async () => {
        const read = page.waitForResponse(match(draft, "GET"));
        await page.reload();
        const result = await read;
        assert.equal(result.status(), 200);
        await expect(open).toBeVisible();
        return result.json();
    };
    let saves = 0;
    const countSave = (request) => {
        if (request.method() === "PUT" && new URL(request.url()).pathname === draft) saves++;
    };
    page.on("request", countSave);
    const save = async (revision) => {
        await button(drawer, /^(保存|Save)$/).press("Enter");
        await expect(drawer).toBeHidden();
        const saved = page.waitForResponse(match(draft, "PUT"));
        await button(page, /^(保存草稿|Save draft)$/).click();
        const response = await saved;
        assert.equal(response.status(), 200);
        const result = await response.json();
        assert.equal(result.revision, revision);
        await button(page, /^(确定|OK)$/).click();
        assert.deepEqual(await reload(), result);
        return result.content.document;
    };
    await page.goto("/resources/cases/" + resource.id + "?workspaceId=" + workspace);
    await configure();
    const upload = page.waitForResponse(match(root + "/step-files", "POST"));
    await drawer.locator('input[type="file"]').setInputFiles({ name, mimeType: "text/plain", buffer: bytes });
    const filed = await upload;
    assert.equal(filed.status(), 200);
    const file = await filed.json();
    assert.equal(file.name, name);
    assert.equal(file.sizeBytes, bytes.length);
    assert.equal(file.sha256, digest);
    assert.ok(file.versionId);
    await expect(selected.getByRole("listitem")).toHaveText(name);
    await cancel.press("Enter");
    await expect(drawer).toBeHidden();
    assert.deepEqual(await reload(), initial);
    assert.equal(saves, 0);

    const openLibrary = async (references) => {
        await button(drawer, pickerName).press("Enter");
        const list = page.waitForResponse(
            (r) => match(library, "GET")(r) && new URL(r.url()).searchParams.get("q") === name,
        );
        await picker.getByRole("searchbox", { name: /^(搜索文件名|Search filenames)$/ }).fill(name);
        const response = await list;
        assert.equal(response.status(), 200);
        assert.equal(new URL(response.url()).searchParams.get("reusable"), "true");
        const result = await response.json();
        assert.equal(result.total, 1);
        assert.equal(result.items[0].id, file.versionId);
        assert.equal(result.items[0].references, references);
        await expect(row).toBeVisible();
    };
    await configure();
    await openLibrary(0);
    const metadata = page.waitForResponse(match(root + "/step-files/" + file.versionId, "GET"));
    await button(row, /^(使用此版本|Use this version)$/).press("Enter");
    assert.deepEqual(await (await metadata).json(), file);
    await expect(selected.getByRole("listitem")).toHaveText(name);
    await expect(button(drawer, pickerName)).toBeFocused();
    assert.equal(saves, 0);
    const stored = await save(initial.revision + 1);
    assert.equal(stored.catalogVersionId, version.id);
    assert.equal(stored.steps[0].action, "upload");
    assert.equal(stored.steps[0].target, "name");
    assert.deepEqual(stored.steps[0].value, ["step-files/" + file.versionId]);
    assert.equal(saves, 1);

    await open.press("Enter");
    await expect(selected.getByRole("listitem")).toHaveText(name);
    const preview = button(selected, /^(附件预览|Attachment preview)$/);
    const content = page.waitForResponse(match(library + "/" + file.versionId + "/content", "GET"));
    await preview.press("Enter");
    assert.deepEqual(await (await content).body(), bytes);
    const viewer = page.getByRole("dialog").filter({ hasText: text });
    await expect(viewer).toBeVisible();
    const downloaded = page.waitForEvent("download");
    await button(viewer, /^(下载|Download)$/).press("Enter");
    const download = await downloaded;
    assert.equal(download.suggestedFilename(), name);
    assert.deepEqual(await buffer(await download.createReadStream()), bytes);
    await page.keyboard.press("Escape");
    await expect(preview).toBeFocused();
    await openLibrary(1);
    const references = page.waitForResponse(match(library + "/" + file.versionId + "/references", "GET"));
    await button(row, /^(引用关系|References)$/).press("Enter");
    const refs = await (await references).json();
    assert.equal(refs.total, 1);
    assert.equal(refs.items[0].kind, "CASE");
    assert.equal(refs.items[0].targetId, resource.id);
    assert.equal(refs.items[0].revision, 0);
    await expect(page.getByRole("link", { name: new RegExp(resource.key) })).toHaveAttribute(
        "href",
        new RegExp(resource.id),
    );
    await page.keyboard.press("Escape");
    await expect(row).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await button(selected, /^(删除第 1 行|Remove row 1)$/).click();
    await expect(selected).toHaveCount(0);
    await cancel.click();
    await expect(drawer).toBeHidden();
    assert.deepEqual((await reload()).content.document, stored);
    assert.equal(saves, 1);
    await open.press("Enter");
    await expect(selected.getByRole("listitem")).toHaveText(name);
    await choose(action, /^(打开页面|Navigate)$/);
    const restored = await save(initial.revision + 2);
    assert.deepEqual(restored.steps, initial.content.document.steps);
    assert.equal(saves, 2);
    await open.press("Enter");
    await choose(action, /^(上传文件|Upload file)$/);
    await openLibrary(0);
    await page.keyboard.press("Escape");
    await cancel.click();
    await expect(drawer).toBeHidden();
    page.off("request", countSave);
    console.log(
        "PASS live React step file cancellation, library selection, draft reference, preview, download and removal",
    );
}
