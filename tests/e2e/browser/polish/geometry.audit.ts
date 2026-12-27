import { test, expect } from "../../support/interactive-test";
import { inspect, tableLabels } from "./inspect";
import { inspectFieldFrames, inspectGeometry } from "./geometry";

test("UUID inspection distinguishes a verified display name from raw and appended identifiers", async ({ page }) => {
    const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const suffix = "11111111-2222-4333-8444-555555555555";
    const name = "Device-" + suffix;
    const url = "http://127.0.0.1/api/v1/workspaces/" + id + "/devices";
    await page.route(url, (route) =>
        route.fulfill({
            json: {
                items: [
                    { runtimeId: id, name },
                    { runtimeId: id, name: "Device-" + id },
                    { runtimeId: id, name: "Device-" + id.toUpperCase() },
                    { runtimeId: id, name: suffix },
                ],
            },
        }),
    );
    const response = await page.goto(url);
    if (!response) throw Error("Missing device directory response");
    const labels = await tableLabels(response);
    expect(labels).toEqual([{ field: "device", text: name }]);
    await page.setContent(`
        <main><table data-vq-table class="vq-runtime-devices-table">
            <tbody><tr><td>1</td><td>${name}</td><td></td></tr></tbody>
        </table></main>
    `);
    const review = async () =>
        (await inspect(page, false, labels)).issues.filter((issue) => issue.startsWith("uuid-review"));
    expect((await inspect(page, false)).issues).toContain("uuid-review td");
    expect(await review()).toEqual([]);
    const cells = page.getByRole("cell");
    for (const raw of [id, suffix, "Device-" + id, name + " · " + id]) {
        await cells.nth(1).evaluate((cell, value) => (cell.textContent = value), raw);
        expect(await review()).toEqual(["uuid-review td"]);
    }
    await cells.nth(1).evaluate((cell, value) => (cell.textContent = value), name);
    await cells.nth(1).evaluate((cell) => cell.setAttribute("data-vq-identifier", ""));
    expect(await review()).toEqual(["uuid-review td"]);
    await cells.nth(1).evaluate((cell) => cell.removeAttribute("data-vq-identifier"));
    await cells.nth(2).evaluate((cell, value) => (cell.textContent = value), name);
    expect(await review()).toEqual(["uuid-review td"]);
    const notices = "http://127.0.0.1/api/v1/notifications";
    await page.route(notices, (route) =>
        route.fulfill({ json: { items: [{ id, workspaceName: "Workspace", planName: suffix }] } }),
    );
    const responseWithBarePlanId = await page.goto(notices);
    if (!responseWithBarePlanId) throw Error("Missing notification response");
    expect(await tableLabels(responseWithBarePlanId)).toEqual([]);
});

