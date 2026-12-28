import { tableDownload } from "../support/table-download";
import { expectTabContentGap } from "../support/console-controls";
import { resizeDrawer } from "../support/resize-drawer";
import { captureUploads } from "../support/attachment-uploads";
import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import type { PlatformComponents } from "@veriq/contracts";
import { expect, test, type Locator, type Page } from "../../support/interactive-test";
import { consoleFixture, pageData, workspace } from "../support/mock-console";

const workspacePath = `/api/v1/workspaces/${workspace.id}`;
const runId = "44444444-4444-4444-8444-444444444444";
const defectId = "55555555-5555-4555-8555-555555555555";
const runPath = `${workspacePath}/runs/${runId}`;
const reportPath = `/reports?workspaceId=${workspace.id}&runId=${runId}#system-logs`;
const time = "2026-06-30T12:30:00Z";

const sourceRepository = { url: "https://source.example.test/project.git", ref: "main" };
const connectionsPath = `${workspacePath}/quality/evidence-connections`;
const sshConnection = {
    id: "77777777-7777-4777-8777-777777777777",
    name: "Checkout log",
    kind: "SSH",
    enabled: true,
    revision: 3,
    credentialConfigured: true,
    settings: { host: "checkout.example.test", port: 22, username: "veriq", paths: ["/logs/checkout.log"] },
};
const header = {
    run: { id: runId, state: "FINISHED", source: "MANUAL", outcome: "FAILED" },
    statistics: { caseCount: 1, firstPassCount: 0, retryPassCount: 0, infrastructureErrorCount: 1 },
    gateAtExecution: { passed: true },
    gateNow: { passed: true },
};
const defect = {
    id: defectId,
    title: "Checkout failure",
    description: "Checkout finished without a receipt.",
    state: "OPEN",
    caseExecutionId: defectId,
    revision: 1,
    createdAt: time,
};

type RepairContext = PlatformComponents["schemas"]["DefectRepairContextDTO"];
async function defectFixture(
    page: Page,
    repositoryEvidence: RepairContext["repositoryEvidence"] = [],
    knowledgeRepository: RepairContext["knowledgeRepository"] = null,
    failFirstRead = false,
) {
    await page.route(`**${workspacePath}/test-defects**`, (route) => {
        const pathname = new URL(route.request().url()).pathname;
        const data = (value: unknown) => route.fulfill({ json: value });
        if (pathname.endsWith("/repair-context") && failFirstRead) {
            failFirstRead = false;
            return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Repair unavailable" } });
        }
        if (pathname.endsWith("/repair-context"))
            return data({
                defectId,
                runId,
                sourceRepository,
                knowledgeRepository,
                logCount: 4,
                suggestedActions: ["COMPARE_FAILED_STEP", "CHECK_SOURCE_REF", "VERIFY_WITH_RETEST"],
                repositoryEvidence,
            });
        return data(pathname.endsWith(defectId) ? defect : pageData([defect]));
    });
    await page.goto(`/quality/test-defects?workspaceId=${workspace.id}`);
    await page
        .getByRole("row", { name: new RegExp(defect.title) })
        .getByRole("button", { name: /View test defect|查看测试缺陷/ })
        .click();
}

test("retrying the repair context keeps keyboard navigation inside the recovered section", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    await defectFixture(page, [], null, true);
    const context = page.getByRole("region", { name: "Repair context" });
    await expect(context.getByRole("alert")).toContainText("Repair unavailable");
    await expect(context.getByRole("link")).toHaveCount(0);
    await context.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect(context.getByRole("table")).toBeVisible();
    await expect(context).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(context.getByRole("link", { name: sourceRepository.url, exact: true })).toBeFocused();
});

test("defect filters use the server query and the row action edits in the same drawer", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    await page.addInitScript(() => localStorage.setItem("veriq.theme", "dark"));
    await page.route("**/api/v1/account/preferences", (route) =>
        route.fulfill({ json: { sorts: {}, timeZone: "Asia/Shanghai" } }),
    );
    let current = { ...defect, issueKey: "QA-27" };
    const root = `${workspacePath}/test-defects`;
    await page.route(`**${root}**`, (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const data = (value: unknown) => route.fulfill({ json: value });
        if (url.pathname === root) return data(pageData([current]));
        if (url.pathname.endsWith("/repair-context")) {
            return data({ defectId, runId, logCount: 0, suggestedActions: [], repositoryEvidence: [] });
        }
        if (request.method() === "PATCH") {
            expect(request.postDataJSON()).toEqual({ issueKey: "QA-28", revision: 1 });
            current = { ...current, issueKey: "QA-28", revision: 2 };
        }
        return data(current);
    });
    const requestsList = (matches: (params: URLSearchParams) => boolean) =>
        page.waitForRequest((request) => {
            const url = new URL(request.url());
            return url.pathname === root && matches(url.searchParams);
        });
    await page.goto(`/quality/test-defects?workspaceId=${workspace.id}`);
    await expect(page.getByRole("heading", { name: "Test defects", exact: true })).toHaveClass("vq-visually-hidden");
    await expect(page.getByRole("button", { name: "Create test defect" }).locator("svg")).toBeVisible();
    const search = page.getByRole("searchbox", { name: "Search defect titles or external issue keys" });
    const searched = requestsList((params) => params.get("q") === "QA-27");
    await search.fill("QA-27");
    await searched;
    const filter = page.getByRole("button", { name: "Filter", exact: true });
    await filter.click();
    const dates = page.getByRole("dialog", { name: "Filter test defects" });
    await expect(dates.getByRole("group", { name: "Registration dates", exact: true })).toBeVisible();
    for (const [label, choices] of [
        ["Status", ["Open", "In progress"]],
        ["Source execution type", ["Manual test execution", "Automated case execution"]],
    ] as const) {
        const field = dates.getByRole("combobox", { name: label, exact: true });
        for (const name of choices) {
            if ((await field.getAttribute("aria-expanded")) !== "true") await field.click();
            await page.getByRole("option", { name, exact: true }).click();
        }
        for (const name of choices) {
            await expect(page.getByRole("option", { name, exact: true, selected: true })).toBeVisible();
        }
        await field.press("Escape");
    }
    async function setDate(name: string, isoDate: string) {
        const group = dates.getByRole("group", { name, exact: true });
        const [year, month, day] = isoDate.split("-");
        for (const [part, value] of Object.entries({ year, month, day })) {
            const segment = group.locator(`[role="spinbutton"][data-type="${part}"]`);
            await segment.focus();
            await segment.pressSequentially(requirePresent(value));
        }
    }
    await setDate("Start date", "2026-07-01");
    await setDate("End date", "2026-06-30");
    await dates.getByRole("button", { name: "Apply filters" }).click();
    await expect(dates.getByRole("group", { name: "Start date", exact: true })).toHaveAttribute("data-invalid", "true");
    await setDate("Start date", "2026-06-30");
    const filtered = requestsList((params) => params.has("fromAt"));
    await dates.getByRole("button", { name: "Apply filters" }).click();
    const params = new URL((await filtered).url()).searchParams;
    expect(Object.fromEntries(params)).toEqual({
        page: "1",
        size: "10",
        q: "QA-27",
        state: "IN_PROGRESS,OPEN",
        source: "AUTOMATED,MANUAL",
        fromAt: "2026-06-29T16:00:00.000Z",
        toAt: "2026-06-30T16:00:00.000Z",
    });
    const reset = requestsList(
        (params) =>
            !params.has("q") &&
            !params.has("state") &&
            !params.has("source") &&
            !params.has("fromAt") &&
            !params.has("toAt"),
    );
    await page.getByRole("button", { name: "All", exact: true }).click();
    await reset;
    await expect(search).toHaveValue("");
    const row = page.getByRole("row", { name: /Checkout failure/ });
    const titleCell = row.getByRole("rowheader", { name: defect.title });
    const rowNumber = row.locator(".vq-table-row-number");
    const bodyColor = () => rowNumber.evaluate((element) => getComputedStyle(element).backgroundColor);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    const normalColor = await bodyColor();
    await expect(titleCell).toHaveCSS("background-color", normalColor);
    await expect(titleCell).toHaveCSS("border-bottom-width", "0px");
    await titleCell.hover();
    const hoverColor = await bodyColor();
    expect(hoverColor).not.toEqual(normalColor);
    await expect(titleCell).toHaveCSS("background-color", hoverColor);
    await expect(row.getByRole("button", { name: defect.title })).toHaveCount(0);
    const view = row.getByRole("button", { name: "View test defect" });
    await view.click();
    const drawer = page.locator(".vq-sheet").and(page.getByRole("dialog", { name: "Test defect details" }));
    await expect(drawer.getByText("QA-27", { exact: true })).toBeVisible();
    const actions = drawer.locator(".vq-test-defect-detail-actions");
    const logs = actions.getByRole("link", { name: "View system logs" });
    const agent = actions.getByRole("button", { name: "Analyze defect with Agent" });
    const edit = actions.getByRole("button", { name: "Edit", exact: true });
    await expect(logs).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(logs).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
    await expect(agent).toHaveClass(/vq-btn-secondary/);
    await expect(logs).toHaveCSS("text-decoration-line", "none");
    const [bar, logsBox, agentBox, editBox] = await Promise.all(
        [actions, logs, agent, edit].map((item) => item.boundingBox()),
    );
    if (!bar || !logsBox || !agentBox || !editBox) throw new Error("Expected all defect actions to be visible");
    expect(logsBox.y).toBe(editBox.y);
    expect(agentBox.y).toBe(editBox.y);
    expect(logsBox.x).toBeGreaterThanOrEqual(bar.x - 1);
    expect(editBox.x + editBox.width).toBeCloseTo(bar.x + bar.width, 0);
    await edit.click();
    const editor = page.locator(".vq-sheet").and(page.getByRole("dialog", { name: "Edit test defect" }));
    await expect(editor.locator(".vq-test-defect-form-actions")).toHaveCSS("justify-content", /end$/);
    const issueKey = editor.getByLabel("External issue key");
    await expect(issueKey).toBeFocused();
    await issueKey.fill("Discarded draft");
    await editor.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
    await expect(edit).toBeFocused();
    await edit.press("Enter");
    await expect(issueKey).toHaveValue("QA-27");
    await issueKey.fill("QA-28");
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    const success = page.getByRole("dialog").filter({ hasText: "Test defect updated" });
    await success.getByRole("button", { name: "OK", exact: true }).click();
    await expect(drawer.getByText("QA-28", { exact: true })).toBeVisible();
    await expect(edit).toBeFocused();
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(view).toBeFocused();
    await expect(row.getByText("QA-28", { exact: true })).toBeVisible();
});

