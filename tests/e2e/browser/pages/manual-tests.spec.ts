import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { acknowledgeOperation, editorScope } from "../support/editor-fixture";
import { consoleFixture, pageData, workspace } from "../support/mock-console";
import { installed } from "../support/install-console";

test("initial manual tests loading is centered in the main pane below the breadcrumb", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await consoleFixture(page.context());
    const firstPage = Promise.withResolvers<void>();
    await page.route(`**/workspaces/${workspace.id}/manual-tests?*`, async (route) => {
        await firstPage.promise;
        await route.fulfill({ json: { data: pageData([]) } });
    });
    try {
        await page.goto(`/quality/manual-tests?workspaceId=${workspace.id}`);
        const main = page.locator("main#main-content");
        const breadcrumb = main.getByRole("navigation", { name: "Breadcrumb" });
        const card = main.getByRole("status", { name: /^Loading( page)?$/ });
        const symbol = card.locator("svg");
        await expect(card).toBeVisible();
        await expect(card).toHaveText("");
        await expect(breadcrumb).toBeVisible();
        const area = await main.boundingBox();
        const trail = await breadcrumb.boundingBox();
        const surface = await card.boundingBox();
        const spinner = await symbol.boundingBox();
        if (!area || !trail || !surface || !spinner) throw new Error("Page-loading layout is unavailable");
        expect(Math.abs(surface.x + surface.width / 2 - area.x - area.width / 2)).toBeLessThan(2);
        expect(
            Math.abs(surface.y + surface.height / 2 - (trail.y + trail.height + area.y + area.height) / 2),
        ).toBeLessThan(24);
        expect(Math.abs(spinner.x + spinner.width / 2 - surface.x - surface.width / 2)).toBeLessThan(2);
        expect(surface.y + surface.height).toBeLessThanOrEqual(900);
    } finally {
        firstPage.resolve();
    }
    await expect(page.getByRole("table", { name: "Manual tests" })).toBeVisible();
    await expect(page.locator("main .vq-page-loading")).toHaveCount(0);
});

