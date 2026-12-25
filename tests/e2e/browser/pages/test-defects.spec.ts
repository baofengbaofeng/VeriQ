import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { acknowledgeOperation, editorScope } from "../support/editor-fixture";
import { consoleFixture, pageData, workspace } from "../support/mock-console";
import { installed } from "../support/install-console";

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
        await page.route(`**/api/v1/workspaces/${workspace.id}/test-defects?*`, (route) =>
            route.fulfill({ json: pageData([defect]) }),
        );
        await page.goto(`/quality/test-defects?workspaceId=${workspace.id}`);
        const title = page.getByRole("rowheader", { name: defect.title }).getByText(defect.title, { exact: true });
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(title).toHaveCSS("font-weight", "400");
        await title.hover();
        await expect(title).toHaveCSS("font-weight", "400");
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