for (const language of ["zh", "en"] as const) {
    test(`defect attachment selection aligns file icons, previews and removal actions (${language})`, async ({
        page,
    }) => {
        const zh = language === "zh";
        await consoleFixture(page, language, "OWNER");
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), zh ? "light" : "dark");
        await page.route(`**${workspacePath}/test-defects**`, (route) => route.fulfill({ json: pageData() }));
        await page.goto(`/quality/test-defects?workspaceId=${workspace.id}`);
        const title = zh ? "登记测试缺陷" : "Create test defect";
        await page.getByRole("button", { name: title }).click();
        const drawer = page.getByRole("dialog", { name: title });
        const files = drawer.getByLabel(zh ? "缺陷附件" : "Defect attachments");
        const selected = drawer.getByRole("list", { name: zh ? "已选文件" : "Selected files" });
        const defectTitle = drawer.getByLabel(zh ? "缺陷标题" : "Defect title");
        await defectTitle.fill("Refund notes");
        await files.setInputFiles({ name: "empty.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) });
        await expect(files).toHaveAttribute("aria-invalid", "true");
        await expect(selected).toHaveCount(0);
        const omit = drawer.getByRole("button", { name: zh ? "不添加附件" : "Continue without attachments" });
        await omit.press("Enter");
        await expect(omit).toHaveCount(0);
        await expect(files).toBeFocused();
        await expect(files).toHaveValue("");
        expect(await files.evaluate((input: HTMLInputElement) => input.checkValidity())).toBe(true);
        await expect(defectTitle).toHaveValue("Refund notes");
        const names = [
            "01-订单退款业务规则.md",
            "02-refund.xlsx",
            "03-退款回调与资金核对.docx",
            "04-" + "退款异常分支".repeat(6) + ".xmind",
        ];
        await files.setInputFiles(
            names.map((name) => ({ name, mimeType: "text/plain", buffer: Buffer.from("Refund notes") })),
        );
        const rows = selected.getByRole("listitem");
        await expect(rows).toHaveText(names);
        await expect(selected).toHaveCSS("list-style-type", "none");
        await expect(selected).toHaveCSS("border-width", "1px");
        await expect(selected).toHaveCSS("border-radius", "8px");
        await expect(rows.first()).toHaveCSS("border-top-width", "0px");
        await expect(rows.nth(1)).toHaveCSS("border-top-width", "1px");
        const icons = rows.locator(":scope > svg use");
        for (const [index, id] of ["code", "table", "nav-document", "nav-workflow"].entries()) {
            await expect(icons.nth(index)).toHaveAttribute("href", new RegExp(`#${id}$`));
        }
        await resizeDrawer(drawer, "narrow");
        const buttons = selected.getByRole("button", { name: zh ? "附件预览" : "Attachment preview" });
        const remove = selected.getByRole("button", { name: zh ? /^删除第/ : /^Remove row/ });
        await expect(buttons).toHaveCount(names.length);
        await expect(remove).toHaveCount(names.length);
        const bounds = requirePresent(await files.boundingBox());
        for (const [index, name] of names.entries()) {
            const filename = requirePresent(await rows.nth(index).getByText(name, { exact: true }).boundingBox());
            const preview = requirePresent(await buttons.nth(index).boundingBox());
            const icon = requirePresent(await rows.nth(index).locator(":scope > svg").boundingBox());
            expect(icon.x).toBeCloseTo(bounds.x + 13, 0);
            expect(filename.x).toBeCloseTo(icon.x + icon.width + 8, 0);
            const trash = requirePresent(await remove.nth(index).boundingBox());
            expect(trash.x + trash.width).toBeCloseTo(bounds.x + bounds.width - 9, 0);
            expect(preview.x + preview.width + 8).toBeCloseTo(trash.x, 0);
            expect(filename.y + filename.height / 2).toBeCloseTo(preview.y + preview.height / 2, 0);
        }
        const longName = rows.last().getByText(names[3]);
        await expect(longName).toHaveCSS("text-overflow", "ellipsis");
        await longName.focus();
        await expect(page.getByRole("tooltip")).toHaveText(names[3]);
        expect(await selected.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
        await buttons.first().press("Enter");
        const preview = page.getByRole("dialog", { name: names[0] });
        await expect(preview.frameLocator("iframe").getByText("Refund notes")).toBeVisible();
        // Reproduce a new focus destination before the preview's deferred focus restoration.
        await page.getByLabel(zh ? "缺陷附件" : "Defect attachments").evaluate((input) => {
            const preview = document.querySelector(".vq-attachment-preview");
            if (!preview) throw new Error("Missing attachment preview");
            const observer = new MutationObserver(() => {
                if (preview.isConnected) return;
                observer.disconnect();
                input.focus();
            });
            observer.observe(document.body, { childList: true, subtree: true });
        });
        await page.keyboard.press("Escape");
        await expect(preview).toHaveCount(0);
        await page.evaluate(
            () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
        );
        await expect(files).toBeFocused();
        await remove.nth(1).press("Enter");
        await expect(rows).toHaveText([names[0], names[2], names[3]]);
        await expect(files).toBeFocused();
        expect(
            await files.evaluate((node: HTMLInputElement) => Array.from(node.files ?? [], (file) => file.name)),
        ).toEqual([names[0], names[2], names[3]]);
        for (let i = 0; i < 3; i++) await remove.first().click();
        await expect(files).toHaveValue("");
        await expect(selected).toHaveCount(0);
    });
}

test("defect registration opens a drawer from the list and the execution link", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    await page.addInitScript(() => localStorage.setItem("veriq.theme", "light"));
    const root = `${workspacePath}/test-defects`;
    const title = "Track missing receipt";
    const uploads = await captureUploads(page, "DEFECT");
    const manualId = "11111111-aaaa-4111-8111-111111111111";
    const olderId = "22222222-aaaa-4222-8222-222222222222";
    let created: typeof defect | undefined;
    await page.route(`**${root}**`, (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname.endsWith("/execution-options")) {
            const params = url.searchParams;
            if (params.get("source") === "AUTOMATED") {
                expect(params.get("executionId")).toBe(defectId);
                return route.fulfill({
                    json: pageData([{ id: defectId, title: "Checkout run", outcome: "FAILED" }]),
                });
            }
            expect(params.get("source")).toBe("MANUAL");
            const search = params.get("q");
            const older = params.get("page") === "2";
            const option = older
                ? { id: olderId, title: "Older manual run", outcome: "BLOCKED" }
                : { id: manualId, title: "Refund manual run", outcome: "FAILED" };
            return route.fulfill({ json: { ...pageData([option]), totalPages: search ? 1 : 2 } });
        }
        if (request.method() !== "POST") {
            return route.fulfill({ json: pageData(created ? [created] : []) });
        }
        expect(uploads).toHaveLength(1);
        expect(request.postDataJSON()).toEqual({
            title,
            description: "The checkout did not return a receipt.",
            attachments: [{ name: "keep.txt", ...uploads[0] }],
            issueKey: "",
            caseExecutionId: defectId,
            requestId: expect.any(String),
        });
        created = { ...defect, title };
        return route.fulfill({ json: created });
    });
    const path = `/quality/test-defects?workspaceId=${workspace.id}`;
    const create = page.getByRole("button", { name: "Create test defect", exact: true });
    const drawer = page.getByRole("dialog", { name: "Create test defect" }).and(page.locator(".vq-sheet"));
    await page.goto(path);
    await create.click();
    await expect(drawer.getByRole("combobox", { name: "Source execution type" })).toContainText(
        "Manual test execution",
    );
    const source = drawer.getByRole("combobox", { name: "Source execution ID", exact: true });
    await source.click();
    await expect(page.getByRole("option", { name: /Refund manual run/ })).toBeVisible();
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(page.getByRole("option", { name: /Older manual run/ })).toBeVisible();
    await page.getByRole("button", { name: "Load less", exact: true }).click();
    await expect(page.getByRole("option", { name: /Older manual run/ })).toHaveCount(0);
    const searched = page.waitForRequest((request) => new URL(request.url()).searchParams.get("q") === "Refund");
    await source.fill("Refund");
    await searched;
    await page.getByRole("option", { name: /Refund manual run/ }).click();
    await expect(source).toHaveValue(new RegExp(manualId.slice(-12)));
    await drawer.getByRole("combobox", { name: "Source execution type" }).click();
    await page.getByRole("option", { name: "Automated case execution" }).click();
    await expect(source).toHaveValue("");
    await drawer.getByLabel("Defect title").fill(title);
    const description = drawer.getByLabel("Defect description");
    const submit = drawer.getByRole("button", { name: "Create test defect" });
    await description.fill("   ");
    await submit.click();
    await expect(description).toBeFocused();
    await description.fill("A receipt is missing.");
    await expect(description).not.toHaveAttribute("aria-invalid", "true");
    await submit.click();
    await expect(source).toBeFocused();
    await expect(source).toHaveAttribute("aria-invalid", "true");
    await drawer.getByRole("button", { name: "Cancel" }).click();
    await expect(create).toBeFocused();
    await page.goto(`${path}&caseExecutionId=${defectId}`);
    await expect(drawer.getByRole("combobox", { name: "Source execution type" })).toContainText(
        "Automated case execution",
    );
    await expect(source).toHaveValue(new RegExp(`Checkout run.*${defectId.slice(-12)}`));
    await expect(drawer.locator(".vq-test-defect-form-actions")).toHaveCSS("justify-content", /end$/);
    await drawer.getByLabel("Defect title").fill(title);
    await drawer.getByLabel("Defect description").fill("The checkout did not return a receipt.");
    await drawer.getByLabel("Defect attachments").setInputFiles([
        { name: "omit.txt", mimeType: "text/plain", buffer: Buffer.from("Omit") },
        { name: "keep.txt", mimeType: "text/plain", buffer: Buffer.from("Keep") },
    ]);
    await drawer.getByRole("button", { name: "Remove row 1" }).click();
    expect(uploads).toHaveLength(0);
    await drawer.getByRole("button", { name: "Create test defect" }).click();
    const confirmation = page.getByRole("dialog").filter({ hasText: "Test defect created" });
    await confirmation.getByRole("button", { name: "OK", exact: true }).click();
    await expect(drawer).toHaveCount(0);
    await expect(page).toHaveURL(path);
    await expect(page.getByRole("rowheader", { name: title })).toBeVisible();
    await expect(page.getByRole("rowheader", { name: title })).toHaveCSS("border-bottom-width", "0px");
});

