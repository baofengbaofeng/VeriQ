import assert from "node:assert/strict";

/**
 * A missing workspace is a selection error. Never infer one from an earlier visit.
 */
export async function selectWorkspace(page, workspace) {
    const main = page.getByRole("main");
    const opener = main.getByRole("button", { name: "Select Workspace", exact: true });
    const picker = page.getByRole("combobox", { name: /^Workspace:/ });
    assert.equal(await main.getByRole("button", { name: "Retry Workspaces" }).count(), 0);
    assert.equal(await picker.getAttribute("data-workspace-id"), "");
    await opener.click();
    await page.getByRole("option", { name: workspace.name, exact: true }).waitFor();
    assert(await picker.evaluate((input) => document.activeElement === input));
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.waitForURL((url) => url.pathname === "/resources/datasets" && !url.search);
    await main.getByRole("heading", { name: "Dataset", exact: true }).waitFor();
    assert.equal(await picker.getAttribute("data-workspace-id"), workspace.id);
    assert.equal(await picker.getAttribute("aria-expanded"), "false");
    assert.equal(await main.getByRole("alert").count(), 0);
}

/**
 * Verify actual text bounds. A wrapped message must leave space above the retry button.
 */
export async function retryResource(page, endpoint, language, long = false) {
    const alert = page.getByRole("main").getByRole("alert");
    const retry = alert.getByRole("button", { name: language === "zh" ? "重试" : "Retry", exact: true });
    await retry.waitFor();
    const layout = await alert.evaluate((node) => {
        const message = node.querySelector(":scope > span");
        const button = node.querySelector("button");
        const range = document.createRange();
        range.selectNodeContents(message);
        const text = range.getBoundingClientRect();
        const action = button.getBoundingClientRect();
        const bounds = node.getBoundingClientRect();
        return {
            lines: new Set(Array.from(range.getClientRects(), (line) => Math.round(line.top))).size,
            below: action.top >= text.bottom,
            gap: Math.max(action.left - text.right, action.top - text.bottom),
            fits:
                bounds.left >= 0 &&
                bounds.right <= innerWidth &&
                text.left >= bounds.left &&
                text.right <= bounds.right &&
                text.top >= bounds.top &&
                text.bottom <= bounds.bottom &&
                action.right <= bounds.right &&
                action.bottom <= bounds.bottom &&
                node.scrollWidth <= node.clientWidth &&
                message.scrollWidth <= message.clientWidth,
        };
    });
    assert(layout.fits && layout.gap >= 8, JSON.stringify(layout));
    if (long) assert(layout.lines > 1 && layout.below, "Wrap long errors and place the retry button below");
    const [response] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === endpoint),
        retry.click(),
    ]);
    assert.equal(response.request().method(), "GET");
    assert.equal(response.status(), 404);
    await alert.filter({ hasText: "visual-missing-resource" }).waitFor();
}

/**
 * Fail the browser request once, then authorize the workspace and return a long unbroken diagnostic.
 */
export async function recoverWorkspace(page, language, address, endpoint, metadata) {
    const diagnostic = (language === "zh" ? "无法读取记录" : "MissingRecord").repeat(60);
    let requested = false;
    await page.route(
        (url) => url.pathname === endpoint,
        (route) => route.abort("failed"),
        { times: 1 },
    );
    await page.route(
        (url) => url.pathname === metadata,
        (route) => {
            requested = true;
            return route.fulfill({
                status: 404,
                json: { code: "NOT_FOUND", message: diagnostic, requestId: "visual-long-error" },
            });
        },
        { times: 1 },
    );
    const [failed] = await Promise.all([
        page.waitForEvent("requestfailed", (request) => new URL(request.url()).pathname === endpoint),
        page.goto(address, { waitUntil: "networkidle" }),
    ]);
    assert.equal(failed.method(), "GET");
    const main = page.getByRole("main");
    const retry = main.getByRole("button", {
        name: language === "zh" ? "重试工作区列表" : "Retry Workspaces",
        exact: true,
    });
    await retry.waitFor();
    assert(!requested, "A failed authorization must not reach the resource");
    const [read] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === endpoint),
        retry.click(),
    ]);
    assert.equal(read.request().method(), "GET");
    assert.equal(read.status(), 200);
    await main.getByRole("alert").filter({ hasText: diagnostic }).waitFor();
    assert(await page.locator(".vq-workspace-picker input").evaluate((input) => document.activeElement === input));
    await retryResource(page, metadata, language, true);
}