test("a UUID in a credential reference must belong to this authorized environment, role and column", async ({
    page,
}) => {
    const workspace = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const environment = "11111111-2222-4333-8444-555555555555";
    const version = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const suffix = "22222222-3333-4444-8555-666666666666";
    const reference = "sample-" + suffix;
    const origin = "http://127.0.0.1";
    const api = origin + "/api/v1/workspaces/" + workspace + "/resources/" + environment + "/draft";
    const detail = origin + "/resources/environments/" + environment + "?workspaceId=" + workspace;
    const role = { roleKey: "editor", secretRef: reference, secretVersionId: version };
    const content = { kind: "ENVIRONMENT", document: { roles: [role] } };
    const draft = { resourceId: environment, content };
    let status = 200;
    await page.route(api, (route) => route.fulfill({ status, json: draft }));
    await page.route(origin + "/resources/**", (route) => route.fulfill({ contentType: "text/html", body: "<main/>" }));
    const read = async (scope = workspace) => {
        const response = await page.goto(api);
        if (!response) throw Error("Missing draft response");
        return tableLabels(response, scope);
    };
    const labels = await read();
    expect(labels).toHaveLength(1);
    expect(JSON.stringify(labels)).not.toContain(reference);
    await page.goto(detail);
    await page.setContent(
        `
        <main><table data-vq-table aria-label="Business role identities">
            <thead><tr><th>#</th><th>Role key</th><th>Adapter</th>` +
            `<th>Secret reference</th><th>Credential</th></tr></thead>
            <tbody><tr><td>1</td><td>editor</td><td></td><td>${reference}</td><td></td></tr></tbody>
        </table></main>`,
    );
    const review = async () =>
        (await inspect(page, false, labels)).issues.filter((issue) => issue.startsWith("uuid-review"));
    const cells = page.getByRole("cell");
    const set = (index: number, value: string) =>
        cells.nth(index).evaluate((el, text) => (el.textContent = text), value);
    const flagged = ["uuid-review td"];
    expect(await review()).toEqual([]);
    await page.getByRole("table").evaluate((el) => el.setAttribute("aria-label", "业务角色身份"));
    await page
        .getByRole("columnheader")
        .nth(3)
        .evaluate((el) => (el.textContent = "凭证引用"));
    expect(await review()).toEqual([]);
    await set(1, "reader");
    expect(await review()).toEqual(flagged);
    await set(1, "editor");
    await page.getByRole("table").evaluate((el) => el.setAttribute("aria-label", "Other table"));
    expect(await review()).toEqual(flagged);
    await page.getByRole("table").evaluate((el) => el.setAttribute("aria-label", "业务角色身份"));
    await page
        .getByRole("columnheader")
        .nth(3)
        .evaluate((el) => (el.textContent = "凭证版本"));
    expect(await review()).toEqual(flagged);
    await page
        .getByRole("columnheader")
        .nth(3)
        .evaluate((el) => (el.textContent = "凭证引用"));
    for (const other of [version, suffix, "copy-" + reference, reference + " · " + version]) {
        await set(3, other);
        expect(await review()).toEqual(flagged);
    }
    await set(3, reference);
    await set(4, reference);
    expect(await review()).toEqual(flagged);
    await set(4, "");
    await page.evaluate((url) => history.replaceState({}, "", url), detail.replace(environment, version));
    expect(await review()).toEqual(flagged);
    await page.evaluate((url) => history.replaceState({}, "", url), detail.replace(workspace, version));
    expect(await review()).toEqual(flagged);
    await page.evaluate((url) => history.replaceState({}, "", url), detail + "&workspaceId=" + workspace);
    expect(await review()).toEqual(flagged);
    await page.evaluate((url) => history.replaceState({}, "", url), detail);
    await cells.nth(3).evaluate((cell) => cell.setAttribute("data-vq-identifier", ""));
    expect(await review()).toEqual(flagged);
    expect(await read(version)).toEqual([]);
    for (const invalid of [suffix, "sample-" + version.toUpperCase(), "sample-" + workspace, "sample-" + environment]) {
        role.secretRef = invalid;
        expect(await read()).toEqual([]);
    }
    role.secretRef = reference;
    content.kind = "DATASET";
    expect(await read()).toEqual([]);
    content.kind = "ENVIRONMENT";
    draft.resourceId = version;
    expect(await read()).toEqual([]);
    draft.resourceId = environment;
    status = 403;
    expect(await read()).toEqual([]);
});

test("HTTP version controls and JSON actions need more than matching frame dimensions", async ({ page }) => {
    await page.setContent(`
        <style>
            input, button {box-sizing:border-box; height:36px; border-radius:8px}
            .vq-compact-json {display:grid; grid-template-columns:180px 1fr; width:700px}
            .vq-json-add, .vq-json-member {grid-column:1/-1; display:flex}
            .vq-json-member {justify-content:flex-end}
        </style>
        <div class="vq-http-versions"><input><input></div>
        <div class="vq-http-credentials"><input><input></div>
        <div class="vq-value vq-compact-json">
            <div class="vq-field"><button role="combobox">Object</button></div>
            <div class="vq-json-add"><input><button>+</button></div>
            <div class="vq-json-member"><button class="vq-icon-button">−</button></div>
        </div>
    `);
    const check = () => page.locator("body").evaluate(inspectFieldFrames);
    expect(await check()).toEqual([
        "http-version-picker",
        "http-credential-picker",
        "json-add-row",
        "json-action-edge",
    ]);
    await page.locator(".vq-http-versions, .vq-http-credentials").evaluateAll((groups) => {
        for (const el of groups)
            el.innerHTML = '<div class="vq-workspace-picker"><input role="combobox"></div>'.repeat(2);
    });
    await page.addStyleTag({ content: ".vq-json-add {grid-column:2} .vq-json-add input {flex:1}" });
    await page.addStyleTag({ content: ".vq-value {border:1px solid gray}" });
    expect(await check()).toEqual(["json-group-frame"]);
    await page.addStyleTag({ content: ".vq-value {border:0}" });
    expect(await check()).toEqual([]);
});