test("defect editing requires a selected passing execution before closing", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    const root = `${workspacePath}/test-defects`;
    const retestId = "99999999-aaaa-4999-8999-999999999999";
    let record = { ...defect, state: "READY_FOR_RETEST" };
    const writes: unknown[] = [];
    await page.route(`**${root}**`, (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const data = (value: unknown) => route.fulfill({ json: value });
        if (url.pathname.endsWith("/execution-options")) {
            expect(url.searchParams.get("defectId")).toBe(defectId);
            expect(url.searchParams.has("source")).toBe(false);
            return data(pageData([{ id: retestId, title: "Checkout after correction", outcome: "PASSED" }]));
        }
        if (url.pathname === root) return data(pageData([record]));
        if (url.pathname.endsWith("/repair-context")) return data({ defectId, logCount: 0, suggestedActions: [] });
        if (request.method() === "PATCH") {
            writes.push(request.postDataJSON());
            record = { ...record, state: "CLOSED", revision: 2 };
        }
        return data(record);
    });
    await page.goto(`/quality/test-defects?workspaceId=${workspace.id}`);
    await page.getByRole("button", { name: "View test defect" }).click();
    await page
        .getByRole("dialog", { name: "Test defect details" })
        .getByRole("button", { name: "Edit", exact: true })
        .click();
    const drawer = page.getByRole("dialog", { name: "Edit test defect" });
    await drawer.getByRole("combobox", { name: "Status" }).click();
    await page.getByRole("option", { name: "Closed", exact: true }).click();
    const retest = drawer.getByRole("combobox", { name: "Retest execution ID", exact: true });
    const save = drawer.getByRole("button", { name: "Save", exact: true });
    await save.click();
    await expect(retest).toHaveAttribute("aria-invalid", "true");
    await expect(retest).toBeFocused();
    expect(writes).toEqual([]);
    await retest.fill("Checkout");
    await expect(retest).not.toHaveAttribute("aria-invalid", "true");
    const option = page.getByRole("option", { name: /Checkout after correction/ });
    const cells = option.locator(":scope > span");
    await expect(cells).toHaveText(["Checkout after correction", "Passed", retestId.slice(-12)]);
    expect(await cells.last().evaluate((cell) => cell.scrollWidth <= cell.clientWidth)).toBe(true);
    await option.click();
    await expect(retest).toHaveValue(new RegExp(retestId.slice(-12)));
    await save.click();
    await page
        .getByRole("dialog")
        .filter({ hasText: "Test defect updated" })
        .getByRole("button", { name: "OK" })
        .click();
    expect(writes).toEqual([{ revision: 1, state: "CLOSED", retestCaseExecutionId: retestId }]);
});

