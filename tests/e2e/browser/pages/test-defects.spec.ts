import { randomUUID } from "node:crypto";
import { expect, test } from "../../support/interactive-test";
import { acknowledgeOperation, editorScope } from "../support/editor-fixture";
import { consoleFixture, pageData, workspace } from "../support/mock-console";
import { installed } from "../support/install-console";
import { expectTableTooltipByTab } from "../support/console-controls";

test("register a defect from a real failed manual execution and reopen it", async ({ page }) => {
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, `defects-${randomUUID()}`, null);
    await page.goto(`/quality/test-defects?workspaceId=${workspaceId}`);
    const root = `/api/v1/workspaces/${workspaceId}`;
    const empty = await page.request.get(root + "/test-defects?page=1&size=10");
    expect(empty.status()).toBe(200);
    expect(await empty.json()).toMatchObject({ items: [], total: 0 });
    const execution = await page.request.post(`${root}/manual-tests`, {
        headers,
        data: {
            requestId: randomUUID(),
            title: "Refund form observations",
            steps: [{ instruction: "Open the refund form", expected: "The form opens" }],
        },
    });
    expect(execution.status(), await execution.text()).toBe(200);
    const manual = await execution.json();
    const source = `${root}/manual-tests/${manual.id}`;
    const recorded = await page.request.put(source + "/steps/1", {
        headers,
        data: { revision: manual.revision, outcome: "FAILED", observation: "The form stayed closed" },
    });
    expect(recorded.ok(), await recorded.text()).toBe(true);
    const terminal = await page.request.post(source + "/complete", {
        headers,
        data: { revision: (await recorded.json()).revision },
    });
    expect(terminal.ok(), await terminal.text()).toBe(true);
    await page.getByRole("button", { name: "Create test defect", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Create test defect" });
    await form.getByLabel("Defect title").fill("Unable to open the refund form");
    await form.getByLabel("Defect description").fill("The refund form stayed closed during manual testing.");
    const files = form.getByLabel("Defect attachments");
    const selected = form.getByRole("list", { name: "Selected files", exact: true });
    await files.setInputFiles(
        Array.from({ length: 11 }, (_, index) => ({
            name: `evidence-${index}.txt`,
            mimeType: "text/plain",
            buffer: Buffer.from("Refund form stays closed."),
        })),
    );
    await expect(files).toHaveAttribute("aria-invalid", "true");
    await expect(selected).toHaveCount(0);
    const replacements = [
        { name: "observations.txt", mimeType: "text/plain", buffer: Buffer.from("Evidence") },
        { name: "refund-form.txt", mimeType: "text/plain", buffer: Buffer.from("Refund form state") },
    ];
    await files.setInputFiles(replacements);
    await expect(selected.getByRole("listitem")).toHaveText(replacements.map(({ name }) => name));
    const [inputBox, listBox] = await Promise.all([files.boundingBox(), selected.boundingBox()]);
    if (!inputBox || !listBox) throw new Error("Expected selected attachments below the file input");
    expect(listBox.y).toBeGreaterThan(inputBox.y + inputBox.height);
    await files.setInputFiles([]);
    await expect(selected).toHaveCount(0);
    await files.setInputFiles(replacements);
    await expect(selected.getByRole("listitem")).toHaveText(replacements.map(({ name }) => name));
    await form.getByRole("combobox", { name: "Source execution type" }).click();
    await page.getByRole("option", { name: "Manual test execution", exact: true }).click();
    await form.getByRole("combobox", { name: "Source execution ID" }).click();
    await page.getByRole("option", { name: /Refund form observations/ }).click();
    const created = page.waitForResponse(
        (response) => response.url().endsWith("/test-defects") && response.request().method() === "POST",
    );
    await form.getByRole("button", { name: "Create test defect" }).click();
    const response = await created;
    expect(response.status(), await response.text()).toBe(200);
    await acknowledgeOperation(page, /defect/i);
    await page.reload();
    const row = page.getByRole("row", { name: /Unable to open the refund form/ });
    await row.getByRole("button", { name: "View test defect" }).click();
    const detail = page.getByRole("dialog", { name: "Test defect details" });
    await expect(detail).toContainText("The refund form stayed closed during manual testing");
    const context = detail.getByRole("region", { name: "Repair context" });
    await expect(context.getByRole("heading", { name: "Repair context" })).toHaveCount(0);
    await expect(context.getByText("Context", { exact: true })).toHaveCSS("rotate", "45deg");
    expect(
        await context.evaluate((element) => {
            const style = getComputedStyle(element);
            return new Set([style.borderTop, style.borderRight, style.borderBottom, style.borderLeft]).size;
        }),
    ).toBe(1);
    for (const file of replacements) {
        const item = detail
            .getByRole("listitem")
            .filter({ has: page.getByRole("link", { name: file.name, exact: true }) });
        const preview = item.getByRole("button", { name: "Attachment preview" });
        await preview.press("Enter");
        const viewer = page.getByRole("dialog", { name: file.name });
        await expect(viewer).toContainText(file.buffer.toString());
        await page.keyboard.press("Escape");
        await expect(viewer).toHaveCount(0);
        await expect(preview).toBeFocused();
        const href = await detail.getByRole("link", { name: file.name, exact: true }).getAttribute("href");
        expect(href).toMatch(/\/test-defects\/.+\/attachments\//);
        if (!href) throw new Error("Attachment download link has no target");
        const attachment = await page.request.get(href);
        expect(await attachment.text()).toBe(file.buffer.toString());
    }
    await detail.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const filter = page.getByRole("dialog", { name: "Filter test defects", exact: true });
    const picker = (name: string) =>
        filter.locator(".vq-workspace-picker").filter({ has: page.getByRole("combobox", { name, exact: true }) });
    const statusBox = await picker("Status").boundingBox();
    const sourceBox = await picker("Source execution type").boundingBox();
    const datesBox = await filter.getByRole("group", { name: "Registration dates", exact: true }).boundingBox();
    const cancelBox = await filter.getByRole("button", { name: "Cancel", exact: true }).boundingBox();
    const applyBox = await filter.getByRole("button", { name: "Apply filters" }).boundingBox();
    if (!statusBox || !sourceBox || !datesBox || !cancelBox || !applyBox) {
        throw new Error("Defect filter layout is unavailable");
    }
    expect(Math.abs(statusBox.y - sourceBox.y)).toBeLessThan(2);
    expect(statusBox.x + statusBox.width).toBeLessThan(sourceBox.x);
    expect(Math.abs(statusBox.width - sourceBox.width)).toBeLessThan(2);
    expect(sourceBox.y + sourceBox.height).toBeLessThan(datesBox.y);
    expect(Math.abs(statusBox.x - datesBox.x)).toBeLessThan(2);
    expect(Math.abs(sourceBox.x + sourceBox.width - datesBox.x - datesBox.width)).toBeLessThan(2);
    expect(Math.abs(cancelBox.y - applyBox.y)).toBeLessThan(2);
    expect(Math.abs(applyBox.x + applyBox.width - datesBox.x - datesBox.width)).toBeLessThan(2);
    await filter.getByRole("combobox", { name: "Status" }).click();
    await filter.getByRole("option", { name: "In progress", exact: true }).click();
    await filter.getByRole("button", { name: "Apply filters" }).click();
    await expect(row).toHaveCount(0);
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(row).toBeVisible();
});

for (const [theme, language] of [
    ["light", "zh"],
    ["dark", "en"],
]) {
    test(`defect filters stay side by side after multiple selections in ${language}`, async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await consoleFixture(page, language);
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        await page.route(`**/api/v1/workspaces/${workspace.id}/test-defects?*`, (route) =>
            route.fulfill({ json: pageData([]) }),
        );
        await page.goto(`/quality/test-defects?workspaceId=${workspace.id}`);
        await page.getByRole("button", { name: /^(筛选|Filter)$/ }).click();
        const dialog = page.getByRole("dialog", { name: /筛选测试缺陷|Filter test defects/ });
        const fields = dialog.locator(".vq-workspace-picker");
        await expect(fields).toHaveCount(2);
        for (const field of await fields.all()) {
            const input = field.getByRole("combobox");
            for (let i = 0; i < 2; i++) {
                if ((await input.getAttribute("aria-expanded")) !== "true") await input.click();
                await dialog.getByRole("option").nth(i).click();
            }
            await expect(dialog.getByRole("option", { selected: true })).toHaveCount(2);
            await input.press("Escape");
        }
        const [status, source] = await fields.evaluateAll((elements) =>
            elements.map((e) => e.getBoundingClientRect().toJSON()),
        );
        expect(Math.abs(status.y - source.y)).toBeLessThan(2);
        expect(status.right).toBeLessThan(source.left);
        expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    });

    test(`defect list titles use regular body weight in ${theme} theme`, async ({ page }) => {
        await consoleFixture(page, language);
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        const defect = {
            id: randomUUID(),
            title: "验收 · Checkout failure",
            issueKey: "QA-27",
            state: "OPEN",
            revision: 1,
            createdAt: "2026-12-07T01:00:00Z",
        };
        const next = { ...defect, id: randomUUID(), title: "复核 · Check the refund amount" };
        await page.route(`**/api/v1/workspaces/${workspace.id}/test-defects?*`, (route) =>
            route.fulfill({ json: pageData([defect, next]) }),
        );
        await page.goto(`/quality/test-defects?workspaceId=${workspace.id}`);
        const title = page.getByRole("rowheader", { name: defect.title }).getByText(defect.title, { exact: true });
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(title).toHaveCSS("font-weight", "400");
        await title.hover();
        await expect(title).toHaveCSS("font-weight", "400");
        await expect(page.getByRole("tooltip")).toHaveText(defect.title);
        await page.mouse.move(0, 0);
        const scroll = page.locator(".table-scroll").filter({ has: title });
        await scroll.evaluate((el) => (el.style.blockSize = "90px"));
        const firstAction = scroll.getByRole("button").first();
        await firstAction.focus();
        await page.keyboard.press("Tab");
        const second = scroll.getByText(next.title, { exact: true });
        await expect(second).toBeFocused();
        await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        await expect(page.getByRole("tooltip")).toHaveText(next.title);
        await page.keyboard.press("Escape");
        await expect(page.getByRole("tooltip")).toHaveCount(0);
        await expect(second).toBeFocused();
    });
}

test("report defect links open only the exact workspace record and never a registration form", async ({ page }) => {
    await consoleFixture(page);
    const id = randomUUID();
    const root = `/api/v1/workspaces/${workspace.id}/test-defects`;
    const list = `/quality/test-defects?workspaceId=${workspace.id}`;
    const link = `${list}&defectId=${id}`;
    const reads: string[] = [];
    await page.route(`**${root}?*`, (route) => route.fulfill({ json: pageData([]) }));
    await page.route(`**${root}/${id}/repair-context`, (route) =>
        route.fulfill({ json: { suggestedActions: [], logCount: 0, repositoryConfigured: false } }),
    );
    await page.route("**/workspaces/*/test-defects/*", (route) => {
        reads.push(new URL(route.request().url()).pathname);
        return route.fulfill({
            json: { id, title: "Linked defect", state: "OPEN", revision: 1, createdAt: "2026-01-01T00:00:00Z" },
        });
    });
    for (const url of [
        link + "&defectId=" + randomUUID(),
        link + "&caseExecutionId=" + randomUUID(),
        list + "&defectId=invalid",
        link + "&workspaceId=" + randomUUID(),
    ]) {
        await page.goto(url);
        await expect(page.getByRole("button", { name: "Filter", exact: true })).toBeVisible();
        await expect(page.getByRole("dialog")).toHaveCount(0);
    }
    expect(reads).toEqual([]);
    await page.goto(link);
    const details = page.getByRole("dialog", { name: "Test defect details" });
    await expect(details).toContainText("Linked defect");
    expect(reads).toEqual([`${root}/${id}`]);
    await page.keyboard.press("Escape");
    await expect(details).toHaveCount(0);
    await expect(page).toHaveURL(list);
});

test("test defect list and detail retry in place after a read failure", async ({ page }) => {
    await consoleFixture(page);
    const item = {
        id: randomUUID(),
        title: "Retry receipt " + "Long title ".repeat(15).trim(),
        description: "Missing payment receipt",
        state: "OPEN",
        revision: 1,
        createdAt: "2026-12-07T01:00:00Z",
        manualExecutionId: randomUUID(),
    };
    const root = `**/api/v1/workspaces/${workspace.id}/test-defects`;
    const failure = {
        status: 503,
        json: { code: "UNAVAILABLE", message: "Temporarily unavailable", requestId: "retry" },
    };
    let listReads = 0;
    let detailReads = 0;
    await page.route(`${root}?*`, (route) => route.fulfill(listReads++ === 0 ? failure : { json: pageData([item]) }));
    await page.route(`${root}/${item.id}`, (route) => route.fulfill(detailReads++ === 0 ? failure : { json: item }));
    await page.route(`${root}/${item.id}/repair-context`, (route) =>
        route.fulfill({ json: { logCount: 0, suggestedActions: [] } }),
    );
    await page.goto(`/quality/test-defects?workspaceId=${workspace.id}`);
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByRole("searchbox", { name: "Search defect titles or external issue keys" })).toBeFocused();
    const title = page.getByRole("rowheader").getByText(item.title, { exact: true });
    await expectTableTooltipByTab(page, title, item.title);
    const row = page.getByRole("row").filter({ has: title });
    for (const width of [1280, 1440, 1920]) {
        await page.setViewportSize({ width, height: 900 });
        const free = await row.evaluate((node) => {
            const first = node.querySelector("th")?.getBoundingClientRect();
            const last = node.querySelector("td:last-child")?.getBoundingClientRect();
            if (!first || !last) throw new Error("Missing title or actions");
            return last.left - first.right;
        });
        expect(free).toBeGreaterThanOrEqual(100);
    }
    await page.getByRole("button", { name: "View test defect" }).click();
    const dialog = page.getByRole("dialog", { name: "Test defect details" });
    await dialog.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect(dialog.getByText(item.description)).toBeVisible();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
});