test("manual assignment validates required steps and persists after reload", async ({ page }) => {
    await installed(page);
    const title = `Manual assignment ${randomUUID()}`;
    const { workspaceId, headers } = await editorScope(page, `manual-${randomUUID()}`, null);
    const workspaceRoot = `/api/v1/workspaces/${workspaceId}`;
    await page.goto(`/quality/manual-tests?workspaceId=${workspaceId}`);
    await page.getByRole("button", { name: "Assign manual test", exact: true }).click();
    const form = page.getByRole("dialog", { name: "Assign manual test" });
    const save = form.getByRole("button", { name: "Assign manual test", exact: true });
    await form.getByLabel("Test title").fill(title);
    await save.click();
    await expect(form.getByLabel("Instruction")).toHaveAttribute("aria-invalid", "true");
    await form.getByLabel("Instruction").fill("Open the order");
    await form.getByLabel("Expected result").fill("Order information is visible");
    await expect(form.getByRole("combobox", { name: "Requirement revision", exact: true })).toBeVisible();
    await expect(form.getByRole("combobox", { name: "Published case version", exact: true })).toBeVisible();
    const stepActions = form.getByRole("button", { name: "Step actions", exact: true });
    const board = form.locator(".vq-manual-board");
    const headingBox = await form.getByRole("heading", { name: "Test steps", exact: true }).boundingBox();
    const triggerBox = await stepActions.boundingBox();
    const boardBox = await board.boundingBox();
    if (!headingBox || !triggerBox || !boardBox) throw new Error("Manual step layout is unavailable");
    expect(headingBox.y + headingBox.height).toBeLessThan(boardBox.y);
    expect(triggerBox.y + triggerBox.height).toBeLessThan(boardBox.y);
    expect(Math.abs(triggerBox.x + triggerBox.width - boardBox.x - boardBox.width)).toBeLessThan(2);
    await stepActions.click();
    const stepMenu = form.getByRole("menu");
    await expect(stepMenu).toBeVisible();
    const menuBackground = await stepMenu.evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(menuBackground).toMatch(/^rgb\(/);
    await form.getByRole("menuitem", { name: "Add step", exact: true }).click();
    const first = form.getByRole("region", { name: "Step 1", exact: true });
    const second = form.getByRole("region", { name: "Step 2", exact: true });
    await second.getByLabel("Instruction").fill("Check the receipt");
    await second.getByLabel("Expected result").fill("The receipt amount is correct");
    const moveSecond = second.getByRole("button", { name: "Move step 2", exact: true });
    await first.scrollIntoViewIfNeeded();
    const from = await moveSecond.boundingBox();
    const to = await first.boundingBox();
    if (!from || !to) throw new Error("Manual step positions are unavailable");
    const x = from.x + from.width / 2;
    await page.mouse.move(x, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, to.y + to.height / 2, { steps: 12 });
    await page.mouse.up();
    await expect(first.getByLabel("Instruction")).toHaveValue("Check the receipt");
    await first.getByRole("button", { name: "Move step 1", exact: true }).press("ArrowDown");
    await expect(first.getByLabel("Instruction")).toHaveValue("Open the order");
    const created = page.waitForResponse(
        (response) => response.request().method() === "POST" && response.url().endsWith("/manual-tests"),
    );
    await save.click();
    const response = await created;
    expect(response.status(), await response.text()).toBe(200);
    const { data } = await response.json();
    expect(data).toMatchObject({
        title,
        state: "PENDING",
        steps: [{ instruction: "Open the order" }, { instruction: "Check the receipt" }],
    });
    await acknowledgeOperation(page, "Manual test assigned");
    await page.reload();
    const row = page.getByRole("table", { name: "Manual tests" }).getByRole("row", { name: new RegExp(title) });
    await expect(row.getByText(title, { exact: true })).toBeVisible();
    await row.getByRole("button", { name: "View manual test", exact: true }).click();
    const details = page.getByRole("dialog", { name: title, exact: true });
    await expect(details).toContainText("Open the order");
    const stepText = details.locator(".vq-manual-step-text").first();
    await expect(stepText.getByText("Instruction", { exact: true })).toHaveCSS("font-weight", "600");
    await expect(stepText.getByText("Expected result", { exact: true })).toHaveCSS("font-weight", "600");
    await expect(stepText.getByText("Open the order", { exact: true })).toHaveCSS("font-weight", "400");
    await expect(details.getByRole("button", { name: "Complete test", exact: true })).toBeDisabled();
    for (const [index, observation] of ["Order information is visible", "The receipt amount is correct"].entries()) {
        await details.getByRole("button", { name: "Record result", exact: true }).first().click();
        const step = page.getByRole("dialog", { name: `Step ${index + 1}`, exact: true });
        await step.getByRole("combobox", { name: "Step result" }).click();
        await page.getByRole("option", { name: "Passed", exact: true }).click();
        await step.getByLabel("Observation").fill(observation);
        await step.getByRole("button", { name: "Save result" }).click();
        await acknowledgeOperation(page, "Step result saved");
    }
    await expect(stepText.getByText("Observation", { exact: true })).toHaveCSS("font-weight", "400");
    const observedText = stepText.locator("dd").last();
    await expect(observedText).toHaveText("Order information is visible");
    await expect(observedText).toHaveCSS("font-weight", "400");
    await details.getByRole("button", { name: "Complete test", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Complete this manual test?" })
        .getByRole("button", { name: "Complete test", exact: true })
        .click();
    await acknowledgeOperation(page, "Manual test completed");
    await expect(details.getByRole("button", { name: "Edit result", exact: true })).toHaveCount(0);
    const saved = await page.request.get(`${workspaceRoot}/manual-tests/${data.id}`);
    expect(saved.ok(), await saved.text()).toBe(true);
    expect((await saved.json()).data).toMatchObject({
        state: "PASSED",
        steps: [
            { outcome: "PASSED", observation: "Order information is visible" },
            { outcome: "PASSED", observation: "The receipt amount is correct" },
        ],
    });
    await details.getByRole("button", { name: "Close", exact: true }).click();

    const invite = await page.request.post(`${workspaceRoot}/invitations`, {
        headers,
        data: { email: `tester-${randomUUID()}@example.com`, role: "EDITOR" },
    });
    expect(invite.status(), await invite.text()).toBe(201);
    const link = new URL((await invite.json()).data.invitationUrl);
    const teammate = "Manual QA teammate";
    const accepted = await page.request.post("/api/v1/auth/invitations/accept", {
        headers,
        data: {
            token: new URLSearchParams(link.hash.slice(1)).get("token"),
            displayName: teammate,
            password: "Manual testing 123!",
        },
    });
    expect(accepted.ok(), await accepted.text()).toBe(true);
    const teammateId = (await accepted.json()).data.id;
    const pendingTitle = "Manual testing with another assignee";
    const assigned = await page.request.post(`${workspaceRoot}/manual-tests`, {
        headers,
        data: {
            requestId: randomUUID(),
            assigneeId: teammateId,
            title: pendingTitle,
            steps: [{ instruction: "Open the receipt", expected: "The receipt is available" }],
        },
    });
    expect(assigned.ok(), await assigned.text()).toBe(true);
    const pending = page
        .getByRole("table", { name: "Manual tests" })
        .getByRole("row", { name: new RegExp(pendingTitle) });
    await page.reload();
    await expect(pending).toBeVisible();
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const filter = page.getByRole("dialog", { name: "Filter manual tests" });
    const assignee = filter.getByRole("combobox", { name: "Assignee", exact: true });
    const status = filter.getByRole("combobox", { name: "Status", exact: true });
    const picker = (name: string) =>
        filter.locator(".vq-workspace-picker").filter({ has: page.getByRole("combobox", { name, exact: true }) });
    const assigneeBox = await picker("Assignee").boundingBox();
    const stateBox = await picker("Status").boundingBox();
    const datesBox = await filter.getByRole("group", { name: "Assignment dates (UTC)" }).boundingBox();
    const cancel = filter.getByRole("button", { name: "Cancel", exact: true });
    const apply = filter.getByRole("button", { name: "Apply filters" });
    const cancelBox = await cancel.boundingBox();
    const applyBox = await apply.boundingBox();
    if (!assigneeBox || !stateBox || !datesBox || !cancelBox || !applyBox) {
        throw new Error("Manual filter layout is unavailable");
    }
    expect(assigneeBox.y + assigneeBox.height).toBeLessThan(stateBox.y);
    expect(stateBox.y + stateBox.height).toBeLessThan(datesBox.y);
    expect(Math.abs(assigneeBox.width - datesBox.width)).toBeLessThan(2);
    expect(Math.abs(stateBox.width - datesBox.width)).toBeLessThan(2);
    expect(Math.abs(applyBox.x + applyBox.width - datesBox.x - datesBox.width)).toBeLessThan(2);
    expect(Math.abs(cancelBox.y - applyBox.y)).toBeLessThan(2);
    await assignee.fill("Browser Administrator");
    await page.getByRole("option", { name: "Browser Administrator", exact: true }).click();
    await assignee.fill(teammate);
    await page.getByRole("option", { name: teammate, exact: true }).click();
    await assignee.press("Escape");
    await status.click();
    await filter.getByRole("option", { name: "Pending", exact: true }).click();
    await filter.getByRole("option", { name: "Passed", exact: true }).click();
    await status.press("Escape");
    const readFiltered = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === `${workspaceRoot}/manual-tests` && url.searchParams.has("assigneeIds");
    });
    await apply.click();
    const filtered = await readFiltered;
    const checked = new URL(filtered.url()).searchParams;
    expect(checked.get("assigneeIds")?.split(",").sort()).toEqual([data.assigneeId, teammateId].sort());
    expect(checked.get("states")).toBe("PASSED,PENDING");
    expect(checked.get("page")).toBe("1");
    expect((await filtered.json()).data.total).toBe(2);
    await expect(row).toBeVisible();
    await expect(pending).toBeVisible();

    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await expect(filter.getByRole("button", { name: `Remove ${teammate}` })).toBeVisible();
    await filter.getByRole("button", { name: "Remove Passed", exact: true }).click();
    await apply.click();
    await expect(row).toHaveCount(0);
    await expect(pending).toBeVisible();
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(row).toBeVisible();
});

for (const [theme, language] of [
    ["light", "zh"],
    ["dark", "en"],
]) {
    test(`manual test titles keep regular weight on hover in ${theme} theme`, async ({ page }) => {
        await consoleFixture(page, language);
        await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), theme);
        const assignment = {
            id: randomUUID(),
            title: "Checkout verification",
            state: "PENDING",
            assigneeId: randomUUID(),
            revision: 1,
            createdAt: "2026-12-07T01:00:00Z",
        };
        await page.route(`**/api/v1/workspaces/${workspace.id}/manual-tests?*`, (route) =>
            route.fulfill({
                json: { data: pageData([assignment, { ...assignment, id: randomUUID(), title: "Second test" }]) },
            }),
        );
        await page.goto(`/quality/manual-tests?workspaceId=${workspace.id}`);
        const title = page.getByRole("rowheader", { name: assignment.title, exact: true });
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(title).toHaveCSS("font-weight", "400");
        const adjacent = title.locator("xpath=following-sibling::td[1]");
        for (const edge of ["top", "bottom"]) {
            const property = `border-${edge}-width`;
            await expect(title).toHaveCSS(
                property,
                await adjacent.evaluate((cell, name) => getComputedStyle(cell).getPropertyValue(name), property),
            );
        }
        await title.hover();
        await expect(title).toHaveCSS("font-weight", "400");
    });
}