for (const language of ["zh", "en"]) {
    test(`sensitivity confirmation keeps a 5:3 frame and wraps the warning in ${language}`, async ({ page }) => {
        await consoleFixture(page, language);
        const methods: string[] = [];
        await page.route(`**${workspacePath}/quality/evidence-policy`, (route) => {
            methods.push(route.request().method());
            return route.fulfill({ json: { sensitive: true, revision: 2 } });
        });
        await page.goto("/workspaces?tab=evidence-sources");
        const sensitive = page.getByRole("checkbox", {
            name: /测试数据包含敏感信息|Test data contains sensitive information/,
        });
        await expect(sensitive).toBeChecked();
        await sensitive.press("Space");
        const dialog = page.getByRole("dialog", { name: /确认取消敏感数据保护|Disable sensitive data protection/ });
        const description = dialog.locator(".vq-dialog-description");
        await expect(description).toContainText("Playwright");
        await expect(dialog).toHaveCSS("padding", "24px");
        for (const [width, height] of [
            [1280, 800],
            [1920, 1080],
            [2560, 1440],
        ] as const) {
            await page.setViewportSize({ width, height });
            const box = requirePresent(await dialog.boundingBox());
            expect(box.height).toBeCloseTo(240, 0);
            expect(box.width).toBeCloseTo((box.height * 5) / 3, 1);
            await expect(description).toHaveCSS("text-align", "start");
            expect(await description.evaluate((node) => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
            await expect(dialog.locator(".vq-workspace-form-actions")).toBeInViewport({ ratio: 1 });
        }
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(sensitive).toBeChecked();
        expect(methods).toEqual(["GET"]);
    });
}

test("workspace evidence validates the repository URL before saving the selected source branch", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    const writes: unknown[] = [];
    await page.route(`**${connectionsPath}**`, (route) => {
        if (route.request().method() === "GET") return route.fulfill({ json: pageData([]) });
        const change = route.request().postDataJSON();
        writes.push(change);
        return route.fulfill({
            json: { ...change, id: sshConnection.id, revision: 1, credentialConfigured: false },
        });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    const settings = page.getByRole("tabpanel", { name: "Evidence sources" });
    await expect(settings.getByRole("tab", { name: "Log connections" })).toHaveAttribute("aria-selected", "true");
    await settings.getByRole("tab", { name: "Git repositories" }).click();
    await settings.getByRole("button", { name: "Add Git repository" }).click();
    const source = page.getByRole("tabpanel", { name: "Source code repository" });
    await source.getByRole("textbox", { name: "Connection name" }).fill("Source");
    const url = source.getByRole("textbox", { name: "Repository URL", exact: true });
    const save = source.getByRole("button", { name: "Save connection" });
    await url.fill("http://source.example.test/project.git");
    await source.getByRole("textbox", { name: "Branch", exact: true }).fill("release");
    await save.click();
    await expect(url).toHaveAttribute("aria-invalid", "true");
    expect(writes).toEqual([]);
    await url.fill(sourceRepository.url);
    await save.click();
    await expect(page.getByText("Evidence connection saved", { exact: true })).toBeVisible();
    expect(writes).toEqual([
        expect.objectContaining({
            kind: "GIT",
            name: "Source",
            settings: expect.objectContaining({
                url: sourceRepository.url,
                role: "SOURCE",
                branch: "release",
            }),
        }),
    ]);
    await page.getByRole("button", { name: "OK", exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
});

test("log connections search and paginate through the workspace API", async ({ page }) => {
    await consoleFixture(page, "zh");
    const reads: Record<string, string>[] = [];
    await page.route(`**${connectionsPath}?*`, (route) => {
        const query = new URL(route.request().url()).searchParams;
        reads.push(Object.fromEntries(query));
        const size = Number(query.get("size"));
        const number = Number(query.get("page"));
        const matches =
            query.get("group") === "LOG"
                ? Array.from({ length: 11 }, (_, i) => ({
                      ...sshConnection,
                      id: sshConnection.id.slice(0, -2) + String(i).padStart(2, "0"),
                      name: i === 10 ? "第二页日志" : i ? "Checkout log " + i : "Checkout log",
                  }))
                : [];
        const rows = matches.slice((number - 1) * size, number * size);
        return route.fulfill({
            json: {
                ...pageData(rows),
                size,
                page: number,
                total: matches.length,
                totalPages: Math.ceil(matches.length / size),
            },
        });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    const logs = page.getByRole("region", { name: "日志连接", exact: true });
    await expect(logs.getByRole("cell", { name: "Checkout log", exact: true })).toBeVisible();
    await logs.getByRole("searchbox", { name: "搜索日志连接" }).fill("checkout");
    await expect.poll(() => reads).toContainEqual({ group: "LOG", page: "1", size: "10", q: "checkout" });
    await logs.getByRole("button", { name: "2", exact: true }).click();
    await expect(logs.getByRole("cell", { name: "第二页日志", exact: true })).toBeVisible();
    expect(reads).toContainEqual({ group: "LOG", page: "2", size: "10", q: "checkout" });
    expect(reads.some((request) => request.kind === "GIT")).toBe(false);
    const [download] = await Promise.all([
        page.waitForEvent("download"),
        logs.getByRole("button", { name: "下载", exact: true }).click(),
    ]);
    const sheet = await tableDownload(page, download);
    expect(reads).toContainEqual({ group: "LOG", page: "1", size: "100", q: "checkout" });
    expect(sheet).toHaveLength(12);
    expect(sheet.flat()).toContain("第二页日志");
    expect(sheet.flat().join("\n")).toContain("/logs/checkout.log@checkout.example.test:22");
    expect(sheet.flat()).toContain("Checkout log");
    expect(sheet.flat().join("\n")).not.toContain(sshConnection.id.slice(0, -2));
    expect(sheet.flat().join("\n")).not.toContain(sshConnection.settings.username);
    await logs.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("menuitem", { name: "连接类型" }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "SSH 日志文件" }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect.poll(() => reads).toContainEqual({ kind: "SSH", page: "1", size: "10", q: "checkout" });
    await logs.getByRole("button", { name: "查看全部", exact: true }).click();
    await expect(logs.getByRole("cell", { name: "Checkout log", exact: true })).toBeVisible();
    await expect(logs.getByRole("searchbox", { name: "搜索日志连接" })).toHaveValue("");
    await page.getByRole("tab", { name: "Git 仓库" }).click();
    await expect.poll(() => reads).toContainEqual({ kind: "GIT", page: "1", size: "10" });
});

test("evidence check gives safe recovery instructions for each source", async ({ page }) => {
    await consoleFixture(page, "zh");
    const examples = [
        ["LOCAL", { paths: ["/sample.log"] }, 502, "EVIDENCE_LOG_NOT_FOUND", "请核对绝对路径"],
        [
            "ELK",
            { url: "https://search.example.test", indices: ["test"] },
            502,
            "EVIDENCE_SEARCH_AUTH_FAILED",
            "HTTP 401",
        ],
        ["SSH", sshConnection.settings, 502, "EVIDENCE_SOURCE_UNAVAILABLE", "主机指纹"],
        [
            "GIT",
            { url: "https://git.example.test/example", branch: "main", role: "SOURCE" },
            502,
            "EVIDENCE_SOURCE_UNAVAILABLE",
            "分支名称",
        ],
        [
            "DATABASE",
            {
                engine: "MYSQL",
                host: "db.example.test",
                database: "sample",
                port: 3306,
                objects: [],
                environmentId: runId,
            },
            502,
            "DATABASE_EVIDENCE_UNAVAILABLE",
            "请核对地址、端口、数据库名称和只读账号凭据",
        ],
    ] as const;
    const rows = examples.map(([kind, settings], index) => ({
        ...sshConnection,
        kind,
        settings,
        id: sshConnection.id.slice(0, -1) + index,
        name: "Check " + kind,
    }));
    await page.route(`**${connectionsPath}**`, (route) => {
        const url = new URL(route.request().url());
        if (route.request().method() === "GET") {
            const kind = url.searchParams.get("kind");
            return route.fulfill({
                json: pageData(
                    rows.filter((row) => (kind ? row.kind === kind : !["GIT", "DATABASE"].includes(row.kind))),
                ),
            });
        }
        const index = rows.findIndex((row) => url.pathname.endsWith("/" + row.id + "/check"));
        const [, , status, code] = examples[index];
        return route.fulfill({ status, json: { code, message: "upstream-private-text", requestId: runId } });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    for (const [kind, , , , expected] of examples) {
        if (kind === "GIT" || kind === "DATABASE")
            await page.getByRole("tab", { name: kind === "GIT" ? "Git 仓库" : "数据库连接" }).click();
        await page.getByRole("button", { name: "测试连接 Check " + kind }).click();
        const dialog = page.getByRole("dialog", { name: "操作失败" });
        await expect(dialog).toContainText(expected);
        await expect(dialog).not.toContainText("upstream-private-text");
        await dialog.getByRole("button", { name: "确定" }).click();
    }
});

test("evidence check distinguishes disabled connections from missing records", async ({ page }) => {
    await consoleFixture(page);
    let disabled = true;
    await page.route(`**${connectionsPath}**`, (route) => {
        if (route.request().method() === "GET")
            return route.fulfill({ json: pageData([{ ...sshConnection, enabled: false }]) });
        return route.fulfill({
            status: disabled ? 409 : 404,
            json: {
                code: disabled ? "EVIDENCE_CONNECTION_DISABLED" : "NOT_FOUND",
                message: "private details",
                requestId: runId,
            },
        });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    const check = page.getByRole("button", { name: "Test connection Checkout log" });
    const dialog = page.getByRole("dialog", { name: "Operation failed" });
    await check.click();
    await expect(dialog).toContainText("Enable connection");
    await dialog.getByRole("button", { name: "OK" }).click();
    disabled = false;
    await check.click();
    await expect(dialog).toContainText("Refresh the list");
    await expect(dialog).not.toContainText("Enable connection");
});

test("ordinary edits preserve the existing SSH credential and check the saved connection", async ({ page }) => {
    await consoleFixture(page);
    const writes: unknown[] = [];
    let connection = sshConnection;
    await page.route(`**${connectionsPath}**`, (route) => {
        const url = new URL(route.request().url());
        if (route.request().method() === "GET") {
            const rows = url.searchParams.get("group") === "LOG" ? [connection] : [];
            return route.fulfill({ json: pageData(rows) });
        }
        const body = route.request().postDataJSON();
        writes.push({ method: route.request().method(), path: url.pathname, body });
        if (url.pathname.endsWith("/check")) return route.fulfill({ json: { status: "OK" } });
        connection = { ...sshConnection, name: body.name, revision: 4 };
        return route.fulfill({ json: connection });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    await page.getByRole("button", { name: "Edit connection Checkout log" }).click();
    const form = page.getByRole("dialog", { name: "Edit evidence connection" });
    await expect(form.getByLabel("SSH private key", { exact: true })).toHaveValue("");
    await form.getByRole("textbox", { name: "Connection name" }).fill("Main checkout log");
    await form.getByRole("button", { name: "Save connection" }).click();
    await expect(page.getByText("Evidence connection saved", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await page.getByRole("button", { name: "Test connection Main checkout log" }).click();
    await expect(page.getByText("Connection check passed", { exact: true })).toBeVisible();
    expect(writes).toEqual([
        {
            method: "PUT",
            path: `${connectionsPath}/${sshConnection.id}`,
            body: {
                name: "Main checkout log",
                kind: "SSH",
                enabled: true,
                revision: 3,
                settings: { host: "checkout.example.test", port: 22, username: "veriq", paths: ["/logs/checkout.log"] },
            },
        },
        { method: "POST", path: `${connectionsPath}/${sshConnection.id}/check`, body: {} },
    ]);
});

test("restoring the original SSH destination allows keeping its credential", async ({ page }) => {
    await consoleFixture(page);
    const writes: unknown[] = [];
    await page.route(`**${connectionsPath}**`, (route) => {
        if (route.request().method() === "GET") {
            const query = new URL(route.request().url()).searchParams;
            return route.fulfill({ json: pageData(query.get("group") === "LOG" ? [sshConnection] : []) });
        }
        writes.push(route.request().postDataJSON());
        return route.fulfill({ json: { ...sshConnection, revision: 4 } });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    await page.getByRole("button", { name: "Edit connection Checkout log" }).click();
    const form = page.getByRole("dialog", { name: "Edit evidence connection" });
    const host = form.getByRole("textbox", { name: "SSH host", exact: true });
    const save = form.getByRole("button", { name: "Save connection" });
    await host.fill("replacement.example.test");
    await save.click();
    await expect(form.getByRole("textbox", { name: "SSH private key", exact: true })).toHaveAttribute(
        "aria-invalid",
        "true",
    );
    expect(writes).toEqual([]);
    await host.fill(sshConnection.settings.host);
    await expect(form.getByRole("textbox", { name: "SSH private key", exact: true })).not.toHaveAttribute(
        "aria-invalid",
        "true",
    );
    await save.click();
    await expect(page.getByText("Evidence connection saved", { exact: true })).toBeVisible();
    expect(writes).toEqual([
        { name: "Checkout log", kind: "SSH", enabled: true, revision: 3, settings: sshConnection.settings },
    ]);
});

test("Elasticsearch authentication changes require a new secret and do not return it to the form", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    const writes: Record<string, unknown>[] = [];
    let connection = {
        id: sshConnection.id,
        name: "Search logs",
        kind: "ELK",
        enabled: true,
        revision: 1,
        credentialConfigured: true,
        settings: { url: "https://elk.example.test", indices: ["service-a", "service-b"] },
    };
    await page.route(`**${connectionsPath}**`, (route) => {
        const request = route.request();
        if (request.method() === "GET")
            return route.fulfill({
                json: pageData(new URL(request.url()).searchParams.get("kind") === "GIT" ? [] : [connection]),
            });
        const { secret, ...body } = request.postDataJSON();
        writes.push({ ...body, secret });
        connection = { ...connection, ...body, revision: connection.revision + 1 };
        return route.fulfill({ json: connection });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    const open = page.getByRole("button", { name: "Edit connection Search logs", exact: true });
    const form = page.getByRole("dialog", { name: "Edit evidence connection" });
    await open.click();
    const method = form.getByRole("combobox", { name: "Elasticsearch authentication" });
    await expect(method).toContainText("API Key");
    await expect(form.getByRole("textbox", { name: "API Key", exact: true })).toHaveValue("");
    await method.click();
    await page.getByRole("option", { name: "Username and password", exact: true }).click();
    await form.getByRole("textbox", { name: "Elasticsearch username", exact: true }).fill("collector");
    const password = form.getByRole("textbox", { name: "Password", exact: true });
    await form.getByRole("button", { name: "Save connection" }).click();
    await expect(password).toHaveAttribute("aria-invalid", "true");
    expect(writes).toEqual([]);
    await password.fill("synthetic password:only");
    await form.getByRole("button", { name: "Save connection" }).click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    expect(writes[0]).toMatchObject({
        settings: { auth: "BASIC", username: "collector" },
        secret: "synthetic password:only",
    });
    await open.click();
    await expect(password).toHaveValue("");
    await form.getByRole("textbox", { name: "Connection name", exact: true }).fill("Renamed logs");
    await form.getByRole("button", { name: "Save connection" }).click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    expect(writes[1].secret).toBeUndefined();
});

test("database evidence objects focus invalid fields and return to the connection draft on dismissal", async ({
    page,
}) => {
    await consoleFixture(page);
    const writes: string[] = [];
    await page.route(`**${connectionsPath}**`, (route) => {
        const method = route.request().method();
        if (method !== "GET") writes.push(method);
        return route.fulfill({ json: pageData() });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    await page.getByRole("tab", { name: "Database connections", exact: true }).click();
    const create = page.getByRole("button", { name: "Add database connection" });
    await create.press("Enter");
    const connection = page.getByRole("dialog", { name: "Add database connection" });
    const add = connection.getByRole("button", { name: "Add evidence object" });
    await add.press("Enter");
    const object = page.getByRole("dialog", { name: "Add evidence object" });
    await object.getByRole("textbox", { name: "Table or collection" }).fill("payment");
    await object.getByRole("textbox", { name: "Correlation field" }).fill("runId");
    const fields = object.getByRole("textbox", { name: "Returned fields" });
    const save = object.getByRole("button", { name: "Save", exact: true });
    await fields.fill("total,total");
    await save.press("Enter");
    await expect(fields).toBeFocused();
    await expect(fields).toHaveAttribute("aria-invalid", "true");
    await fields.fill("total,state,payment_id,external_customer_id,settlement_currency,settlement_time");
    await save.press("Enter");
    await expect(add).toBeFocused();
    const objects = connection.getByRole("table", { name: "Evidence objects", exact: true });
    const headers = objects.getByRole("columnheader");
    for (const header of [headers.first(), headers.nth(1), headers.last()]) {
        await expect(header).toHaveCSS("position", "sticky");
    }
    const firstObject = objects.getByRole("cell", { name: "payment", exact: true });
    const start = requirePresent(await firstObject.boundingBox()).x;
    const distance = await objects.evaluate((table) => {
        const viewport = table.parentElement;
        if (!viewport) throw new Error("Missing evidence table viewport");
        viewport.scrollLeft = viewport.scrollWidth;
        return viewport.scrollLeft;
    });
    expect(distance).toBeGreaterThan(0);
    expect(requirePresent(await firstObject.boundingBox()).x).toBeCloseTo(start, 0);
    const rules = connection.getByRole("button", { name: "Verification rules for payment" });
    await rules.press("Enter");
    const verification = page.getByRole("dialog", { name: "Verification rules" });
    await verification.getByRole("button", { name: "Add verification rule" }).click();
    await expect(verification.getByRole("textbox", { name: "Rule name" })).toBeFocused();
    await verification.getByRole("textbox", { name: "Rule name" }).fill("Amount check");
    await verification.getByRole("textbox", { name: "Expected value" }).fill("42");
    await verification.getByRole("button", { name: "Add verification rule" }).click();
    const cell = verification.getByRole("cell", { name: "Amount check", exact: true });
    await expect(cell).toHaveCSS("position", "sticky");
    await cell.press("F2");
    await verification.getByRole("textbox", { name: "Rule name" }).first().fill("Discard");
    await verification.getByRole("button", { name: "Cancel" }).click();
    await expect(cell).toBeFocused();
    await cell.dblclick();
    await verification.getByRole("textbox", { name: "Rule name" }).first().fill("Amount due");
    await verification.getByRole("button", { name: "Save verification rule" }).press("Enter");
    await expect(verification.getByRole("cell", { name: "Amount due", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(rules).toBeFocused();
    const remove = connection.getByRole("button", { name: "Remove object · payment" });
    await remove.press("Enter");
    await expect(page.getByRole("dialog", { name: "Remove object" })).toContainText("payment");
    await page.keyboard.press("Escape");
    await expect(remove).toBeFocused();
    await connection.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await expect(create).toBeFocused();
    expect(writes).toEqual([]);
});

test("long database object and rule names leave editable cells reachable between pinned columns", async ({ page }) => {
    await consoleFixture(page);
    await page.route(`**${connectionsPath}**`, (route) => {
        expect(route.request().method()).toBe("GET");
        return route.fulfill({ json: pageData() });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    await page.getByRole("tab", { name: "Database connections", exact: true }).click();
    await page.getByRole("button", { name: "Add database connection" }).press("Enter");
    const connection = page.getByRole("dialog", { name: "Add database connection" });
    await expect(connection).toHaveCSS("width", "425px");
    await connection.getByRole("button", { name: "Add evidence object" }).press("Enter");
    const object = page.getByRole("dialog", { name: "Add evidence object" });
    const objectName = "W".repeat(63);
    await object.getByRole("textbox", { name: "Table or collection" }).fill(objectName);
    await object.getByRole("textbox", { name: "Correlation field" }).fill("runId");
    await object.getByRole("textbox", { name: "Returned fields" }).fill("total,state");
    await object.getByRole("button", { name: "Save", exact: true }).press("Enter");

    async function checkPinnedName(cell: Locator, name: string) {
        await expect(cell).toHaveCSS("position", "sticky");
        const gap = await cell.evaluate((element) => {
            const action = element.parentElement?.lastElementChild;
            if (!action) throw new Error("Missing actions");
            return action.getBoundingClientRect().left - element.getBoundingClientRect().right;
        });
        expect(gap).toBeGreaterThanOrEqual(80);
        await cell.hover();
        await expect(page.getByRole("tooltip")).toHaveText(name);
        await page.mouse.move(0, 0);
        await expect(page.getByRole("tooltip")).toHaveCount(0);
        await cell.focus();
        await expect(page.getByRole("tooltip")).toHaveText(name);
    }
    const objects = connection.getByRole("table", { name: "Evidence objects", exact: true });
    const name = objects.getByRole("cell", { name: objectName, exact: true });
    await checkPinnedName(name, objectName);
    await page.keyboard.press("Tab");
    const key = objects.getByRole("cell", { name: "runId", exact: true });
    await expect(key).toBeFocused();
    await key.dblclick();
    await expect(connection.getByRole("textbox", { name: "Correlation field" })).toBeFocused();
    await expect(connection.getByRole("textbox", { name: "Table or collection" })).toHaveValue(objectName);
    await objects.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(key).toBeFocused();
    const rules = connection.getByRole("button", { name: `Verification rules for ${objectName}` });
    await rules.focus();
    await rules.click();
    const dialog = page.getByRole("dialog", { name: "Verification rules" });
    const ruleName = "W".repeat(100);
    await dialog.getByRole("textbox", { name: "Rule name" }).fill(ruleName);
    await dialog.getByRole("textbox", { name: "Expected value" }).fill("42");
    await dialog.getByRole("button", { name: "Add verification rule" }).click();
    const rule = dialog.getByRole("cell", { name: ruleName, exact: true });
    await checkPinnedName(rule, ruleName);
    await rule.press("F2");
    const edit = dialog.getByRole("textbox", { name: "Rule name" }).first();
    await expect(edit).toBeFocused();
    await expect(edit).toHaveValue(ruleName);
});

test("new log connections use one tab per type and preserve inactive drafts", async ({ page }) => {
    await consoleFixture(page, "zh", "OWNER");
    await page.setViewportSize({ width: 1280, height: 800 });
    const writes: unknown[] = [];
    await page.route(`**${connectionsPath}**`, (route) => {
        if (route.request().method() === "GET") return route.fulfill({ json: pageData() });
        const body = route.request().postDataJSON();
        writes.push(body);
        return route.fulfill({
            json: { ...body, id: sshConnection.id, revision: 1, credentialConfigured: false },
        });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    await page.getByRole("button", { name: "添加日志连接", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "添加日志连接" });
    await expect(dialog.getByRole("checkbox", { name: "启用连接", exact: true })).toHaveAccessibleDescription(
        /采集证据/,
    );
    const tabs = dialog.getByRole("tablist", { name: "连接类型" });
    await expect(tabs.getByRole("tab")).toHaveText(["本地文件", "Elasticsearch", "SSH 日志文件"]);
    const local = dialog.getByRole("tabpanel", { name: "本地文件" });
    await expectTabContentGap(tabs, local.locator(".vq-evidence-form"));
    await local.getByRole("textbox", { name: "连接名称" }).fill("本地样例");
    await expect(local.getByRole("textbox", { name: "日志文件路径" })).toHaveAccessibleDescription(
        "每行填写一个 VeriQ 服务端可读取的文件绝对路径。",
    );
    await local.getByRole("textbox", { name: "日志文件路径" }).fill("/logs/application.jsonl");
    const localTab = tabs.getByRole("tab", { name: "本地文件" });
    const elasticTab = tabs.getByRole("tab", { name: "Elasticsearch" });
    await localTab.press("ArrowRight");
    await expect(elasticTab).toBeFocused();
    await expect(localTab).toHaveAttribute("aria-selected", "true");
    await elasticTab.press("Enter");
    const elastic = dialog.getByRole("tabpanel", { name: "Elasticsearch" });
    await expect(elastic.getByRole("combobox", { name: "Elasticsearch 认证方式" })).toBeVisible();
    await expect(elastic.getByRole("textbox", { name: "Elasticsearch URL" })).toHaveAccessibleDescription(
        "填写 VeriQ 服务端可访问的不含路径的 HTTPS 源地址。",
    );
    await expect(dialog.getByRole("tabpanel")).toHaveCount(1);
    await tabs.getByRole("tab", { name: "SSH 日志文件" }).click();
    const ssh = dialog.getByRole("tabpanel", { name: "SSH 日志文件" });
    await expect(ssh.getByRole("textbox", { name: "SSH 主机" })).toBeVisible();
    await expect(ssh.getByRole("textbox", { name: "日志文件路径" })).toHaveAccessibleDescription(
        "每行填写一个 SSH 主机上的文件绝对路径。",
    );
    await localTab.click();
    await expect(local.getByRole("textbox", { name: "连接名称" })).toHaveValue("本地样例");
    await local.getByRole("button", { name: "保存连接" }).click();
    await expect(page.getByText("证据连接已保存", { exact: true })).toBeVisible();
    expect(writes).toEqual([
        { name: "本地样例", enabled: true, kind: "LOCAL", settings: { paths: ["/logs/application.jsonl"] } },
    ]);
});

test("new Git repository tabs persist their distinct role and draft", async ({ page }) => {
    await consoleFixture(page, "en", "OWNER");
    const writes: unknown[] = [];
    await page.route(`**${connectionsPath}**`, (route) => {
        if (route.request().method() === "GET") return route.fulfill({ json: pageData() });
        const body = route.request().postDataJSON();
        writes.push(body);
        return route.fulfill({
            json: { ...body, id: sshConnection.id, revision: 1, credentialConfigured: false },
        });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    await page.getByRole("tab", { name: "Git repositories", exact: true }).click();
    await page.getByRole("button", { name: "Add Git repository", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add Git repository" });
    const tabs = dialog.getByRole("tablist", { name: "Repository role" });
    await expect(tabs.getByRole("tab")).toHaveText(["Source code repository", "Knowledge repository"]);
    const source = dialog.getByRole("tabpanel", { name: "Source code repository" });
    await source.getByRole("textbox", { name: "Connection name" }).fill("Source draft");
    const knowledgeTab = tabs.getByRole("tab", { name: "Knowledge repository" });
    await knowledgeTab.click();
    const knowledge = dialog.getByRole("tabpanel", { name: "Knowledge repository" });
    await expectTabContentGap(tabs, knowledge.locator(".vq-evidence-form"));
    await expect(knowledge.getByRole("textbox", { name: "Connection name" })).toHaveValue("");
    await expect(knowledge.getByRole("textbox", { name: "Repository URL", exact: true })).toHaveAccessibleDescription(
        "Enter an HTTPS repository URL the VeriQ server can reach. Omit credentials.",
    );
    await knowledge.getByRole("textbox", { name: "Connection name" }).fill("Policy documents");
    await knowledge
        .getByRole("textbox", { name: "Repository URL", exact: true })
        .fill("https://git.example.test/docs.git");
    await knowledge.getByRole("textbox", { name: "Branch", exact: true }).fill("docs/latest");
    await tabs.getByRole("tab", { name: "Source code repository" }).click();
    await expect(source.getByRole("textbox", { name: "Connection name" })).toHaveValue("Source draft");
    await knowledgeTab.click();
    await expect(knowledge.getByRole("textbox", { name: "Branch", exact: true })).toHaveValue("docs/latest");
    await knowledge.getByRole("button", { name: "Save connection" }).click();
    await expect(page.getByText("Evidence connection saved", { exact: true })).toBeVisible();
    expect(writes).toEqual([
        {
            name: "Policy documents",
            enabled: true,
            kind: "GIT",
            settings: {
                url: "https://git.example.test/docs.git",
                branch: "docs/latest",
                role: "KNOWLEDGE",
                auth: "NONE",
            },
        },
    ]);
});

test("a Git SSH credential uses multiline input and never appears in the connection table", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await consoleFixture(page);
    const writes: unknown[] = [];
    const privateKey = "-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic\n-----END OPENSSH PRIVATE KEY-----";
    let rows: unknown[] = [];
    await page.route(`**${connectionsPath}**`, (route) => {
        if (route.request().method() === "GET") {
            const git = new URL(route.request().url()).searchParams.get("kind") === "GIT";
            return route.fulfill({ json: pageData(git ? rows : []) });
        }
        const { secret, ...body } = route.request().postDataJSON();
        writes.push({ ...body, secret });
        const connection = { ...body, id: sshConnection.id, revision: 1, credentialConfigured: true };
        rows = [connection];
        return route.fulfill({ json: connection });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    await page.getByRole("tab", { name: "Git repositories", exact: true }).click();
    await page.getByRole("button", { name: "Add Git repository" }).click();
    const form = page.getByRole("dialog", { name: "Add Git repository" });
    await form.getByRole("textbox", { name: "Connection name" }).fill("Checkout source");
    await form.getByRole("combobox", { name: "Git authentication" }).click();
    await page.getByRole("option", { name: "SSH key" }).click();
    await form
        .getByRole("textbox", { name: "Repository URL", exact: true })
        .fill("ssh://git@code.example.test/project");
    await form.getByRole("textbox", { name: "Branch" }).fill("release/current");
    await form.getByRole("button", { name: "Save connection" }).click();
    const keyField = form.getByRole("textbox", { name: "SSH private key", exact: true });
    await expect(keyField).toHaveAttribute("aria-invalid", "true");
    expect(writes).toEqual([]);
    await keyField.fill(privateKey);
    await form.getByRole("button", { name: "Save connection" }).click();
    await expect(page.getByText("Evidence connection saved", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(page.getByRole("cell", { name: "Checkout source", exact: true })).toBeVisible();
    const gitTable = page.getByRole("table", { name: "Git repositories", exact: true });
    await expect(gitTable.getByRole("columnheader", { name: "Branch", exact: true })).toBeVisible();
    await expect(gitTable.getByRole("cell", { name: "release/current", exact: true })).toBeVisible();
    await expect(page.getByText("synthetic", { exact: false })).toHaveCount(0);
    await expect(page.getByRole("cell", { name: "Credential configured", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
    expect(writes).toEqual([
        {
            name: "Checkout source",
            kind: "GIT",
            enabled: true,
            settings: {
                url: "ssh://git@code.example.test/project",
                branch: "release/current",
                role: "SOURCE",
                auth: "SSH_KEY",
            },
            secret: privateKey,
        },
    ]);
});

test("protected report logs paginate, search and collect with a confirmed result", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await consoleFixture(page, "zh", "EXECUTOR");
    const reads: string[] = [];
    const longMessage = "Second page " + "Message must remain fully selectable. ".repeat(30).trim();
    const collections: unknown[] = [];
    await page.route(`**${runPath}/**`, (route) => {
        const { pathname, search } = new URL(route.request().url());
        switch (pathname.slice(runPath.length)) {
            case "/report/header":
                return route.fulfill({ json: header });
            case "/report/cases":
                return route.fulfill({ json: pageData() });
            case "/events/stream":
                return route.fulfill({
                    contentType: "text/event-stream",
                    body: `event: header\ndata: ${JSON.stringify(header)}\n\n`,
                });
            case "/system-logs": {
                reads.push(search);
                const query = new URLSearchParams(search);
                const current = Number(query.get("page"));
                const q = query.get("q");
                const log = { id: defectId, eventAt: time, level: "ERROR", service: "checkout" };
                const levels = query.getAll("levels");
                const size = Number(query.get("size"));
                const matches =
                    q || levels.length
                        ? [{ ...log, message: q ? "Filtered result" : "First page" }]
                        : Array.from({ length: 11 }, (_, i) => ({
                              ...log,
                              id: defectId.slice(0, -2) + String(i).padStart(2, "0"),
                              message: i === 10 ? longMessage : i ? "Log " + i : "First page",
                          }));
                return route.fulfill({
                    json: {
                        ...pageData(matches.slice((current - 1) * size, current * size)),
                        size,
                        sourceConfigured: true,
                        availableLevels: ["ERROR", "WARN"],
                        page: current,
                        total: matches.length,
                        totalPages: Math.ceil(matches.length / size),
                    },
                });
            }
            case "/system-logs/collect":
                collections.push(route.request().postDataJSON());
                return route.fulfill({ json: { matched: 7, saved: 2 } });
            default:
                return route.fallback();
        }
    });
    await page.goto(reportPath);
    const logs = page.getByRole("region", { name: "系统日志", exact: true });
    await expect(logs.getByRole("cell", { name: "First page" })).toBeVisible();
    await logs.getByRole("button", { name: "2", exact: true }).click();
    const message = logs.getByText(longMessage, { exact: true });
    await expect(message).toBeVisible();
    const [file] = await Promise.all([
        page.waitForEvent("download"),
        logs.getByRole("button", { name: "下载", exact: true }).click(),
    ]);
    const logCells = (await tableDownload(page, file)).flat();
    expect(logCells).toContain(longMessage);
    expect(logCells).toContain("First page");
    expect(logCells.join("\n")).not.toContain(defectId.slice(0, -2));
    await expect(message).toHaveCSS("white-space", "nowrap");
    await expect(message).toHaveCSS("text-overflow", "ellipsis");
    expect(
        await message.evaluate((node) => {
            const range = document.createRange();
            range.selectNodeContents(node);
            return range.toString();
        }),
    ).toBe(longMessage);
    await message.hover();
    await expect(page.getByRole("tooltip")).toHaveText(longMessage);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await logs.getByRole("button", { name: "筛选" }).click();
    await page.getByRole("menuitem", { name: "级别", exact: true }).press("ArrowRight");
    await page.getByRole("menuitemcheckbox", { name: "WARN", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "ERROR", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect.poll(() => reads).toContain("?page=1&size=10&levels=WARN&levels=ERROR");
    await logs.getByRole("button", { name: "查看全部" }).click();
    await logs.getByRole("searchbox", { name: "搜索系统日志" }).fill("checkout");
    await expect(logs.getByRole("cell", { name: "Filtered result" })).toBeVisible();
    expect(reads).toContain("?page=1&size=10&q=checkout");
    const recollect = logs.getByRole("button", { name: "重新采集" });
    await expect(recollect).toHaveClass(/vq-btn-primary/);
    expect((await recollect.boundingBox())?.height).toBe(
        (await logs.getByRole("button", { name: "查看全部" }).boundingBox())?.height,
    );
    await recollect.click();
    await expect(page.getByText("匹配 7 条日志，保存 2 条", { exact: true })).toBeVisible();
    expect(collections).toEqual([{}]);
});

test("defect repair context links to protected logs and leaves repository navigation to the reader", async ({
    page,
}) => {
    await consoleFixture(page, "en", "VIEWER");
    const repoRequests: string[] = [];
    await page.route("https://source.example.test/**", (route) => {
        repoRequests.push(route.request().url());
        return route.abort();
    });
    await defectFixture(page);
    const context = page.getByRole("region", { name: "Repair context" });
    const drawer = page.getByRole("dialog", { name: "Test defect details" });
    const logsLink = drawer.getByRole("link", { name: "View system logs" });
    await expect(logsLink).toHaveAttribute("href", reportPath);
    await expect(drawer.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(drawer.getByRole("button", { name: "Analyze defect with Agent" })).toHaveCount(0);
    await expect(context.getByRole("link", { name: sourceRepository.url })).toHaveAttribute(
        "href",
        sourceRepository.url,
    );
    await expect(context.getByText("Review the configured source repository ref.", { exact: true })).toBeVisible();
    await expect(context.getByText("Compare the failed step with its expected result.", { exact: true })).toHaveCount(
        0,
    );
    await expect(context.getByText("Verify the fix with a retest.", { exact: true })).toHaveCount(0);
    await expect(context.locator("details")).toHaveCount(0);
    expect(repoRequests).toEqual([]);
    await page.route(`**${runPath}/**`, (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname.endsWith("/report/header")) return route.fulfill({ json: header });
        if (pathname.endsWith("/events/stream")) return route.fulfill({ contentType: "text/event-stream", body: "" });
        if (pathname.endsWith("/system-logs"))
            return route.fulfill({
                json: {
                    ...pageData([
                        {
                            id: defectId,
                            eventAt: time,
                            level: "ERROR",
                            service: "checkout",
                            message: "Correlated log",
                        },
                    ]),
                    sourceConfigured: true,
                },
            });
        return route.fallback();
    });
    await logsLink.click();
    await expect(page).toHaveURL(reportPath);
    const logs = page.getByRole("region", { name: "System logs" });
    await expect(logs.getByRole("cell", { name: "Correlated log" })).toBeVisible();
    await expect(logs.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
    await expect(logs.getByRole("button", { name: "Recollect" })).toHaveCount(0);
});

test("repair context expands approved excerpts as plain text with pinned provenance", async ({ page }) => {
    await consoleFixture(page, "zh", "OWNER");
    const requests: string[] = [];
    await page.route("https://source.example.test/**", (route) => {
        requests.push(route.request().url());
        return route.abort();
    });
    const commit = "a".repeat(40);
    const excerpt =
        "# Release checklist\n![Example](https://source.example.test/preview.png)\n<div>Verify checkout.</div>";
    await defectFixture(
        page,
        [
            { kind: "SOURCE", commit, path: "README.md", sha256: "b".repeat(64), excerpt },
            {
                kind: "KNOWLEDGE",
                commit: "c".repeat(40),
                path: "README.md",
                sha256: "d".repeat(64),
                excerpt: "Review the related test case.",
            },
        ],
        { url: "https://source.example.test/knowledge.git", ref: "main" },
    );
    const context = page.getByRole("region", { name: "修复上下文" });
    const source = context.locator("details").filter({ hasText: "源代码仓库摘录" });
    const knowledge = context.locator("details").filter({ hasText: "知识库仓库摘录" });
    await expect(source.locator("pre")).toBeHidden();
    await source.locator("summary").press("Enter");
    await expect(source.getByText(commit, { exact: true })).toBeVisible();
    await expect(source.getByText("README.md", { exact: true })).toBeVisible();
    await expect(source.locator("pre")).toHaveJSProperty("textContent", excerpt);
    await expect(source.locator("img, a, div")).toHaveCount(0);
    await expect(knowledge.locator("pre")).toBeHidden();
    await knowledge.locator("summary").click();
    await expect(knowledge.getByText("Review the related test case.")).toBeVisible();
    expect(requests).toEqual([]);
});

test("workspace evidence settings are absent for employees without workspace management", async ({ page }) => {
    await consoleFixture(page, "en", "VIEWER");
    let reads = 0;
    await page.route(`**${workspacePath}/quality/evidence-policy**`, (route) => {
        reads++;
        return route.abort();
    });
    await page.route(`**${connectionsPath}**`, (route) => {
        reads++;
        return route.abort();
    });
    await page.goto("/workspaces?tab=evidence-sources");
    await expect(page.getByRole("tab", { name: "Basic information" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tab", { name: "Evidence sources" })).toHaveCount(0);
    expect(reads).toBe(0);
});

for (const action of ["remove at capacity", "move", "move at capacity"] as const) {
    test(`verification rule focus survives a disappearing row (${action})`, async ({ page }) => {
        await consoleFixture(page);
        const move = action !== "remove at capacity";
        const siblings = action === "move" ? 0 : 31;
        const rule = { name: "Amount check", object: "payment", field: "total", expected: "42" };
        const settings: PlatformComponents["schemas"]["EvidenceConnectionDatabaseSettings"] = {
            engine: "MYSQL",
            host: "db.example.test",
            port: 3306,
            database: "sample",
            username: "reader",
            environmentId: runId,
            allowExploration: false,
            objects: ["payment", "invoice"].map((name) => ({ name, key: "runId", fields: ["total"] })),
            rules: [
                rule,
                ...Array.from({ length: siblings }, (_, index) => ({
                    ...rule,
                    name: `Check ${index}`,
                    object: "invoice",
                })),
            ],
        };
        const connection = { ...sshConnection, name: "Ledger", kind: "DATABASE", settings };
        const writes: string[] = [];
        await page.route(`**${connectionsPath}**`, (route) => {
            const request = route.request();
            if (request.method() !== "GET") writes.push(request.method());
            const kind = new URL(request.url()).searchParams.get("kind");
            return route.fulfill({ json: pageData(kind === "DATABASE" ? [connection] : []) });
        });
        await page.goto("/workspaces?tab=evidence-sources");
        await page.getByRole("tab", { name: "Database connections", exact: true }).click();
        await page.getByRole("button", { name: "Edit connection Ledger" }).press("Enter");
        const drawer = page.getByRole("dialog", { name: "Edit evidence connection" });
        const source = drawer.getByRole("button", { name: "Verification rules for payment" });
        await source.press("Enter");
        const dialog = page.getByRole("dialog", { name: "Verification rules" });
        const entry = dialog.getByRole("textbox", { name: "Rule name" });
        if (siblings) await expect(entry).toBeDisabled();
        else await entry.fill("Unsaved draft");
        const cell = dialog.getByRole("cell", { name: rule.name, exact: true });
        if (move) {
            await cell.press("F2");
            const target = dialog.getByRole("combobox", { name: "Rule object" });
            await target.press("Enter");
            await expect(page.getByRole("option", { name: "payment" })).toBeFocused();
            await page.keyboard.press("ArrowDown");
            await expect(page.getByRole("option", { name: "invoice" })).toBeFocused();
            await page.keyboard.press("Enter");
            await expect(target).toBeFocused();
            await dialog.getByRole("button", { name: "Save verification rule" }).press("Enter");
        } else {
            await dialog.getByRole("button", { name: "Remove rule · Amount check" }).press("Enter");
        }
        await expect(cell).toHaveCount(0);
        if (action === "move at capacity") {
            await expect(entry).toBeDisabled();
            await expect(dialog.getByRole("region", { name: "Verification rules" })).toBeFocused();
        } else {
            await expect(entry).toBeFocused();
            await expect(entry).toHaveValue(move ? "Unsaved draft" : "");
        }
        await page.keyboard.press("Escape");
        await expect(source).toBeFocused();
        await expect(source).toHaveText("0");
        const destination = drawer.getByRole("button", { name: "Verification rules for invoice" });
        await expect(destination).toHaveText(String(siblings + Number(move)));
        if (move) {
            await destination.press("Enter");
            await expect(cell).toBeVisible();
            const moved = dialog.getByRole("row").filter({ has: page.getByRole("cell", { name: rule.name }) });
            await expect(moved.getByRole("cell", { name: rule.expected, exact: true })).toBeVisible();
        }
        expect(writes).toEqual([]);
    });
}

test("denied database environment names disappear from the table and export", async ({ page }) => {
    await consoleFixture(page);
    const settings = {
        engine: "MYSQL",
        host: "db.example.test",
        port: 3306,
        database: "sample",
        username: "reader",
        environmentId: runId,
        allowExploration: false,
        objects: [{ name: "payment", key: "runId", fields: ["total"] }],
        rules: [],
    };
    const connection = { ...sshConnection, name: "Ledger", kind: "DATABASE", settings };
    const envPath = workspacePath + "/resources/" + runId;
    let label = "Authorized environment";
    await page.route(`**${connectionsPath}?*`, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const database = params.get("kind") === "DATABASE";
        const data = pageData(database ? [connection] : []);
        return route.fulfill({ json: { ...data, size: Number(params.get("size")) } });
    });
    await page.route(`**${envPath}`, (route) =>
        route.fulfill(
            label
                ? { json: { id: runId, kind: "ENVIRONMENT", name: label } }
                : { status: 403, json: { code: "FORBIDDEN", message: "Not authorized" } },
        ),
    );
    await page.goto("/workspaces?tab=evidence-sources");
    const title = "Database connections";
    await page.getByRole("tab", { name: title, exact: true }).click();
    const section = page.getByRole("region", { name: title, exact: true });
    const name = section.getByRole("cell", { name: label, exact: true });
    await expect(name).toBeVisible();
    const refresh = async (value: string) => {
        label = value;
        const read = page.waitForResponse((response) => new URL(response.url()).pathname === envPath);
        await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        expect((await read).status()).toBe(value ? 200 : 403);
    };
    await refresh("");
    await expect(name).toHaveCount(0);
    const [download] = await Promise.all([
        page.waitForEvent("download"),
        section.getByRole("button", { name: "Download", exact: true }).click(),
    ]);
    const values = (await tableDownload(page, download)).flat();
    expect(values).not.toContain("Authorized environment");
    expect(values).toContain(runId);
    const suffix = section.getByText(runId.slice(-12), { exact: true });
    await suffix.hover();
    await expect(page.getByRole("tooltip")).toHaveText(runId);
    await refresh("Restored environment");
    await expect(section.getByRole("cell", { name: label, exact: true })).toBeVisible();
    await expect(suffix).toHaveCount(0);
});