test("table headings follow the theme across cells, nested labels and dropdowns", async ({ page }) => {
    await page.setContent(`
        <style>
            :root { --vq-muted: #667085 }
            :root[data-theme=dark] { --vq-muted: #98a2b3 }
            th, .vq-option-header { color: var(--vq-muted) }
            button { color: inherit }
            svg, tbody th, [role=combobox], .vq-field-required { color: blue }
        </style>
        <table><thead><tr>
            <th><span class="vq-field-required" aria-hidden="true">*</span>Name</th>
            <th><button>Sort<svg width="8" height="8"></svg></button></th>
            <th>Version <strong>V1</strong><button role="combobox">V2</button></th>
        </tr></thead><tbody><tr><th scope="row">Record</th></tr></tbody></table>
        <div class="vq-option-header" aria-hidden="true"><span>Status</span></div>
    `);
    const issues = async () => (await inspect(page, false)).issues.filter((rule) => rule.startsWith("header-color "));
    expect(await issues()).toEqual([]);
    await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
    expect(await issues()).toEqual([]);
    await page.addStyleTag({
        content: "thead th:first-child, th button, strong, .vq-option-header span { color: #344054 }",
    });
    expect((await issues()).sort()).toEqual([
        "header-color button",
        "header-color span",
        "header-color strong",
        "header-color th",
    ]);
});

test("skill file alignment detects sibling offsets while allowing folder indentation", async ({ page }) => {
    const row = '<button><svg width="15" height="15"></svg><span>File</span></button>';
    await page.setContent(
        `
        <style>
            button { display: flex; width: 180px; gap: 8px }
            details { padding-inline-start: 12px }
            button + button { margin-left: 8px }
        </style>
        <div class="vq-skill-preview"><nav>${row}` +
            `<details open><summary>Files</summary>${row}${row}</details></nav></div>
    `,
    );
    expect(await page.evaluate(inspectGeometry)).toEqual(
        expect.arrayContaining(["file-icon-start folder1 8px", "file-name-start folder1 8px"]),
    );
    await page.addStyleTag({ content: "button + button { margin-left: 0 }" });
    expect(await page.evaluate(inspectGeometry)).toEqual([]);
});

test("a drawer hint and the body gutters can drift independently of the frame", async ({ page }) => {
    await page.setContent(
        `<div data-vq-dialog="sheet" class="vq-sheet"` +
            ` style="position:fixed;inset:0 0 0 auto;width:425px">
        <div class="vq-sheet-header" style="padding:16px">` +
            `<h2 class="vq-sheet-title" style="font-size:12px">Details</h2></div>
        <p class="vq-sheet-desc" style="padding:0 16px;text-align:center">Hint</p>
        <div class="vq-sheet-body" style="padding:16px 14px">Body</div>
    </div>`,
    );
    const issues = (await inspect(page, false)).issues.join(" ");
    expect(issues).toContain("drawer-intro-start");
    expect(issues).toContain("drawer-padding");
    await page.addStyleTag({
        content: ".vq-sheet-desc{text-align:start!important}.vq-sheet-body{padding-inline:16px!important}",
    });
    expect((await inspect(page, false)).issues).toEqual([]);
});