async function resizeDefectPreview(viewer: import("../../support/interactive-test").Locator, text: string) {
    await expect(viewer).toContainText(text);
    await expect(viewer).toHaveCSS("width", "800px");
    await viewer.getByRole("button", { name: "Maximize", exact: true }).press("Enter");
    await expect(viewer).toHaveAttribute("data-full", "true");
    await expect(viewer).toHaveCSS("width", "1280px");
    await expect(viewer).toHaveCSS("height", "800px");
    await expect(viewer).toContainText(text);
    await viewer.getByRole("button", { name: "Restore", exact: true }).click();
    await expect(viewer).toHaveCSS("width", "800px");
    await expect(viewer).toContainText(text);
}

test("defect draft attachment preview round trip preserves the selected file and unsubmitted fields", async ({
    page,
}) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await consoleFixture(page);
    const root = `/api/v1/workspaces/${workspace.id}`;
    await page.route(`**${root}/test-defects?*`, (route) => route.fulfill({ json: pageData([]) }));
    const writes: string[] = [];
    page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (
            request.method() !== "GET" &&
            (path === root + "/test-defects" || path.startsWith(root + "/attachment-uploads/"))
        )
            writes.push(path);
    });
    await page.goto(`/quality/test-defects?workspaceId=${workspace.id}`);
    const create = page.getByRole("button", { name: "Create test defect", exact: true });
    await create.press("Enter");
    const draft = page.getByRole("dialog", { name: "Create test defect", exact: true });
    const title = draft.getByLabel("Defect title");
    await title.fill("Duplicate refund");
    const files = draft.getByLabel("Defect attachments");
    const selected = {
        name: "refund #2.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Second receipt\r\n退回记录\n"),
    };
    await files.setInputFiles([{ ...selected, name: "refund.txt", buffer: Buffer.from("First receipt") }, selected]);
    const list = draft.getByRole("list", { name: "Selected files", exact: true });
    const item = list.getByRole("listitem").filter({ hasText: selected.name });
    const opener = item.getByRole("button", { name: "Attachment preview", exact: true });
    await opener.click();
    const viewer = page.getByRole("dialog", { name: selected.name, exact: true });
    await resizeDefectPreview(viewer, "Second receipt");
    await expect(viewer).not.toContainText("First receipt");
    const [download] = await Promise.all([
        page.waitForEvent("download"),
        viewer.getByRole("button", { name: "Download", exact: true }).click(),
    ]);
    expect(download.suggestedFilename()).toBe(selected.name);
    const { buffer } = await import("node:stream/consumers");
    expect(await buffer(await download.createReadStream())).toEqual(selected.buffer);
    await viewer.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await expect(viewer).toBeHidden();
    await expect(opener).toBeFocused();
    await expect(title).toHaveValue("Duplicate refund");
    await expect(list.getByRole("listitem")).toHaveText(["refund.txt", selected.name]);
    await draft.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(draft).toBeHidden();
    await expect(create).toBeFocused();
    expect(writes).toEqual([]);
});

