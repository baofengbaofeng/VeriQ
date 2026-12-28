import { randomUUID } from "node:crypto";
import { expect, test } from "../../support/interactive-test";
import { acknowledgeOperation, editorScope } from "../support/editor-fixture";
import { consoleFixture, pageData, user, workspace } from "../support/mock-console";
import { installed } from "../support/install-console";

test("initial manual tests loading is centered in the main pane below the breadcrumb", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await consoleFixture(page.context());
    const firstPage = Promise.withResolvers<void>();
    await page.route(`**/workspaces/${workspace.id}/manual-tests?*`, async (route) => {
        await firstPage.promise;
        await route.fulfill({ json: pageData([]) });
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

test.describe("calendar in a different browser time zone", () => {
    test.use({ timezoneId: "UTC" });
    test("manual calendar today follows the account even when the browser is on the previous day", async ({ page }) => {
        await consoleFixture(page);
        await page.clock.setFixedTime(new Date("2026-01-31T18:00:00Z"));
        await page.route("**/api/v1/account/preferences", (route) =>
            route.fulfill({ json: { sorts: {}, timeZone: "Asia/Shanghai" } }),
        );
        await page.goto(`/quality/manual-tests?workspaceId=${workspace.id}`);
        await page.getByRole("button", { name: "Filter", exact: true }).click();
        const filter = page.getByRole("dialog", { name: "Filter manual tests" });
        await filter.getByRole("button", { name: /^Select start date/ }).click();
        const today = page.locator(".vq-audit-calendar [data-today]");
        await expect(today).toHaveText("1");
        await today.click();
        const submitted = page.waitForRequest(
            (request) => request.url().includes("/manual-tests?") && request.url().includes("fromAt="),
        );
        await filter.getByRole("button", { name: "Apply filters" }).click();
        const params = new URL((await submitted).url()).searchParams;
        expect(params.get("fromAt")).toBe("2026-01-31T16:00:00.000Z");
        expect(params.has("toAt")).toBe(false);
    });
});

test("manual assignment dates follow the account time zone across daylight saving changes", async ({ page }) => {
    await consoleFixture(page);
    await page.route("**/api/v1/account/preferences", (route) =>
        route.fulfill({ json: { sorts: {}, timeZone: "America/New_York" } }),
    );
    const path = `/api/v1/workspaces/${workspace.id}/manual-tests`;
    await page.route(`**${path}?*`, (route) => route.fulfill({ json: pageData() }));
    await page.goto(`/quality/manual-tests?workspaceId=${workspace.id}`);
    const dialog = page.getByRole("dialog", { name: "Filter manual tests" });
    for (const [month, day, fromAt, toAt] of [
        ["03", "08", "2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"],
        ["11", "01", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"],
    ] as const) {
        await page.getByRole("button", { name: "Filter", exact: true }).click();
        await expect(dialog.getByRole("group", { name: "Assignment dates", exact: true })).toBeVisible();
        for (const name of ["Start date", "End date"]) {
            const control = dialog.getByRole("group", { name, exact: true });
            for (const [part, value] of Object.entries({ year: "2026", month, day })) {
                const segment = control.locator(`[role="spinbutton"][data-type="${part}"]`);
                await segment.focus();
                await segment.pressSequentially(value);
            }
        }
        const submitted = page.waitForRequest((request) => {
            const url = new URL(request.url());
            return url.pathname === path && url.searchParams.has("fromAt");
        });
        await dialog.getByRole("button", { name: "Apply filters" }).click();
        const params = new URL((await submitted).url()).searchParams;
        expect(params.get("fromAt")).toBe(fromAt);
        expect(params.get("toAt")).toBe(toAt);
        expect(params.has("from") || params.has("to")).toBe(false);
    }
});

const selectorTitle =
    "manual requirement revision searches only parsed documents " +
    "and source selectors separate table columns from compact selections";
test(selectorTitle, async ({ page }) => {
    await consoleFixture(page, "zh");
    const document = { documentId: randomUUID(), key: "REFUND", revision: 2, title: "退款规则", parseStatus: "PARSED" };
    const version = { id: randomUUID(), resourceName: "退款成功", versionNo: 12, kind: "CASE" };
    const longVersion = { ...version, id: randomUUID(), resourceName: "报表·报表导出全链路".repeat(8), versionNo: 123 };
    const queries: URLSearchParams[] = [];
    await page.route(`**/api/v1/workspaces/${workspace.id}/requirement-documents?*`, (route) => {
        queries.push(new URL(route.request().url()).searchParams);
        return route.fulfill({ json: pageData([document]) });
    });
    await page.route(`**/api/v1/workspaces/${workspace.id}/resource-version-options?*`, (route) =>
        route.fulfill({ json: pageData([version, longVersion]) }),
    );
    await page.goto(`/quality/manual-tests?workspaceId=${workspace.id}`);
    await page.getByRole("button", { name: "分派人工测试", exact: true }).click();
    const revision = page.getByRole("combobox", { name: "需求修订", exact: true });
    const revisionFrame = revision.locator("..");
    const restingBorder = await revisionFrame.evaluate((element) => getComputedStyle(element).borderColor);
    await revision.click();
    const option = page.getByRole("option", { name: /REFUND/ });
    const fields = ["REFUND", "V2", "退款规则"];
    await expect(option.locator(":scope > span")).toHaveText(fields);
    const headers = page.getByRole("listbox").locator(".vq-option-header > span");
    await expect(headers).toHaveText(["编码", "版本", "标题", ""]);
    await expect(headers.last()).toHaveCSS("width", "50px");
    const starts = await headers.evaluateAll((cells) => cells.slice(0, -1).map((c) => c.getBoundingClientRect().left));
    expect(
        await option.locator(":scope > span").evaluateAll((cells) => cells.map((c) => c.getBoundingClientRect().left)),
    ).toEqual(starts);
    await revision.fill("退款");
    await expect.poll(() => queries.at(-1)?.get("q")).toBe("退款");
    await option.click();
    await expect(revision).toHaveValue(fields.join(" "));
    const summary = revisionFrame.locator(".vq-option-summary");
    await expect(summary).toHaveText("退款规则（REFUND） · V2");
    await expect(revisionFrame).toHaveCSS("height", "36px");
    const gaps = await summary.evaluate((node) => {
        const [name, code, dot, version] = Array.from(node.children, (item) => item.getBoundingClientRect());
        return version ? [code.left - name.right, dot.left - code.right, version.left - dot.right] : [];
    });
    expect(gaps).toEqual([0, 6, 6]);
    await expect(revision).toBeFocused();
    await expect(revisionFrame).toHaveCSS("outline-style", "none");
    await expect(revisionFrame).toHaveCSS("border-color", restingBorder);
    for (const query of queries) {
        expect(query.get("parseStatuses")).toBe("PARSED");
        expect(query.has("parsedOnly")).toBe(false);
        expect(query.get("page")).toBe("1");
        expect(query.get("size")).toBe("100");
    }
    const published = page.getByRole("combobox", { name: "已发布用例版本", exact: true });
    await published.click();
    const publishedOption = page.getByRole("option", { name: /退款成功/ });
    const caseFields = ["退款成功", "V12"];
    await expect(publishedOption.locator(":scope > span")).toHaveText(caseFields);
    await expect(headers).toHaveText(["用例名称", "版本", ""]);
    await expect(headers.last()).toHaveCSS("width", "50px");
    await publishedOption.click();
    await expect(published).toHaveValue(caseFields.join(" "));
    await expect(published.locator("..").locator(".vq-option-summary")).toHaveText("退款成功 · V12");
    await expect(published).toBeFocused();
    await expect(published.locator("..")).toHaveCSS("outline-style", "none");
    await published.click();
    await page.getByRole("option", { name: /报表导出/ }).waitFor();
    await published.press("ArrowUp");
    await published.press("Enter");
    const selected = published.locator("..").locator(".vq-option-summary");
    await expect(selected.locator(".vq-option-version")).toHaveText("V123");
    const name = selected.locator(".vq-option-name");
    expect(await name.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
    expect(await selected.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    // The pointer is still over the trigger after the keyboard selection. Re-enter it to request a hint.
    await page.mouse.move(20, 20);
    await published.hover();
    await expect(page.getByRole("tooltip")).toContainText(longVersion.resourceName);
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
    await expect(board.getByRole("status")).toHaveText("Reordering finished");
    await first.getByRole("button", { name: "Move step 1", exact: true }).press("ArrowDown");
    await expect(first.getByLabel("Instruction")).toHaveValue("Open the order");
    const created = page.waitForResponse(
        (response) => response.request().method() === "POST" && response.url().endsWith("/manual-tests"),
    );
    await save.click();
    const response = await created;
    expect(response.status(), await response.text()).toBe(200);
    const data = await response.json();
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
    await expect(stepText.getByText("Instruction", { exact: true })).toHaveCSS("font-weight", "400");
    await expect(stepText.getByText("Expected result", { exact: true })).toHaveCSS("font-weight", "400");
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
    await expect(details).toBeFocused();
    await expect(details.getByRole("button", { name: "Edit result", exact: true })).toHaveCount(0);
    const saved = await page.request.get(`${workspaceRoot}/manual-tests/${data.id}`);
    expect(saved.ok(), await saved.text()).toBe(true);
    expect(await saved.json()).toMatchObject({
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
    const link = new URL((await invite.json()).invitationUrl);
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
    const teammateId = (await accepted.json()).id;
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
    const datesBox = await filter.getByRole("group", { name: "Assignment dates", exact: true }).boundingBox();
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
    expect((await filtered.json()).total).toBe(2);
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
    test(`manual steps align with the form and keep keyboard focus after removal in ${theme} theme`, async ({
        page,
    }) => {
        await consoleFixture(page, language);
        await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), theme);
        await page.goto(`/quality/manual-tests?workspaceId=${workspace.id}`);
        const name = language === "zh" ? "分派人工测试" : "Assign manual test";
        const assign = page.getByRole("button", { name, exact: true });
        await assign.press("Enter");
        const drawer = page.getByRole("dialog", { name, exact: true });
        const actions = drawer.getByRole("button", { name: /^(步骤操作|Step actions)$/ });
        const add = /^(添加步骤|Add step)$/;
        const instructions = drawer.getByRole("textbox", { name: /操作说明|Instruction/ });
        await instructions.first().fill("Keep this instruction");
        await actions.press("Enter");
        await drawer.getByRole("menuitem", { name: add }).press("Enter");
        await expect(instructions).toHaveCount(2);
        await expect(instructions.last()).toBeFocused();
        const rows = await instructions.first().evaluate((field: HTMLTextAreaElement) => {
            const style = getComputedStyle(field);
            return (
                (field.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) /
                parseFloat(style.lineHeight)
            );
        });
        expect.soft(rows).toBeCloseTo(2, 1);
        await expect(instructions.first()).toHaveCSS("resize", "vertical");
        const bounds = await drawer.locator('input[name="title"], textarea').evaluateAll((fields) =>
            fields.map((field) => {
                const { left, right } = field.getBoundingClientRect();
                return { left, right };
            }),
        );
        expect(bounds).toHaveLength(5);
        for (const field of bounds.slice(1)) {
            expect.soft(Math.abs(field.left - bounds[0].left)).toBeLessThanOrEqual(1);
            expect.soft(Math.abs(field.right - bounds[0].right)).toBeLessThanOrEqual(1);
        }
        const remove = drawer.getByRole("button", { name: /移除步骤|Remove step/ });
        await remove.last().press("Enter");
        await expect(instructions).toHaveCount(1);
        await expect(instructions.first()).toHaveValue("Keep this instruction");
        await expect(instructions.first()).toBeFocused();
        await remove.first().press("Enter");
        await expect(instructions).toHaveCount(0);
        await expect(drawer.getByRole("button", { name, exact: true })).toBeDisabled();
        await expect(actions).toBeFocused();
        await actions.press("Enter");
        await expect(drawer.getByRole("menuitem", { name: /清理全部步骤|Clear all steps/ })).toBeDisabled();
        await drawer.getByRole("menuitem", { name: add }).press("Enter");
        await expect(instructions.first()).toHaveValue("");
        await expect(instructions.first()).toBeFocused();
        await expect(drawer.getByRole("button", { name, exact: true })).toBeEnabled();
        await page.keyboard.press("Escape");
        await expect(drawer).toBeHidden();
        await expect(assign).toBeFocused();
    });

    test(`manual retest links directly to the original test in ${theme} theme`, async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await consoleFixture(page, language);
        await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), theme);
        const original = {
            id: randomUUID(),
            title: "Original checkout",
            state: "FAILED",
            assigneeId: randomUUID(),
            revision: 1,
            createdAt: "2026-12-07T01:00:00Z",
            steps: [{ number: 1, instruction: "Checkout", expected: "Order created", outcome: "FAILED" }],
        };
        const retest = {
            ...original,
            id: randomUUID(),
            title: "Checkout retest",
            assigneeId: randomUUID(),
            assigneeName: "林晓",
            state: "PASSED",
            retestOfId: original.id,
            steps: [{ ...original.steps[0], outcome: "PASSED" }],
        };
        const root = `**/api/v1/workspaces/${workspace.id}/manual-tests`;
        await page.route(`${root}?*`, (route) => route.fulfill({ json: pageData([retest, original]) }));
        for (const record of [original, retest]) {
            await page.route(`${root}/${record.id}`, (route) => route.fulfill({ json: record }));
        }
        const path = `/quality/manual-tests?workspaceId=${workspace.id}&manualExecutionId=`;
        await page.goto(path + retest.id);
        const drawer = page.getByRole("dialog", { name: retest.title });
        await expect(drawer.getByRole("cell", { name: retest.assigneeName, exact: true })).toBeVisible();
        const steps = drawer.getByRole("list", { name: /测试步骤|Test steps/ });
        await expect(steps).toHaveCSS("padding-inline-start", "0px");
        await expect(steps.getByRole("listitem")).toHaveCSS("border-inline-start-width", "0px");
        await expect(drawer).not.toContainText(retest.assigneeId);
        const link = drawer.getByRole("link", { name: original.id, exact: true });
        await expect(link).toHaveAttribute("href", path + original.id);
        await expect(link).toHaveCSS("text-decoration-line", "none");
        await link.hover();
        await expect(link).toHaveCSS("text-decoration-line", "none");
        const id = drawer.getByText(retest.id, { exact: true });
        const left = await id.evaluate((el) => el.getBoundingClientRect().left);
        expect(Math.abs((await link.evaluate((el) => el.getBoundingClientRect().left)) - left)).toBeLessThan(2);
        const cell = drawer.getByRole("cell").filter({ has: page.getByRole("link", { name: original.id }) });
        expect(await cell.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await link.press("Enter");
        const originalDrawer = page.getByRole("dialog", { name: original.title });
        const unavailable = language === "zh" ? "名称不可用" : "Name unavailable";
        await expect(originalDrawer.getByRole("cell", { name: unavailable, exact: true })).toBeVisible();
        await expect(originalDrawer).not.toContainText(original.assigneeId);
        await page.goBack();
        await expect(link).toBeVisible();
    });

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
                json: pageData([assignment, { ...assignment, id: randomUUID(), title: "Second test" }]),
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

test("manual retry and blank blocked observations focus a control that can resolve the issue", async ({ page }) => {
    await consoleFixture(page);
    const root = `**/api/v1/workspaces/${workspace.id}/manual-tests`;
    const item = {
        id: randomUUID(),
        title: "Invoice check",
        assigneeId: user.id,
        state: "PENDING",
        revision: 1,
        createdAt: "2026-12-07T01:00:00Z",
        steps: [{ number: 1, instruction: "Checkout", expected: "Receipt" }],
    };
    let reads = 0;
    await page.route(`${root}?*`, (route) =>
        route.fulfill(
            reads++ ? { json: pageData([item]) } : { status: 503, json: { code: "UNAVAILABLE", message: "Retry" } },
        ),
    );
    await page.route(`${root}/${item.id}`, (route) => route.fulfill({ json: item }));
    await page.goto(`/quality/manual-tests?workspaceId=${workspace.id}`);
    await page.getByRole("button", { name: "Retry", exact: true }).press("Enter");
    await expect(page.getByRole("searchbox", { name: "Search manual tests" })).toBeFocused();
    await page.getByRole("button", { name: "View manual test" }).click();
    await page.getByRole("button", { name: "Record result" }).click();
    await page.getByRole("combobox", { name: "Step result" }).click();
    await page.getByRole("option", { name: "Blocked" }).click();
    const observation = page.getByRole("textbox", { name: "Observation" });
    await observation.fill("   ");
    await page.getByRole("button", { name: "Save result" }).click();
    await expect(observation).toBeFocused();
    await expect(observation).toHaveAttribute("aria-invalid", "true");
    await observation.fill("Waiting for approval");
    await expect(observation).not.toHaveAttribute("aria-invalid", "true");
});

test("manual retest reuses one sheet and assignees collapse back to the first page", async ({ page }) => {
    await consoleFixture(page);
    const root = `**/api/v1/workspaces/${workspace.id}`;
    const original = {
        id: randomUUID(),
        title: "Invoice review",
        state: "FAILED",
        assigneeId: randomUUID(),
        revision: 1,
        createdAt: "2026-12-07T01:00:00Z",
        steps: [{ number: 1, instruction: "Checkout", expected: "Order created", outcome: "FAILED" }],
    };
    const members = Array.from({ length: 26 }, (_, i) => ({ userId: randomUUID(), displayName: `Reviewer ${i + 1}` }));
    await page.route(`${root}/members?*`, (route) => {
        const number = Number(new URL(route.request().url()).searchParams.get("page"));
        return route.fulfill({
            json: {
                ...pageData(number === 1 ? members.slice(0, 25) : members.slice(25)),
                page: number,
                total: 26,
                totalPages: 2,
            },
        });
    });
    await page.route(`${root}/manual-tests?*`, (route) => route.fulfill({ json: pageData([original]) }));
    await page.route(`${root}/manual-tests/${original.id}`, (route) => route.fulfill({ json: original }));
    await page.goto(`/quality/manual-tests?workspaceId=${workspace.id}`);
    await page.getByRole("button", { name: "View manual test" }).click();
    const assign = page.getByRole("button", { name: "Assign retest", exact: true });
    await assign.press("Enter");
    await expect(page.locator('[data-vq-dialog="sheet"]')).toHaveCount(1);
    const title = page.getByRole("textbox", { name: "Test title" });
    await expect(title).toBeFocused();
    await title.fill("Discard this title");
    await page.getByRole("combobox", { name: "Assignee" }).click();
    const last = page.getByRole("option", { name: "Reviewer 26" });
    await page.getByRole("button", { name: "Load more" }).press("Enter");
    await expect(last).toBeVisible();
    await page.getByRole("button", { name: "Load less" }).press("Enter");
    await expect(last).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(assign).toBeFocused();
    await assign.click();
    await expect(title).toHaveValue(original.title);
    await page.keyboard.press("Escape");
    await expect(assign).toBeFocused();
});

test("manual test links reject two execution IDs before opening either detail", async ({ page }) => {
    await consoleFixture(page);
    const root = `/api/v1/workspaces/${workspace.id}/manual-tests`;
    const item = {
        id: randomUUID(),
        state: "PENDING",
        title: "Original test",
        assigneeId: user.id,
        revision: 1,
        createdAt: "2026-12-07T01:00:00Z",
        steps: [{ number: 1, instruction: "Check", expected: "Ready" }],
    };
    const reads: string[] = [];
    await page.route(`**${root}?*`, (route) => route.fulfill({ json: pageData([item]) }));
    await page.route(`**${root}/*`, (route) => {
        reads.push(new URL(route.request().url()).pathname);
        return route.fulfill({ json: item });
    });
    const target = `/quality/manual-tests?workspaceId=${workspace.id}&manualExecutionId=${item.id}`;
    await page.goto(target + "&manualExecutionId=" + randomUUID());
    await expect(page.locator(".vq-manual-table tbody th")).toHaveText(item.title);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("alert")).toContainText("Invalid manual test link");
    expect(reads).toEqual([]);
    await page.goto(target);
    await expect(page.getByRole("dialog", { name: item.title })).toBeVisible();
    expect(reads).toEqual([`${root}/${item.id}`]);
});

for (const language of ["zh", "en"] as const) {
    test(`manual tests retry a failed page 2 refresh inside the table in ${language}`, async ({ page }) => {
        const zh = language === "zh";
        await consoleFixture(page, language);
        await page.addInitScript((value) => localStorage.setItem("veriq.theme", value), zh ? "dark" : "light");
        const items = Array.from({ length: 11 }, (_, index) => ({
            id: randomUUID(),
            title: `Invoice ${index + 1}`,
            assigneeId: user.id,
            state: "PENDING",
            createdAt: "2026-12-07T01:00:00Z",
            stepCount: 1,
        }));
        const queries: string[] = [];
        await page.route(`**/api/v1/workspaces/${workspace.id}/manual-tests?*`, (route) => {
            const url = new URL(route.request().url());
            const number = Number(url.searchParams.get("page"));
            if (number === 2) {
                queries.push(url.search);
                if (queries.length === 2) {
                    return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Read failed" } });
                }
            }
            const rows = number === 1 ? items.slice(0, 10) : items.slice(10);
            return route.fulfill({ json: { ...pageData(rows), page: number, size: 10, total: 11, totalPages: 2 } });
        });
        await page.goto(`/quality/manual-tests?workspaceId=${workspace.id}`);
        const label = zh ? "人工测试" : "Manual tests";
        const table = page.getByRole("table", { name: label, exact: true });
        const pages = page.getByRole("navigation", { name: label, exact: true }).locator(".vq-page");
        const count = page.locator(".vq-data-table").filter({ has: table }).locator(".vq-data-table-count");
        const search = page.getByRole("searchbox", { name: zh ? "搜索人工测试" : "Search manual tests" });
        const view = table.getByRole("button", { name: zh ? "查看人工测试" : "View manual test" });
        const filtered = page.waitForResponse(
            (response) => new URL(response.url()).searchParams.get("q") === "Invoice",
        );
        await search.fill("Invoice");
        await filtered;
        await pages.nth(1).press("Enter");
        await expect(table.getByText("Invoice 11", { exact: true })).toBeVisible();
        const columns = await table.getByRole("columnheader").count();
        await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        const error = table.getByRole("cell").filter({ has: page.getByRole("alert") });
        await expect(error).toContainText("Read failed");
        await expect(error).toHaveAttribute("colspan", String(columns));
        expect(await error.evaluate((cell) => cell.getBoundingClientRect().height)).toBeCloseTo(48, 0);
        await expect(view).toHaveCount(0);
        await expect(pages).toHaveText(["1"]);
        await expect(count).toHaveText(zh ? "显示第 0 至 0 条" : "Showing 0 to 0");
        await error.getByRole("button").press("Enter");
        await expect(search).toBeFocused();
        await expect(search).toHaveValue("Invoice");
        await expect(view).toBeVisible();
        await expect(pages.nth(1)).toHaveAttribute("aria-current", "page");
        await expect(count).toContainText(zh ? "共 11 条" : "of 11 entries");
        expect(queries).toEqual([queries[0], queries[0], queries[0]]);
    });
}