test("dialog intro checks the text itself and leaves confirmation messages centered", async ({ page }) => {
    await page.setContent(`
        <div class="vq-workspace-dialog">
            <div class="vq-card-heading"><h2>Schema</h2></div>
            <div class="vq-dialog-description vq-dialog-intro" style="text-align:center"><span>Edit JSON</span></div>
        </div>
        <div class="vq-workspace-dialog" data-vq-confirmation>
            <div class="vq-card-heading"><h2>Confirm</h2></div>
            <div class="vq-dialog-description vq-workspace-key-hint" style="text-align:center">Continue?</div>
        </div>`);
    expect((await inspect(page, false)).issues.join(" ")).toMatch(/dialog-intro-start/);
    await page.locator(".vq-dialog-intro").evaluate((el) => el.removeAttribute("style"));
    expect((await inspect(page, false)).issues).toEqual([]);
});

for (const kind of ["declaration", "member"]) {
    test(kind + " layout catches relative drift, cramped hints and wasted action space", async ({ page }) => {
        const member = kind === "member";
        const field = (control: string, hint: string) =>
            `<div class="vq-field">${control}<span class="vq-field-hint">${hint}</span></div>`;
        const select = '<button class="vq-select-trigger">string</button>';
        await page.setContent(
            `<style>
    body,table{font:12px/18px sans-serif}
    table{width:800px;table-layout:fixed;border-spacing:0}` +
                `td,th{padding:4px;vertical-align:top;font-weight:400;text-align:left}
    .vq-fixture-member-table th{padding-left:0}
    .vq-fixture-member-table td:last-child{padding-right:0}
    .vq-fixture-member-entry{position:relative}
    .vq-fixture-member-entry button{position:absolute;right:0;top:0}
    .vq-field{display:grid;gap:4px}
    input,.vq-select-trigger{font:inherit;box-sizing:border-box;width:100%;height:36px;border-radius:8px;padding:0 12px}
    .vq-table-action-column{width:40px}
    .vq-icon-button{width:32px;height:32px;border:none;margin:2px}
    </style>
    <table data-vq-table class="${member ? "vq-fixture-member-table" : "vq-case-declaration-table"}">
    <tbody><tr><th>code</th><td>${select}</td><td class="${member ? "" : "vq-table-action-column"}"></td></tr></tbody>
    <tfoot><tr><th>${field("<input>", "Enter a unique field name.")}</th><td>${field(select, "Choose type.")}</td>
    <td class="${member ? "" : "vq-table-action-column"}">` +
                `<div class="${member ? "vq-fixture-member-entry" : ""}">` +
                `${member ? field("<input>", "Choose value.") : ""}` +
                `<button class="vq-icon-button">+</button></div></td></tr></tfoot></table>`,
        );
        const issues = async () => (await inspect(page, false)).issues.join(" ");
        expect(await issues()).toBe("");
        await page.addStyleTag({ content: "tfoot .vq-select-trigger{margin:1px 0 0}" });
        expect(await issues()).toBe("");
        await page.addStyleTag({
            content:
                "tfoot .vq-select-trigger{margin:2px} " +
                ".vq-table-action-column{width:100px;vertical-align:middle} " +
                "th{width:85px}.vq-fixture-member-table tfoot th{padding-left:4px}" +
                ".vq-fixture-member-table tfoot td:last-child{padding-right:44px}" +
                ".vq-fixture-member-entry button{top:10px}",
        });
        const actual = await issues();
        for (const rule of [
            "row-controls",
            "column-edges",
            "hint-start",
            "hint-gap",
            "action-center",
            ...(member ? ["member-left", "member-right"] : ["action-space"]),
            "cramped-hint",
        ])
            expect.soft(actual).toContain(rule);
    });
}
test("wrapped help can grow down in a constrained form without displacing its neighbour", async ({ page }) => {
    await page.setContent(
        `<style>` +
            `.vq-case-basics{width:320px;display:grid;grid-template-columns:1fr 1fr;gap:12px}` +
            `.vq-field{display:grid;align-content:start;gap:4px;min-width:0}` +
            `input{height:36px;border-radius:8px;box-sizing:border-box;width:100%}</style>
 <div class="vq-case-basics"><div class="vq-field"><span class="vq-field-label">Name</span>` +
            `<input><span class="vq-field-hint">` +
            `A long description that needs more than one line.</span></div>
 <div class="vq-field"><span class="vq-field-label">Type</span><input></div></div>`,
    );
    expect((await inspect(page, false)).issues).toEqual([]);
    await page.addStyleTag({ content: ".vq-field:last-child input{position:relative;top:3px;left:3px}" });
    expect((await inspect(page, false)).issues.join(" ")).toMatch(/row-controls/);
    expect((await inspect(page, false)).issues.join(" ")).toMatch(/label-start/);
});