test("saved defect attachment preview round trip retries the same attachment and restores the row focus", async ({
    page,
}) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await consoleFixture(page);
    const selected = { id: randomUUID(), name: "receipt #2.txt" };
    const item = {
        id: randomUUID(),
        title: "Rejected receipt",
        description: "Retry the selected evidence file",
        state: "OPEN",
        revision: 1,
        createdAt: "2026-12-07T01:00:00Z",
        manualExecutionId: randomUUID(),
        attachments: [{ id: randomUUID(), name: "receipt.txt" }, selected],
    };
    const root = `/api/v1/workspaces/${workspace.id}/test-defects`;
    const detail = `${root}/${item.id}`;
    const path = `${detail}/attachments/${selected.id}`;
    const reads: string[] = [];
    await page.route(`**${root}?*`, (route) => route.fulfill({ json: pageData([item]) }));
    await page.route(`**${detail}`, (route) => route.fulfill({ json: item }));
    await page.route(`**${detail}/repair-context`, (route) =>
        route.fulfill({ json: { logCount: 0, suggestedActions: [], repositoryConfigured: false } }),
    );
    await page.route(`**${detail}/attachments/*`, (route) => {
        reads.push(new URL(route.request().url()).pathname);
        return reads.length === 1
            ? route.fulfill({ status: 503, json: { code: "BUSY", message: "Retry later" } })
            : route.fulfill({ contentType: "text/plain", body: "Recorded receipt 2" });
    });
    await page.goto(`/quality/test-defects?workspaceId=${workspace.id}`);
    const view = page
        .getByRole("row")
        .filter({ hasText: item.title })
        .getByRole("button", { name: "View test defect" });
    await view.click();
    const drawer = page.getByRole("dialog", { name: "Test defect details", exact: true });
    const row = drawer
        .getByRole("listitem")
        .filter({ has: page.getByRole("link", { name: selected.name, exact: true }) });
    await expect(row.getByRole("link")).toHaveAttribute("href", path);
    const opener = row.getByRole("button", { name: "Attachment preview", exact: true });
    await opener.press("Enter");
    const viewer = page.getByRole("dialog", { name: selected.name, exact: true });
    await expect(viewer.getByRole("alert")).toContainText("Cannot read attachment");
    await viewer.getByRole("button", { name: "Retry", exact: true }).click();
    await resizeDefectPreview(viewer, "Recorded receipt 2");
    await expect(viewer.getByRole("alert")).toHaveCount(0);
    await viewer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(viewer).toBeHidden();
    await expect(opener).toBeFocused();
    await expect(drawer).toContainText(item.description);
    await drawer.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await expect(drawer).toBeHidden();
    await expect(view).toBeFocused();
    expect(reads).toEqual([path, path]);
});