test("member borders follow the parent selector even when both table cells are flush", async ({ page }) => {
    await page.setContent(
        `<style>
    table{width:400px;table-layout:fixed;border-spacing:0}
    td,th{padding:0}
    input,.vq-workspace-picker,.vq-select-trigger{box-sizing:border-box;` +
            `display:block;width:100%;height:36px;border-radius:8px}
    .vq-select-trigger{font-size:12px;padding:0 12px}
    .vq-typed-field{width:400px}
    </style>
    <div class="vq-typed-field">
    <div class="vq-field"><button class="vq-select-trigger">object</button></div>
    <table data-vq-table class="vq-fixture-member-table">
      <tfoot><tr><th><input></th><td><input></td><td><div class="vq-workspace-combobox">` +
            `<div class="vq-workspace-picker"><input></div></div></td></tr></tfoot>
    </table></div>`,
    );
    expect((await inspect(page, false)).issues).toEqual([]);
    await page.addStyleTag({
        content: ".vq-select-trigger{width:408px;margin-left:-4px}.vq-workspace-picker{width:calc(100% - 6px)}",
    });
    const issues = (await inspect(page, false)).issues;
    expect(issues).toContain("member-left table0/row0/col0 4px");
    expect(issues).toContain("member-right table0/row0/col2 10px");
});

test("editor actions must fit in the visible dialog, including at minimum viewport height", async ({ page }) => {
    await page.setContent(
        `<div data-vq-dialog="center"` +
            ` style="position:fixed;inset:0;margin:auto;padding:24px;` +
            `height:300px;width:450px;overflow:auto">
        <div class="vq-monaco-field" style="height:300px">JSON</div>
        <div class="vq-workspace-form-actions">Apply</div>
    </div>`,
    );
    expect((await inspect(page, false)).issues).toContain("editor-actions-overflow surface0");
    await page.locator(".vq-monaco-field").evaluate((node) => {
        node.style.height = "210px";
    });
    expect((await inspect(page, false)).issues).toEqual([]);
});

test("field checks detect fractional height and a single mismatched corner on the outer frame", async ({ page }) => {
    await page.setContent(
        `<style>
        input,.vq-user-search,.vq-select-trigger{box-sizing:border-box;` +
            `border:1px solid;height:36px;border-radius:8px;font-size:12px;padding:0 12px}
        .vq-user-search input{height:100%;border:0;border-radius:0}
    </style>
    <input><button class="vq-select-trigger">GET</button>
    <div class="vq-user-search"><input type="search"></div><textarea rows="3"></textarea>`,
    );
    expect((await inspect(page, false)).issues).toEqual([]);
    await page.addStyleTag({
        content:
            "body > input{height:35.75px}.vq-select-trigger{border-bottom-left-radius:10px}" +
            ".vq-user-search{height:38px}",
    });
    const issues = (await inspect(page, false)).issues;
    expect(issues.filter((issue) => issue.startsWith("control-height"))).toHaveLength(2);
    expect(issues.join(" ")).toContain("control-radius button");
});

test("nested editor groups allow separators and detect frames after disclosure", async ({ page }) => {
    await page.setContent(`<style>
        select {box-sizing:border-box;height:36px;padding:0 12px;border:1px solid;border-radius:8px}
        .vq-section {border-block-start:1px solid}
        .vq-item {border:1px solid}
    </style>
    <div class="vq-case-step-fields"><section class="vq-section"><select><option>GET</option></select></section></div>
    <details><summary>Steps</summary><div class="vq-item">Settings</div></details>`);
    expect((await inspect(page, false)).issues).toEqual([]);
    await page.locator("summary").press("Enter");
    await page.addStyleTag({ content: "select{border-top-right-radius:10px}" });
    const issues = (await inspect(page, false)).issues;
    expect(issues).toContain("nested-form-frame");
    expect(issues.join(" ")).toContain("control-radius select");
});
