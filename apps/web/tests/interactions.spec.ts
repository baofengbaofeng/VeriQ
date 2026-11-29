/**
 * 抽屉回归按指针层级、嵌套键盘关闭、原始焦点与长提示拆分，确保一个缺陷不会遮蔽其它独立行为的诊断结果。
 * 用例通过测试入口组合实际组件，断言真实浏览器交互，不检查源码或样式字符串。
 * 所有选择器使用角色、可访问名称或公开字段标签，鼠标操作不跳过命中测试。
 */
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

/**
 * 真实表单发出的修订和查询由独立 HTTP 夹具应答，其他类型继续交给各用例自己的传输边界。
 */
async function serveFormPages(page: Page, pattern = "**/table-queries**") {
    type Value =
        | { terms: string[] }
        | { name: string }
        | { declared: string[]; keys: string[] }
        | [string, { type: string }]
        | { row: { key: string } }
        | { header: string; field: string; type: string; _known: boolean };
    type Row = { id: string; value: Value };
    const ordinaryKinds = ["FORM_ROWS", "DATASET_FIELDS", "DATASET_ROWS", "IMPORT_MAPPING"];
    const tables = new Map<string, { kind: string; rows: Row[]; revision: number }>();
    const repairInputs: { declared: string[]; keys: string[] }[] = [];
    function project(kind: string, rows: Row[]) {
        if (kind === "IMPORT_MAPPING")
            return rows.toSorted((a, b) => Number(knownColumn(a.value)) - Number(knownColumn(b.value)));
        if (kind !== "V1_UNDECLARED_FIELDS") return rows;
        const source = rows[0]!.value as { declared: string[]; keys: string[] };
        expect(Object.keys(source).sort()).toEqual(["declared", "keys"]);
        repairInputs.push(source);
        return source.keys
            .filter((k) => !source.declared.includes(k))
            .map((name) => ({ id: createHash("sha256").update(name).digest("hex"), value: { name } }));
    }
    function knownColumn(value: Value) {
        return "_known" in value && value._known;
    }
    function searchableTerms(value: Value) {
        if (Array.isArray(value)) return [value[0], value[1].type];
        if ("row" in value) return [value.row.key];
        if ("header" in value) return [value.header, value.field, value.type];
        if ("terms" in value) return value.terms;
        if ("name" in value) return [value.name];
        throw new Error("Expected a projected row");
    }
    await page.route(pattern, async (route) => {
        const req = route.request(),
            url = new URL(req.url()),
            id = url.pathname.split("/").at(-1)!;
        const existing = tables.get(id);
        if (req.method() === "POST" && [...ordinaryKinds, "V1_UNDECLARED_FIELDS"].includes(req.postDataJSON().kind)) {
            const key = randomUUID();
            const { kind, rows } = req.postDataJSON();
            tables.set(key, { kind, rows: project(kind, rows), revision: 1 });
            return route.fulfill({ json: { data: { id: key, revision: 1, expiresAt: "2099-01-01T00:00:00Z" } } });
        }
        if (!existing) return route.fallback();
        if (req.method() === "DELETE") {
            tables.delete(id);
            return route.fulfill({ status: 204 });
        }
        if (req.method() === "PUT") {
            expect(req.postDataJSON().revision).toBe(existing.revision);
            existing.rows = project(existing.kind, req.postDataJSON().rows);
            return route.fulfill({
                json: { data: { id, revision: ++existing.revision, expiresAt: "2099-01-01T00:00:00Z" } },
            });
        }
        expect(url.searchParams.get("revision")).toBe(String(existing.revision));
        const n = Number(url.searchParams.get("page")),
            size = Number(url.searchParams.get("size")),
            q = url.searchParams.get("q")?.toLowerCase() ?? "";
        const rows = existing.rows.filter((row) =>
            searchableTerms(row.value).some((term) => term.toLowerCase().includes(q)),
        );
        return route.fulfill({
            json: {
                data: {
                    items: rows.slice((n - 1) * size, n * size),
                    page: n,
                    size,
                    total: rows.length,
                    totalPages: Math.ceil(rows.length / size),
                    revision: existing.revision,
                },
            },
        });
    });
    return {
        sources: repairInputs,
        activeRepairs: () => Array.from(tables.values()).filter((t) => t.kind === "V1_UNDECLARED_FIELDS").length,
    };
}

/**
 * 通过真实下拉、分页、搜索和文件下载检查可见行范围，确保特殊单元格写进 CSV 时仍为普通数据且保留引号和换行。
 */
test("data table shows the current range and downloads only the visible page", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    await page.route("**/fixture/data-table?*", async (route) => {
        const params = new URL(route.request().url()).searchParams;
        const page = Number(params.get("page")),
            size = Number(params.get("size"));
        const rows = Array.from({ length: 12 }, (_, index) => ({
            name: "Record " + String(index + 1).padStart(2, "0"),
            note: index === 5 ? "=1+2" : index === 6 ? 'Value, "quoted"\nnew line' : "",
        })).filter((row) => row.name.includes(params.get("q") ?? ""));
        await route.fulfill({
            json: {
                items: rows.slice((page - 1) * size, page * size),
                total: rows.length,
                page,
                size,
                totalPages: Math.ceil(rows.length / size),
            },
        });
    });
    await page.goto("/tests/interaction-fixture.html?data-table");
    const table = page.getByRole("table", { name: "Example records" });
    const pager = page.getByRole("navigation", { name: "Example record pages" });
    await expect(table.getByRole("row")).toHaveCount(13);
    const size = page.getByRole("combobox", { name: "Rows per page" });
    const search = page.getByRole("searchbox", { name: "Search records" });
    const download = page.getByRole("button", { name: "Download", exact: true });
    await size.click({ timeout: 1500 });
    await page.getByRole("option", { name: "5", exact: true }).click();
    const range = page.getByText("Showing 1 to 5 of 12 entries", { exact: true });
    await expect(range).toBeVisible();
    /**
     * 工具栏与页脚的左右布局通过坐标验证，字号从旧表格的同一单元格读取，避免在测试里重建断点样式。
     */
    const [capacityBox, searchBox, downloadBox, rangeBox, pagerBox, tableBox] = await Promise.all(
        [size, search, download, range, pager, table].map((element) => element.boundingBox()),
    );
    if (!capacityBox || !searchBox || !downloadBox || !rangeBox || !pagerBox || !tableBox) {
        throw new Error("The table controls are missing from the rendered layout");
    }
    expect(capacityBox.x + capacityBox.width).toBeLessThan(searchBox.x);
    expect(searchBox.x + searchBox.width).toBeLessThan(downloadBox.x);
    expect(capacityBox.y + capacityBox.height).toBeLessThan(tableBox.y);
    expect(rangeBox.y).toBeGreaterThan(tableBox.y + tableBox.height);
    expect(rangeBox.x + rangeBox.width).toBeLessThan(pagerBox.x);
    const fontSize = await table.getByRole("cell", { name: "Record 01" }).evaluate((cell) => {
        return getComputedStyle(cell).fontSize;
    });
    for (const control of [size, search, download, range, pager.getByRole("button", { name: "Next" })]) {
        await expect(control).toHaveCSS("font-size", fontSize);
    }
    await expect(table.getByRole("row")).toHaveCount(6);
    await pager.getByRole("button", { name: "Next" }).click();
    await expect(page.getByText("Showing 6 to 10 of 12 entries", { exact: true })).toBeVisible();
    await expect(pager.locator("[aria-current=page]")).toHaveText("2");
    const [file] = await Promise.all([page.waitForEvent("download"), download.click()]);
    expect(file.suggestedFilename()).toBe("Example-records.csv");
    const csv = await readFile(await file.path(), "utf8");
    expect(csv).toBe(
        '\uFEFF"Name","Note"\r\n' +
            '"Record 06","\'=1+2"\r\n"Record 07","Value, ""quoted""\nnew line"\r\n' +
            '"Record 08",""\r\n"Record 09",""\r\n"Record 10",""\r\n',
    );
    await search.fill("Record 12");
    await expect(pager.locator("[aria-current=page]")).toHaveText("1");
    await expect(page.getByText("Showing 1 to 1 of 1 entries", { exact: true })).toBeVisible();
    await expect(table.getByRole("cell", { name: "Record 12" })).toBeVisible();
    await search.fill("unmatched");
    await expect(page.getByText("Showing 0 to 0 of 0 entries", { exact: true })).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "Name" })).toBeVisible();
    await expect(table.getByRole("cell", { name: "No matching records." })).toBeVisible();
    await expect(download).toBeDisabled();
    await expect(pager.getByRole("button", { name: "Next" })).toBeDisabled();
    await page.goto("/tests/interaction-fixture.html?data-table&viewer");
    await expect(table.getByRole("cell", { name: "Record 01" })).toBeVisible();
    await expect(download).toBeDisabled();
    await search.fill("Record 12");
    await expect(table.getByRole("cell", { name: "Record 12" })).toBeVisible();
});

/**
 * 严格模式重放不能中止随后挂载的目录；验证真实请求到达并成功显示空列表的表头和数据行提示。
 */
test("resource directory loads after StrictMode effect replay", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const path = "/api/v1/workspaces/00000000-0000-4000-8000-000000000001/resources";
    let completedReads = 0;
    await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        expect(request.method()).toBe("GET");
        expect(url.pathname).toBe(path);
        expect(url.searchParams.get("kind")).toBe("DATASET");
        expect(url.searchParams.get("page")).toBe("1");
        expect(url.searchParams.get("size")).toBe("25");
        await route.fulfill({ json: { code: "OK", data: { items: [], page: 1, size: 25, total: 0, totalPages: 0 } } });
        completedReads++;
    });
    await page.goto("/tests/interaction-fixture.html?resource-directory");
    await expect(page.getByRole("columnheader", { name: "Name", exact: true })).toBeVisible({ timeout: 30000 });
    await expect(page.getByText("No resources in this Workspace.", { exact: true })).toBeVisible();
    expect(completedReads).toBeGreaterThan(0);
});

/**
 * 将只读会话放入真实抽屉，检查列表样式与长短历史滚动，并保留紧凑控件和发送前草稿的行为断言。
 */
async function expectAgentDrawerComposer(page: Page) {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const agentPath = `/api/v1/workspaces/${workspaceId}/agent`;
    const providerId = "00000000-0000-4000-8000-000000000002";
    const session = {
        id: "00000000-0000-4000-8000-000000000003",
        workspaceId,
        title: "Synthetic conversation",
        createdAt: "2026-01-01T00:00:00Z",
        archived: false,
    };
    const text = "A previously saved synthetic message";
    const reply = [
        "Read this first.",
        "",
        "- [Unordered entry](https://example.test/unordered)",
        "",
        "1. [Ordered entry](https://example.test/ordered)",
    ].join("\n");
    let turnCount = 1;
    const unexpectedMethods: string[] = [];
    await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() !== "GET") {
            unexpectedMethods.push(request.method());
            return route.abort();
        }
        if (url.pathname === `${agentPath}/settings`) {
            return route.fulfill({
                json: {
                    data: {
                        defaultProviderId: providerId,
                        agentProviderId: null,
                        resolvedProviderId: providerId,
                        providerStatus: "READY",
                    },
                },
            });
        }
        if (url.pathname === `${agentPath}/sessions`) {
            const archived = url.searchParams.get("archived") === "true";
            return route.fulfill({
                json: {
                    data: {
                        items: archived ? [] : [session],
                        page: 1,
                        size: 25,
                        total: archived ? 0 : 1,
                        totalPages: archived ? 0 : 1,
                    },
                },
            });
        }
        if (url.pathname === `${agentPath}/sessions/${session.id}`) return route.fulfill({ json: { data: session } });
        if (url.pathname === `${agentPath}/sessions/${session.id}/tasks`)
            return route.fulfill({ json: { data: { items: [] } } });
        if (url.pathname === `${agentPath}/sessions/${session.id}/turns`) {
            const turns = Array.from({ length: turnCount }, (_, index) => ({
                id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, "0")}`,
                text: index ? `Synthetic message ${index + 1}` : text,
                reply,
                status: "COMPLETED",
                createdAt: session.createdAt,
            }));
            return route.fulfill({
                json: {
                    data: { items: turns, page: 1, size: 25, total: turns.length, totalPages: turns.length ? 1 : 0 },
                },
            });
        }
        return route.abort();
    });
    await page.goto("/tests/interaction-fixture.html?agent-appearance=sheet");
    const drawer = page.getByRole("dialog", { name: "Test Agent" });
    const history = drawer.getByRole("list", { name: "Conversation history" });
    const turns = history.locator(":scope > li");
    const composer = drawer.locator("form.vq-agent-composer");
    const expectComposerInset = async () => {
        const [drawerBox, composerBox] = await Promise.all([drawer.boundingBox(), composer.boundingBox()]);
        if (!drawerBox || !composerBox) throw new Error("The drawer and composer must be visible");
        const helpBox = await composer.locator(".vq-agent-attachment-help").boundingBox();
        if (!helpBox) throw new Error("Attachment guidance must be visible");
        expect(helpBox.width).toBeGreaterThan(composerBox.width - 50);
        const inset = drawerBox.y + drawerBox.height - composerBox.y - composerBox.height;
        expect(inset).toBeGreaterThanOrEqual(12);
        expect(inset).toBeLessThanOrEqual(36);
        return composerBox;
    };
    const picker = page.getByRole("button", { name: "Choose a conversation", exact: true });
    const create = page.getByRole("button", { name: "New conversation", exact: true });
    const expectBlueCreation = async () => {
        for (const theme of ["light", "dark"] as const) {
            await page.evaluate((mode) => (document.documentElement.dataset.theme = mode), theme);
            await expect(create).toHaveCSS("background-color", "rgb(70, 95, 255)");
            await expect(create).toHaveCSS("color", "rgb(255, 255, 255)");
        }
    };
    await expectBlueCreation();
    await expect(picker).toHaveCSS("height", "34px");
    await expect(create).toHaveCSS("height", "34px");
    await picker.press("Enter");
    const option = page.getByRole("menuitemradio", { name: session.title, exact: true });
    await expect(option).toHaveCSS("height", "34px");
    await option.press("Enter");

    await expect(turns).toHaveCount(1);
    for (const name of ["Unordered entry", "Ordered entry"]) {
        const link = history.getByRole("link", { name, exact: true });
        const item = link.locator("..");
        await expect(link).toHaveCSS("text-decoration-line", "none");
        await expect(item).toHaveCSS("border-bottom-width", "0px");
        await expect(item).toHaveCSS("display", "list-item");
    }
    await expect(turns.last()).toHaveCSS("border-bottom-width", "0px");
    await expectComposerInset();

    const bubble = page.locator(".vq-agent-user-text").filter({ hasText: text });
    await expect(bubble).toHaveCSS("background-color", "rgb(70, 95, 255)");
    await expect(bubble.getByText(text, { exact: true })).toHaveCSS("color", "rgb(255, 255, 255)");
    const archive = page.getByRole("button", { name: "Archive conversation", exact: true });
    const send = page.getByRole("button", { name: "Send", exact: true });
    for (const action of [archive, send]) {
        await expect(action).toHaveCSS("width", "34px");
        await expect(action).toHaveCSS("height", "34px");
    }
    const [archiveBox, sendBox] = await Promise.all([archive.boundingBox(), send.boundingBox()]);
    if (!archiveBox || !sendBox) throw new Error("Archive and send actions must be visible");
    expect(archiveBox.y).toBeCloseTo(sendBox.y, 1);
    const message = page.getByRole("textbox", { name: "Message", exact: true });
    await message.fill("Unsaved draft");
    await expect(send).toBeEnabled();
    await archive.press("Tab");
    await expect(send).toBeFocused();
    await drawer.getByRole("button", { name: "Full width", exact: true }).click();
    await expect(message).toBeVisible();
    await expectComposerInset();

    turnCount = 18;
    await page.reload();
    await picker.click();
    await option.click();
    await expect(turns).toHaveCount(turnCount);
    await expect(turns.first()).toHaveCSS("border-bottom-width", "1px");
    await expect(turns.last()).toHaveCSS("border-bottom-width", "0px");
    const latest = turns.last();
    await expect(latest.getByText(`Synthetic message ${turnCount}`, { exact: true })).toBeVisible();
    const latestReply = latest.getByRole("link", { name: "Ordered entry", exact: true });
    await expect(latestReply).toBeInViewport();
    for (const layout of ["narrow", "wide"]) {
        if (layout === "wide") await drawer.getByRole("button", { name: "Full width", exact: true }).click();
        await expect(message).toBeInViewport();
        const reference = await expectComposerInset();
        const scroll = drawer.locator(".vq-agent-message-scroll");
        await expect.poll(() => scroll.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
        await scroll.evaluate((node) => node.scrollTo({ top: node.scrollHeight, behavior: "instant" }));
        await expect(latestReply).toBeInViewport();
        const latestActions = latest.getByRole("button", { name: "Copy message", exact: true }).last();
        await expect(latestActions).toBeInViewport();
        const latestBox = await latestActions.boundingBox();
        if (!latestBox) throw new Error("The last turn's controls must be visible");
        expect(latestBox.y + latestBox.height).toBeLessThan(reference.y);
        await scroll.evaluate((node) => node.scrollTo({ top: 0, behavior: "instant" }));
        await expect(history.getByText(text, { exact: true })).toBeInViewport();
        expect((await expectComposerInset()).y).toBeCloseTo(reference.y, 1);
    }
    await expect(page.getByRole("complementary", { name: "Conversations", exact: true })).toBeVisible();
    await expectBlueCreation();
    expect(unexpectedMethods).toEqual([]);
}

for (const viewport of [
    { width: 1280, height: 800 },
    { width: 1000, height: 650 },
]) {
    const suffix = viewport.width === 1280 ? "" : " at the minimum desktop window size";
    test(`Agent drawer keeps its composer at the bottom and only separates conversation turns${suffix}`, async ({
        page,
    }) => {
        await page.setViewportSize(viewport);
        await expectAgentDrawerComposer(page);
    });
}

/**
 * 在测试抽屉内通过真实模型弹窗检查必选规则、鼠标与键盘交互，并捕获适配器实际发出的两个可空字段。
 */
test("Model settings dropdowns preserve missing selections and submit empty provider choices as null", async ({
    page,
}) => {
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const workspacePath = `/api/v1/workspaces/${workspaceId}`;
    const settingsPath = `${workspacePath}/agent/settings`;
    const defaultProvider = "00000000-0000-4000-8000-000000000002";
    const disabledProvider = "00000000-0000-4000-8000-000000000003";
    const createdAt = "2026-01-01T00:00:00Z";
    const user = {
        id: "00000000-0000-4000-8000-000000000004",
        displayName: "Synthetic owner",
        email: "owner@example.test",
        createdAt,
    };
    const workspaceEntry = { id: workspaceId, key: "model-settings", name: "Model settings workspace", role: "OWNER" };
    const responses: Record<string, unknown> = {
        "/api/v1/setup": { initialized: true },
        "/api/v1/auth/session": { user, csrfToken: "fixture-only" },
        "/api/v1/account": user,
        "/api/v1/workspaces": {
            items: [{ ...workspaceEntry, archived: false, createdAt }],
            page: 1,
            size: 25,
            total: 1,
            totalPages: 1,
        },
        "/api/v1/notifications": { items: [], unreadCount: 0, readThrough: "fixture" },
        [`${workspacePath}/agent/sessions`]: { items: [], page: 1, size: 25, total: 0, totalPages: 0 },
    };
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname === "/api/v1/notifications/stream") {
            return route.fulfill({
                contentType: "text/event-stream",
                body: 'event: inbox\ndata: {"revision":"1"}\n\n',
            });
        }
        if (url.pathname === settingsPath && request.method() === "GET") {
            return route.fulfill({
                json: {
                    data: {
                        defaultProviderId: defaultProvider,
                        agentProviderId: disabledProvider,
                        resolvedProviderId: null,
                        providerStatus: "UNAVAILABLE",
                    },
                },
            });
        }
        if (url.pathname === settingsPath && request.method() === "PUT") {
            return route.fulfill({
                json: {
                    data: { ...request.postDataJSON(), resolvedProviderId: null, providerStatus: "UNCONFIGURED" },
                },
            });
        }
        if (url.pathname === `${workspacePath}/ai/providers` && request.method() === "GET") {
            const next = url.searchParams.get("page") === "2";
            const item = next
                ? { id: defaultProvider, name: "Paged provider", model: "synthetic-model", enabled: true }
                : { id: disabledProvider, name: "Disabled provider", model: "synthetic-model", enabled: false };
            return route.fulfill({
                json: { data: { items: [item], page: next ? 2 : 1, size: 25, total: 26, totalPages: 2 } },
            });
        }
        if (url.pathname === workspacePath + "/ai/providers/" + defaultProvider)
            return route.fulfill({
                json: {
                    data: { id: defaultProvider, name: "Paged provider", model: "synthetic-model", enabled: true },
                },
            });
        const data = responses[url.pathname];
        return data ? route.fulfill({ json: { data } }) : route.abort();
    });
    await page.goto("/notifications");
    await page.getByRole("banner").getByRole("button", { name: "Test Agent", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Test Agent", exact: true });
    const opener = sheet.getByRole("button", { name: "Model settings", exact: true });
    await opener.click();
    const dialog = page.getByRole("dialog", { name: "Model settings", exact: true });
    const workspace = dialog.getByRole("combobox", { name: "Workspace default provider", exact: true });
    const conversation = dialog.getByRole("combobox", { name: "Conversation provider", exact: true });
    const descriptions = [
        [
            workspace,
            "Workspace default provider",
            "Choose the workspace default or select No default provider to clear it.",
        ],
        [
            conversation,
            "Conversation provider",
            "Choose a provider for conversations or inherit the workspace default.",
        ],
    ] as const;
    for (const [field, name, description] of descriptions) {
        const label = dialog.locator("label").filter({ has: page.getByText(name, { exact: true }) });
        const marker = label.getByText("*", { exact: true });
        const hint = dialog.getByText(description, { exact: true });
        await expect(field).toHaveAccessibleDescription(description);
        await expect.soft(field).toHaveAttribute("aria-required", "true", { timeout: 500 });
        await expect.soft(marker).toHaveCSS("color", "rgb(166, 45, 45)", { timeout: 500 });
        await expect(hint).toHaveCSS("font-size", "10px");
        const [fieldBox, hintBox] = await Promise.all([field.boundingBox(), hint.boundingBox()]);
        if (!fieldBox || !hintBox) throw new Error("The provider field and its hint must be visible");
        expect(hintBox.y).toBeGreaterThanOrEqual(fieldBox.y + fieldBox.height);
    }
    await expect(workspace).toContainText("Paged provider · synthetic-model");
    await expect(conversation).toContainText("Disabled provider · synthetic-model");
    await workspace.press("Enter");
    const options = page.getByRole("listbox");
    await expect(options.getByRole("option", { name: "Disabled provider · synthetic-model" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(options).toBeHidden();
    await expect(dialog).toBeVisible();
    await expect(workspace).toBeFocused();

    await dialog
        .getByRole("navigation", { name: "More providers" })
        .getByRole("button", { name: "Next", exact: true })
        .click();
    await expect(workspace).toContainText("Paged provider · synthetic-model");
    const dialogLayer = await dialog.evaluate((node) => Number(getComputedStyle(node).zIndex));
    await workspace.click();
    // 弹窗被菜单暂时禁用指针事件时，测试仍须确认菜单实际绘制于弹窗之上，用户能够看见可点击的选项。
    const menuLayer = await options.evaluate((node) => Number(getComputedStyle(node.parentElement ?? node).zIndex));
    expect.soft(menuLayer).toBeGreaterThan(dialogLayer);
    await options.getByRole("option", { name: "No default provider", exact: true }).click();
    await conversation.click();
    await options.getByRole("option", { name: "Inherit workspace default", exact: true }).press("Enter");

    const saveRequest = page.waitForRequest(
        (request) => new URL(request.url()).pathname === settingsPath && request.method() === "PUT",
    );
    await dialog.getByRole("button", { name: "Save model settings", exact: true }).click();
    expect((await saveRequest).postDataJSON()).toEqual({ defaultProviderId: null, agentProviderId: null });
    const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    await expect(result.getByText("Model settings saved", { exact: true })).toBeVisible();
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await opener.click();
    await expect(workspace).toContainText("No default provider");
    await expect(conversation).toContainText("Inherit workspace default");
});

/**
 * 用浏览器绘制的系统颜色作为预期值，使操作系统采用不同高对比度方案时仍能验证同一个可见焦点契约。
 */
async function systemFocusColors(page: Page) {
    return page.evaluate(() => {
        const sample = document.createElement("span");
        sample.style.cssText = "background: Highlight; color: HighlightText; forced-color-adjust: none";
        document.body.append(sample);
        const style = getComputedStyle(sample);
        const colors = { background: style.backgroundColor, foreground: style.color };
        sample.style.backgroundColor = "Canvas";
        const inputBackground = style.backgroundColor;
        sample.remove();
        return { ...colors, inputBackground };
    });
}

/**
 * 使用方向键和鼠标测量实际焦点样式；标签延续填色反馈，输入和选择触发器以边框强调焦点，弹层保持主题底色。
 */
for (const mode of ["light", "dark", "forced"] as const) {
    test(`tabs, text fields and Select distinguish focus without a ring in ${mode} mode`, async ({ page }) => {
        if (mode === "forced") await page.emulateMedia({ forcedColors: "active" });
        await page.goto("/tests/interaction-fixture.html?focus");
        if (mode === "dark") await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
        const colors =
            mode === "forced"
                ? await systemFocusColors(page)
                : {
                      background: mode === "dark" ? "rgb(154, 181, 240)" : "rgb(110, 143, 210)",
                      foreground: "rgb(16, 31, 59)",
                      inputBackground: mode === "dark" ? "rgb(16, 24, 40)" : "rgb(255, 255, 255)",
                  };
        const fieldBorder = mode === "forced" ? colors.background : "rgb(156, 185, 255)";
        const selected = page.getByRole("tab", { name: "Basic information" });
        const members = page.getByRole("tab", { name: "Members" });
        const line = await selected.evaluate((element) => getComputedStyle(element).borderBottomColor);
        await selected.press("ArrowRight");
        await expect(members).toBeFocused();
        await expect(members).toHaveCSS("outline-style", "none");
        await expect(members).toHaveCSS("background-color", colors.background);
        await expect(members).toHaveCSS("color", colors.foreground);
        await expect(selected).toHaveAttribute("aria-selected", "true");
        await expect(selected).toHaveCSS("border-bottom-color", line);
        await members.press("ArrowLeft");
        await expect(selected).toBeFocused();
        await expect(selected).toHaveCSS("background-color", colors.background);
        await expect(selected).toHaveCSS("border-bottom-color", mode === "forced" ? colors.foreground : line);

        const search = page.getByRole("searchbox", { name: "Search synthetic items" });
        const searchFrame = page.locator(".vq-user-search");
        await expect(searchFrame).toHaveCSS("background-color", colors.inputBackground);
        await search.click();
        await expect(search).toBeFocused();
        await expect(searchFrame).toHaveCSS("background-color", colors.inputBackground);
        await expect(searchFrame).toHaveCSS("border-color", fieldBorder);
        await expect(search).toHaveCSS("outline-style", "none");
        await search.press("Tab");
        const firstField = page.getByRole("textbox", { name: "Synthetic name" });
        await expect(firstField).toBeFocused();
        await expect(firstField).toHaveCSS("border-color", fieldBorder);
        for (const label of ["Synthetic name", "Synthetic email", "Synthetic description"]) {
            const field = page.getByRole("textbox", { name: label });
            await expect(field).toHaveCSS("background-color", colors.inputBackground);
            const border = await field.evaluate((element) => getComputedStyle(element).borderWidth);
            await field.click();
            await expect(field).toBeFocused();
            await expect(field).toHaveCSS("background-color", colors.inputBackground);
            await expect(field).toHaveCSS("border-color", fieldBorder);
            await expect(field).toHaveCSS("outline-style", "none");
            await expect(field).toHaveCSS("box-shadow", "none");
            await expect(field).toHaveCSS("border-width", border);
        }

        const selector = page.getByRole("combobox", { name: "Synthetic select" });
        await expect(selector).toHaveCSS("background-color", colors.inputBackground);
        await page.getByRole("button", { name: "Synthetic dropdown" }).press("Tab");
        await expect(selector).toBeFocused();
        await expect(selector).toHaveCSS("background-color", colors.inputBackground);
        await expect(selector).toHaveCSS("border-color", fieldBorder);
        await expect(selector).toHaveCSS("outline-style", "none");
        await selector.press("Enter");
        const popup = page.getByRole("listbox");
        const expandedTrigger = page.locator(".vq-select-trigger[data-state='open']");
        const popupBackground = mode === "dark" ? "rgb(30, 38, 53)" : colors.inputBackground;
        await expect(expandedTrigger).toHaveCSS("background-color", colors.inputBackground);
        await expect(expandedTrigger).toHaveCSS("border-color", fieldBorder);
        await expect(popup).toHaveCSS("background-color", popupBackground);
        const beta = popup.getByRole("option", { name: "Beta" });
        await beta.hover();
        if (mode !== "forced") {
            const hoverFill = mode === "dark" ? "rgba(255, 255, 255, 0.05)" : "rgb(243, 244, 246)";
            await expect(beta).toHaveCSS("background-color", hoverFill);
        }
        await page.keyboard.press("ArrowUp");
        await expect(popup.getByRole("option", { name: "Alpha", exact: true })).toBeFocused();
        await page.keyboard.press("ArrowDown");
        await expect(beta).toBeFocused();
        await expect(beta).toHaveCSS("background-color", colors.background);
        await page.keyboard.press("Enter");
        await expect(selector).toBeFocused();
        await expect(selector).toContainText("Beta");
        await expect(selector.locator(".vq-dropdown-check")).toHaveCount(0);
        await expect(selector).toHaveCSS("background-color", colors.inputBackground);
        await selector.click();
        await expect(beta.locator(".vq-dropdown-check")).toBeVisible();
        await expect(beta).toHaveCSS("background-color", /^rgba\(\d+, \d+, \d+, 0\)$/);
    });
}

/**
 * 轻度鼠标悬停与键盘焦点使用不同背景，方向键在指针停留于同一选项时仍能恢复清晰的键盘反馈。
 * 测量真实弹层留白、选项间距和触发器高度，保证单行选项与不同尺寸的触发器同高。
 */
for (const type of ["dropdown", "select"] as const) {
    test(`menu focus fill follows keyboard and pointer changes in ${type}`, async ({ page }) => {
        await page.goto("/tests/interaction-fixture.html?focus");
        const trigger = page.getByRole(type === "select" ? "combobox" : "button", { name: `Synthetic ${type}` });
        const role = type === "select" ? "option" : "menuitemcheckbox";
        const alpha = page.getByRole(role, { name: "Alpha" });
        const beta = page.getByRole(role, { name: "Beta" });
        const disabled = page.getByRole(role, { name: "Disabled option" });
        const focus = "rgb(110, 143, 210)";
        const triggerBox = await trigger.boundingBox();
        if (!triggerBox) throw new Error("The closed menu trigger must be visible");
        await trigger.click();
        const popup = page.getByRole(type === "select" ? "listbox" : "menu");
        await expect(popup).toHaveCSS("padding-block-start", "8px");
        await expect(popup).toHaveCSS("padding-block-end", "8px");
        const [menuBox, first, second] = await Promise.all([
            popup.boundingBox(),
            alpha.boundingBox(),
            beta.boundingBox(),
        ]);
        if (!menuBox || !first || !second) throw new Error("The open menu and its options must be visible");
        expect(menuBox.width).toBeGreaterThanOrEqual(triggerBox.width);
        expect(menuBox.width).toBeLessThan(260);
        expect(first.height).toBeCloseTo(triggerBox.height, 1);
        expect(second.height).toBeCloseTo(triggerBox.height, 1);
        expect(second.y - (first.y + first.height)).toBeCloseTo(2, 1);
        await expect(alpha).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        if (type === "select") await expect(alpha.locator(".vq-dropdown-check")).toBeVisible();
        else await expect(alpha).toBeChecked();
        await page.keyboard.press("Escape");
        await trigger.press("Enter");
        await expect(alpha).toBeFocused();
        await expect(alpha).toHaveCSS("background-color", focus);
        await disabled.hover();
        await expect(disabled).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await alpha.hover();
        await expect(alpha).toHaveCSS("background-color", "rgb(243, 244, 246)");
        await beta.hover();
        await expect(beta).toBeFocused();
        await expect(beta).toHaveCSS("background-color", "rgb(243, 244, 246)");
        await expect(beta).toHaveCSS("outline-style", "none");
        await expect(alpha).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await page.keyboard.press("ArrowUp");
        await expect(alpha).toBeFocused();
        await page.keyboard.press("ArrowDown");
        await expect(beta).toBeFocused();
        await expect(beta).toHaveCSS("background-color", focus);
        await page.keyboard.press("Escape");
        await expect(trigger).toBeFocused();
    });
}

/**
 * 在独立视图验证工作区单选筛选仍保持成员页尺寸，并用键盘更新可见选值、选中项和稳定的辅助技术名称。
 */
test("workspace list choice filters keep their inline layout and accessible summary in an independent view", async ({
    page,
}) => {
    await page.goto("/tests/interaction-fixture.html?focus");
    const label = page.getByText("Status", { exact: true });
    const trigger = page.getByRole("button", { name: "Status", exact: true });
    await expect(trigger).toHaveText("All");
    await expect(trigger).toHaveAccessibleDescription("All");
    await expect(trigger).toHaveCSS("height", "28px");
    const fontSize = await trigger.evaluate((element) => getComputedStyle(element).fontSize);
    await expect(label).toHaveCSS("font-size", fontSize);
    const [labelBox, triggerBox] = await Promise.all([label.boundingBox(), trigger.boundingBox()]);
    if (!labelBox || !triggerBox) throw new Error("The list filter label and trigger must be visible");
    expect(triggerBox.x - (labelBox.x + labelBox.width)).toBeCloseTo(8, 1);
    expect(triggerBox.y + triggerBox.height / 2).toBeCloseTo(labelBox.y + labelBox.height / 2, 1);

    await trigger.press("Enter");
    const menu = page.getByRole("menu");
    const all = menu.getByRole("menuitemradio", { name: "All", exact: true });
    await expect(all).toBeChecked();
    await expect(all).toHaveCSS("font-size", fontSize);
    const disabled = menu.getByRole("menuitemradio", { name: "Disabled", exact: true });
    await page.keyboard.press("End");
    await expect(disabled).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveText("Disabled");
    await expect(trigger).toHaveAccessibleDescription("Disabled");
    await trigger.click();
    await expect(disabled).toBeChecked();
});

/**
 * 长选项可以把窄触发器展开到更宽的内容区；碰到视口限制后仍可断行，展开菜单和文案均不应横向溢出。
 */
for (const type of ["dropdown", "select"] as const) {
    test(`menu width adapts to long options in ${type}`, async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 800 });
        await page.goto("/tests/interaction-fixture.html?focus=long-menu");
        const trigger = page.getByRole(type === "select" ? "combobox" : "button", { name: `Synthetic ${type}` });
        const popup = page.getByRole(type === "select" ? "listbox" : "menu");
        const item = popup.getByRole(type === "select" ? "option" : "menuitem", { name: /^Long synthetic option / });
        const triggerBox = await trigger.boundingBox();
        await trigger.press("Enter");
        await expect(item).toBeVisible();
        const [menuBox, itemBox] = await Promise.all([popup.boundingBox(), item.boundingBox()]);
        if (!triggerBox || !menuBox || !itemBox) throw new Error("The expanded long option must be measurable");
        expect(menuBox.width).toBeGreaterThan(triggerBox.width);
        expect(menuBox.x).toBeGreaterThanOrEqual(-0.5);
        expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(360.5);
        expect(itemBox.height).toBeGreaterThan(triggerBox.height);
        expect(await popup.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    });
}

/**
 * 使用实际 Monaco 查找与快捷命令控件验证独立输入外壳和活动列表行都能绘制背景，并保持焦点导航。
 */
test("Monaco uses a focus border on Find and background on the active command", async ({ page }) => {
    await page.goto("/tests/interaction-fixture.html?focus=editor");
    const editor = page.locator(".vq-monaco");
    await editor.locator(".view-lines").click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+f" : "Control+f");
    await editor.getByRole("textbox", { name: "Find", exact: true }).click();
    const find = editor.locator(".find-widget .synthetic-focus");
    await expect(find).toHaveCSS("outline-style", "none");
    await expect(find).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(find).toHaveCSS("border-color", "rgb(156, 185, 255)");
    await editor.locator(".view-lines").click();
    await page.keyboard.press("F1");
    const commands = editor.locator(".quick-input-list > .monaco-list");
    await expect(commands).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(commands).toBeFocused();
    const command = commands.locator(".monaco-list-row.focused");
    await expect(command).toHaveCSS("outline-style", "none");
    await expect(command).toHaveCSS("background-color", "rgb(110, 143, 210)");
});

/**
 * 从真实建议文本逐字取得浏览器排版坐标，并拒绝落在父框之外的文字，避免将裁剪的读屏描述误认为可见建议正文。
 * 这里只测量合成建议的非空白字符，不移动鼠标、不触发点击，也不修改组件样式或增加页面定位标记。
 */
function adviceCharacterCenters(this: Text) {
    const bounds = this.parentElement?.getBoundingClientRect();
    if (!bounds) return [];
    const points: { x: number; y: number }[] = [];
    const range = document.createRange();
    for (let offset = 0; offset < this.length; offset += 1) {
        if (/\s/.test(this.data[offset])) continue;
        range.setStart(this, offset);
        range.setEnd(this, offset + 1);
        const rect = range.getBoundingClientRect();
        const x = Math.floor(rect.left + rect.width / 2);
        const y = Math.floor(rect.top + rect.height / 2);
        if (rect.width <= 0 || rect.height <= 0) return [];
        if (x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom) return [];
        if (x < 0 || x >= window.innerWidth || y < 0 || y >= window.innerHeight) return [];
        points.push({ x, y });
    }
    return points;
}

/**
 * 使用当前 Chromium 的实际前景命中结果检查建议全文，忽略指针禁用属性，使不可点击的提示气泡也必须位于抽屉前面。
 * 候选来自完整建议的真实文本节点，不依赖提示角色恰好位于可见容器，也不依赖任何层级数值或隐藏测试标记。
 * 每个非空白字符的中心都须命中该文本父框或其后代；独立读屏副本即使有文本也不能替代被遮挡的可见正文。
 */
async function adviceIsUnobscured(page: Page, advice: string): Promise<boolean> {
    const session = await page.context().newCDPSession(page);
    try {
        const { root } = await session.send("DOM.getDocument", { depth: -1 });
        const candidates: number[] = [];
        function collect(node: typeof root) {
            if (node.nodeType === 3 && node.nodeValue === advice) candidates.push(node.nodeId);
            for (const child of node.children ?? []) collect(child);
        }
        collect(root);
        for (const nodeId of candidates) {
            const { object } = await session.send("DOM.resolveNode", { nodeId });
            if (!object.objectId) throw new Error("ADVICE_TEXT_NODE_NOT_RESOLVED");
            const measurement = await session.send("Runtime.callFunctionOn", {
                objectId: object.objectId,
                functionDeclaration: adviceCharacterCenters.toString(),
                returnByValue: true,
            });
            expect(measurement.exceptionDetails).toBeUndefined();
            const points = measurement.result.value as { x: number; y: number }[];
            if (points.length === 0) continue;
            let unobscured = true;
            for (const point of points) {
                const front = await session.send("DOM.getNodeForLocation", {
                    ...point,
                    ignorePointerEventsNone: true,
                });
                const resolved = await session.send("DOM.resolveNode", { backendNodeId: front.backendNodeId });
                if (!resolved.object.objectId) throw new Error("ADVICE_FRONT_NODE_NOT_RESOLVED");
                const hit = await session.send("Runtime.callFunctionOn", {
                    objectId: object.objectId,
                    functionDeclaration: "function(front) { return this.parentElement.contains(front); }",
                    arguments: [{ objectId: resolved.object.objectId }],
                    returnByValue: true,
                });
                expect(hit.exceptionDetails).toBeUndefined();
                if (hit.result.value !== true) {
                    unobscured = false;
                    break;
                }
            }
            if (unobscured) return true;
        }
        return false;
    } finally {
        await session.detach();
    }
}

test.beforeEach(async ({ page }) => {
    // 独立组件测试只接收本例注册的合成响应，未匹配的请求不能经 Vite 代理进入其它测试服务。
    await page.context().route("**/{api,internal}/**", (route) => route.abort());

    const queries = "**/workspaces/synthetic-dataset/table-queries";
    await serveFormPages(page, queries + "**");
    await page.route(queries + "/import-preview", (route) => {
        const request = route.request();
        expect(request.method()).toBe("POST");
        expect(request.postDataJSON()).toMatchObject({
            dataset: { schemaVersion: "2.0", source: { kind: "STATIC", rows: expect.any(Array) } },
            columns: expect.any(Array),
        });
        return route.fulfill({ json: { data: { issues: [] } } });
    });
    await page.route("**/api/v1/workspaces/*/resource-version-options?*", (route) =>
        route.fulfill({ json: { data: { items: [], page: 1, size: 25, total: 0, totalPages: 0 } } }),
    );
    await page.route("**/api/v1/workspaces/bindings/resource-version-options/original", (route) =>
        route.fulfill({
            json: {
                data: {
                    id: "original",
                    kind: "DATASET",
                    resourceId: "original",
                    resourceName: "Original dataset",
                    resourceKey: "original",
                    versionNo: 1,
                    content: { kind: "DATASET", document: { schemaVersion: "1.0", columns: {}, rows: [] } },
                },
            },
        }),
    );
    await page.goto("/tests/interaction-fixture.html");
    await expect(page.getByRole("heading", { name: "Synthetic resource interactions" })).toBeVisible();
});

/**
 * 顶层值控件跟随字段声明，改变声明只会标记草稿中的不兼容值，切回原声明仍可读到完整的已有内容。
 * 需要改成整数时，用户必须明确替换旧值，并直接在数字控件中输入，不另选类型。
 */
test("dataset row editors follow declared field types and preserve mismatches", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const rows = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    const type = drawer.getByRole("combobox", { name: "Field type", exact: true });
    const original = rows.getByRole("textbox", { name: "name", exact: true });
    await original.fill("Preserve the original");
    await expect(rows.getByRole("combobox", { name: "name Type", exact: true })).toHaveCount(0);

    await type.click();
    await page.getByRole("option", { name: "integer", exact: true }).click();
    await expect(rows.getByText("Expected integer. Current type is string.", { exact: true })).toBeVisible();
    await type.click();
    await page.getByRole("option", { name: "string", exact: true }).click();
    await expect(original).toHaveValue("Preserve the original");

    await type.click();
    await page.getByRole("option", { name: "integer", exact: true }).click();
    await rows.getByRole("button", { name: "Reset value", exact: true }).click();
    const count = rows.getByRole("spinbutton", { name: "name", exact: true });
    await expect(count).toHaveValue("0");
    await expect(count).toHaveAttribute("step", "1");
    await count.press("ControlOrMeta+a");
    await count.pressSequentially("-12");
    await count.press("Tab");
    await expect(count).toHaveValue("-12");
    await count.fill("1.5");
    await count.press("Tab");
    await expect(count).toHaveValue("-12");
    await count.clear();
    await count.press("Tab");
    await expect(count).toHaveValue("-12");

    await type.click();
    await page.getByRole("option", { name: "number", exact: true }).click();
    await expect(type).toBeFocused();
    await expect(count).toHaveValue("-12");
    await expect(count).toHaveAttribute("step", "any");
    await count.press("ControlOrMeta+a");
    await count.pressSequentially("2e-1");
    await count.press("Tab");
    await expect(count).toHaveJSProperty("valueAsNumber", 0.2);

    await type.click();
    await page.getByRole("option", { name: "string", exact: true }).click();
    await type.click();
    await page.getByRole("option", { name: "number", exact: true }).click();
    await expect(count).toHaveJSProperty("valueAsNumber", 0.2);
});

/**
 * 允许空值的字段显式编辑空值与缺失，布尔控件直接使用复选框；对象内未声明类型的属性仍可选择类型。
 */
test("dataset rows distinguish null, missing and nested JSON types", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const rows = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    const type = drawer.getByRole("combobox", { name: "Field type", exact: true });
    const setNull = rows.getByRole("button", { name: "Set to null", exact: true });
    await type.click();
    await page.getByRole("option", { name: "boolean", exact: true }).click();
    await rows.getByRole("button", { name: "Reset value", exact: true }).click();
    await rows.getByRole("checkbox", { name: "name", exact: true }).check();
    await expect(setNull).toHaveCount(0);
    const nullable = drawer.getByRole("checkbox", { name: "Nullable", exact: true });
    await nullable.check();
    await setNull.click();
    await expect(rows.getByText("null", { exact: true })).toBeVisible();
    await expect(rows.getByRole("checkbox", { name: "name", exact: true })).toHaveCount(0);
    await nullable.uncheck();
    await expect(rows.getByText("Expected boolean. Current type is null.", { exact: true })).toBeVisible();
    await nullable.check();
    await expect(rows.getByText("null", { exact: true })).toBeVisible();
    await rows.getByRole("button", { name: "Edit value", exact: true }).click();
    await expect(rows.getByRole("checkbox", { name: "name", exact: true })).not.toBeChecked();
    await rows.getByRole("button", { name: "Mark missing", exact: true }).click();
    await expect(rows.getByRole("button", { name: "Set name", exact: true })).toBeVisible();

    await type.click();
    await page.getByRole("option", { name: "object", exact: true }).click();
    await rows.getByRole("button", { name: "Set name", exact: true }).click();
    await rows.getByText("JSON value", { exact: true }).click();
    await expect(rows.getByRole("combobox", { name: "name Type", exact: true })).toHaveCount(0);
    await rows.getByRole("textbox", { name: "name Field name", exact: true }).fill("nested");
    await rows.getByRole("button", { name: "Add field", exact: true }).click();
    const nestedType = rows.getByRole("combobox", { name: "name.nested Type", exact: true });
    await nestedType.click();
    await page.getByRole("listbox").getByRole("option", { name: "number", exact: true }).click();
    await expect(rows.getByRole("spinbutton", { name: "name.nested", exact: true })).toHaveValue("0");

    await type.click();
    await page.getByRole("option", { name: "array", exact: true }).click();
    await rows.getByRole("button", { name: "Reset value", exact: true }).click();
    await rows.getByText("JSON value", { exact: true }).click();
    await rows.getByRole("button", { name: "Add value", exact: true }).click();
    await expect(rows.getByRole("combobox", { name: "name Type", exact: true })).toHaveCount(0);
    const elementType = rows.getByRole("combobox", { name: "name[0] Type", exact: true });
    await expect(elementType.getByText("string", { exact: true })).toBeVisible();
});

/**
 * 数据集字段下拉应在可滚动抽屉中响应普通点击，并允许键盘取消后回到触发控件，下一次选择仍可提交到草稿。
 * 用例同时检查按下退出后抽屉仍开启，防止选项浮层抢占抽屉外的焦点或提前关闭编辑会话。
 */
test("dataset field type opens above the drawer and can be changed or dismissed", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const type = drawer.getByRole("combobox", { name: "Field type", exact: true });
    await type.click();
    const list = page.getByRole("listbox");
    await expect(list).toBeVisible();
    await expect(list.getByRole("option")).toHaveText(["string", "number", "integer", "boolean", "object", "array"]);
    await expect(list.getByRole("option", { name: "string", exact: true })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Escape");
    await expect(list).toBeHidden();
    await expect(drawer).toBeVisible();
    await expect(type).toBeFocused();
    await type.click();
    await list.getByRole("option", { name: "number", exact: true }).click();
    await expect(type.getByText("number", { exact: true })).toBeVisible();
    await expect(type).toBeFocused();

    await page.keyboard.press("ArrowDown");
    await expect(list.getByRole("option", { name: "number", exact: true })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(list.getByRole("option", { name: "integer", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(list).toBeHidden();
    await expect(drawer).toBeVisible();
    await expect(type).toBeFocused();
    await expect(type.getByText("number", { exact: true })).toBeVisible();

    await page.keyboard.press("Enter");
    await expect(list.getByRole("option", { name: "number", exact: true })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(list.getByRole("option", { name: "integer", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(list).toBeHidden();
    await expect(type.getByText("integer", { exact: true })).toBeVisible();
});

/**
 * 窄抽屉仍把格式与文件控件排在同一行，文本占据下面整行，导入按钮与上一项保留足够的可见间距。
 * 字段表通过实际列宽验证空间倾向名称列，并核对字段区上方不会绘制分隔线。
 */
test("dataset drawer lays out fields and import controls in a narrow sheet", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const columns = drawer.getByRole("table", { name: "Dataset fields" }).getByRole("columnheader");
    const [name, type, required, nullable] = await columns.evaluateAll((headers) =>
        headers.map((header) => header.getBoundingClientRect().width),
    );
    expect(name).toBeGreaterThan(type * 1.5);
    expect(required).toBeLessThan(type);
    expect(nullable).toBeLessThan(type);
    const heading = drawer.getByRole("heading", { name: "Dataset fields", exact: true });
    await expect(heading.locator("..")).toHaveCSS("border-top-width", "0px");
    const tabs = await drawer.getByRole("tablist", { name: "Dataset editor" }).boundingBox();
    const title = await heading.boundingBox();
    if (!tabs || !title) throw new Error("Dataset fields or editor tabs are not rendered");
    expect(title.y).toBeGreaterThanOrEqual(tabs.y + tabs.height);
    expect(Math.abs(tabs.x - title.x)).toBeLessThan(2);

    const addField = drawer.getByRole("button", { name: "Add field", exact: true });
    const addRow = drawer.getByRole("button", { name: "Add row", exact: true });
    await expect(addField).toHaveText("+Add field");
    await expect(addRow).toHaveText("+Add row");
    const fill = await addField.evaluate((button) => getComputedStyle(button).backgroundColor);
    expect(fill).toBe("rgb(70, 95, 255)");
    await expect(addRow).toHaveCSS("background-color", fill);

    const [format, file, input, preview, apply] = await Promise.all([
        drawer.getByRole("combobox", { name: "Import format" }).boundingBox(),
        drawer.getByRole("button", { name: "Choose import file", exact: true }).boundingBox(),
        drawer.getByRole("textbox", { name: "Import text" }).boundingBox(),
        drawer.getByRole("button", { name: "Preview import" }).boundingBox(),
        drawer.getByRole("button", { name: "Apply import" }).boundingBox(),
    ]);
    if (!format || !file || !input || !preview || !apply) throw new Error("Import controls are not rendered");
    expect(Math.abs(format.y - file.y)).toBeLessThan(2);
    expect(format.x + format.width).toBeLessThan(file.x);
    expect(input.width).toBeGreaterThan(file.width);
    expect(input.y).toBeGreaterThan(file.y + file.height);
    expect(preview.y - (input.y + input.height)).toBeGreaterThanOrEqual(8);
    expect(apply.y - (input.y + input.height)).toBeGreaterThanOrEqual(8);
});

/**
 * 用户在同一个抽屉使用菜单成为 JSON 格式导入，修改文本后旧预检会失效，只有最新预检可写入数据行。
 * 鼠标打开的菜单按退出只关闭自身，文件控件与菜单取值联动，通过公开标签观察变化及最终导入结果。
 */
test("dataset import menu selects a format and applies the current preview", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const format = drawer.getByRole("combobox", { name: "Import format" });
    await format.click();
    const menu = page.getByRole("listbox");
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(drawer).toBeVisible();
    await expect(format).toBeFocused();
    await format.click();
    await expect(menu.getByRole("option")).toHaveText(["CSV", "JSON", "Excel (.xlsx)"]);
    const excelLineCount = await menu.getByRole("option", { name: "Excel (.xlsx)" }).evaluate((option) => {
        const text = document.createTreeWalker(option, NodeFilter.SHOW_TEXT).nextNode();
        if (!text) return 0;
        const range = document.createRange();
        range.selectNodeContents(text);
        return range.getClientRects().length;
    });
    expect(excelLineCount).toBe(1);
    await menu.getByRole("option", { name: "JSON", exact: true }).click();
    await expect(format).toBeFocused();
    await expect(drawer.getByLabel("Import file", { exact: true })).toHaveAttribute("accept", ".json");
    const input = drawer.getByRole("textbox", { name: "Import text" });
    const preview = drawer.getByRole("button", { name: "Preview import" });
    const apply = drawer.getByRole("button", { name: "Apply import" });
    await input.fill(JSON.stringify([{ key: "imported", values: { name: "First value" } }]));
    await preview.click();
    await expect(apply).toBeEnabled();
    await input.fill(JSON.stringify([{ key: "imported", values: { name: "Updated value" } }]));
    await expect(apply).toBeDisabled();
    await preview.click();
    await apply.click();
    await expect(drawer.getByRole("textbox", { name: "Row key", exact: true })).toHaveValue("imported");
    await expect(drawer.getByRole("textbox", { name: "name", exact: true })).toHaveValue("Updated value");
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
});

/**
 * 首行界定新字段并选用可识别的编号列，预览期间草稿保持原样，应用时字段与带类型的数据行才一起替换。
 * 编号还保留为文本业务字段，行键使用合法前缀，混合类型字段中的数值文本保持原始字符串。
 */
test("dataset CSV import applies inferred fields and identifier-derived row keys together", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const fields = drawer.getByRole("table", { name: "Dataset fields", exact: true });
    const records = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    const fieldNames = fields.getByRole("textbox", { name: "Field name", exact: true });
    const rowKeys = records.getByRole("textbox", { name: "Row key", exact: true });
    await drawer.getByLabel("Import file", { exact: true }).setInputFiles({
        name: "synthetic-employees.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(
            "employee_code,employee_name,enabled,score,department\n001,Ada,true,2,operations\n010,Bo,false,3.5,42",
        ),
    });
    await drawer.getByRole("button", { name: "Preview import" }).click();
    const mapping = drawer.getByRole("table", { name: "Imported column mapping", exact: true });
    await expect(drawer.getByText("Row key uses column employee_code.", { exact: true })).toBeVisible();
    await expect(mapping.getByRole("row", { name: "employee_code employee_code string" })).toBeVisible();
    await expect(mapping.getByRole("row", { name: "enabled enabled boolean" })).toBeVisible();
    await expect(mapping.getByRole("row", { name: "score score number" })).toBeVisible();
    await expect(mapping.getByRole("row", { name: "department department string" })).toBeVisible();
    await expect(drawer.getByText("The blank starter field name will be removed.", { exact: true })).toBeVisible();
    await expect(fieldNames).toHaveCount(1);
    await expect(fieldNames).toHaveValue("name");
    await expect(rowKeys).toHaveValue("row_1");

    await drawer.getByRole("button", { name: "Apply import" }).click();
    expect(await fieldNames.evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value))).toEqual([
        "employee_code",
        "employee_name",
        "enabled",
        "score",
        "department",
    ]);
    await expect(rowKeys.nth(0)).toHaveValue("id_001");
    await expect(rowKeys.nth(1)).toHaveValue("id_010");
    await expect(records.getByRole("textbox", { name: "employee_code", exact: true }).first()).toHaveValue("001");
    await expect(records.getByRole("checkbox", { name: "enabled", exact: true }).first()).toBeChecked();
    await expect(records.getByRole("spinbutton", { name: "score", exact: true }).last()).toHaveValue("3.5");
    await expect(records.getByRole("textbox", { name: "department", exact: true }).last()).toHaveValue("42");
});

/**
 * 用树形草稿验证导入预览公开父键列和自动排序，应用后读取实际输入框，确保父引用和同级顺序写入正确的行。
 */
test("dataset tree import previews parent aliases and applies generated sibling orders", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic tree dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic tree dataset", exact: true });
    const input = drawer.getByRole("textbox", { name: "Import text" });
    await input.fill("parent,id,dept_code,dept_parent\n,001,A,\n001,003,A1,A\n,002,B,\n001,004,A2,A");
    await drawer.getByRole("button", { name: "Preview import" }).click();
    await expect(drawer.getByText(/Parent key uses column parent\./u)).toBeVisible();
    await expect(
        drawer.getByText(/Sibling order will be generated within each parent group in file order\./u),
    ).toBeVisible();
    await drawer.getByRole("button", { name: "Apply import" }).click();
    const records = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    const parents = records.getByRole("combobox", { name: "Parent node", exact: true });
    const orders = records.getByRole("spinbutton", { name: "Sibling order", exact: true });
    await expect(parents).toHaveCount(4);
    await expect(orders).toHaveCount(4);
    expect(await parents.evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value))).toEqual([
        "",
        "id_001",
        "",
        "id_001",
    ]);
    expect(await orders.evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value))).toEqual([
        "0",
        "0",
        "1",
        "1",
    ]);
});

/**
 * 普通点击必须穿过正确的视觉层级到达确认按钮，计数变化和后续输入共同证明嵌套确认完成后抽屉仍然可用。
 * 单纯断言对话框可见不能发现被高层遮罩挡住的问题，因此保留实际点击与可见状态更新。
 */
test("nested archive confirmation receives an ordinary click and leaves the sheet usable", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic resource", exact: true }).click();
    await page.getByRole("button", { name: "Archive synthetic resource", exact: true }).click();
    const confirmation = page.getByRole("dialog", { name: "Archive synthetic resource?", exact: true });
    await expect(confirmation).toBeVisible();
    await confirmation.getByRole("button", { name: "Confirm archive", exact: true }).click();
    await expect(confirmation).toBeHidden();
    await expect(page.getByRole("status")).toHaveText("Archive confirmations: 1");
    const phrase = page.getByRole("textbox", { name: "Synthetic recovery phrase", exact: true });
    await phrase.fill("edited synthetic phrase");
    await expect(phrase).toHaveValue("edited synthetic phrase");
});

/**
 * 取消路径单独使用真实指针点击，要求确认计数保持原值，避免只验证肯定动作而遗漏同一层级上的取消按钮。
 * 抽屉必须继续存在，随后正常关闭用于证明取消并没有误关外层编辑会话。
 */
test("nested cancel preserves the count and the sheet", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic resource", exact: true }).click();
    await page.getByRole("button", { name: "Archive synthetic resource", exact: true }).click();
    await page.getByRole("button", { name: "Cancel archive", exact: true }).click();
    await expect(page.getByRole("status")).toHaveText("Archive confirmations: 0");
    await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close", exact: true }).click();
});

/**
 * 嵌套退出只应影响最上层确认框；可见后先验证确认按钮可操作，再发送退出按键，避免仅凭面板出现判断准备完成。
 * 动作试运行不触发确认业务，且不保证键盘监听已就绪；下方仍须验证外层可编辑及计数不变。
 */
test("Escape dismisses only the nested confirmation", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic resource", exact: true }).click();
    await page.getByRole("button", { name: "Archive synthetic resource", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Archive synthetic resource?", exact: true })).toBeVisible();
    await page
        .getByRole("dialog", { name: "Archive synthetic resource?", exact: true })
        .getByRole("button", { name: "Confirm archive", exact: true })
        .click({ trial: true });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Archive synthetic resource?", exact: true })).toBeHidden();
    await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeVisible();
    await expect(page.getByRole("status")).toHaveText("Archive confirmations: 0");
    const phrase = page.getByRole("textbox", { name: "Synthetic recovery phrase", exact: true });
    await phrase.fill("still editable");
    await expect(phrase).toHaveValue("still editable");
});

/**
 * 编辑与新增入口分别经历两轮打开关闭，每次从精确原节点按键打开，以发现严格模式或重复挂载造成的焦点丢失。
 * 两种退出方式独立生成测试，首个退出失败不会阻止另一个关闭入口得到自己的诊断。
 */
for (const openerName of ["Edit synthetic resource", "Create synthetic resource"]) {
    for (const closeWith of ["Escape", "Close"]) {
        test(`${openerName} restores its exact live opener after ${closeWith}`, async ({ page }) => {
            const opener = page.getByRole("button", { name: openerName, exact: true });
            for (let cycle = 0; cycle < 2; cycle += 1) {
                await opener.focus();
                await expect(opener).toBeFocused();
                await page.keyboard.press("Enter");
                await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeVisible();
                if (closeWith === "Escape") await page.keyboard.press("Escape");
                else await page.getByRole("button", { name: "Close", exact: true }).click();
                await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeHidden();
                await expect(opener).toBeFocused();
            }
        });
    }
}

/**
 * 模拟列表刷新移除原入口，关闭后只要求焦点仍属于活文档且其它入口可继续使用，不强加尚未选定的回退目标。
 * 模态面板会隐藏背景的可访问角色，因此先捕获原节点，面板打开后只操作该句柄并在结束时释放。
 */
test("a detached opener allows safe close and another live opener", async ({ page }) => {
    const opener = page.getByRole("button", { name: "Edit synthetic resource", exact: true });
    const openerNode = await opener.elementHandle();
    if (!openerNode) throw new Error("DETACHED_OPENER_NODE_MISSING");
    try {
        await opener.focus();
        await page.keyboard.press("Enter");
        await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeVisible();
        await openerNode.evaluate((element) => element.remove());
    } finally {
        await openerNode.dispose();
    }
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeHidden();
    expect(await page.evaluate(() => document.activeElement?.isConnected)).toBe(true);
    await page.getByRole("button", { name: "Create synthetic resource", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "Synthetic resource", exact: true })).toBeVisible();
});

/**
 * 焦点从抽屉关闭按钮先进入输入框，再到其下方的字段帮助，确保实际键盘顺序与界面上显示的顺序一致。
 * 字段本身的原生标签用于寻找帮助按钮，既不绑定问号这个缺陷名称，也不要求新增任何隐藏定位标记。
 * 到达帮助后还必须有语义名称、完整可见正文和描述关系，不能仅把按钮放回顺序而丢失建议内容。
 */
test("Tab reaches meaningful field help and exposes its complete advice", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic resource", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic resource", exact: true });
    const input = drawer.getByRole("textbox", { name: "Synthetic recovery phrase", exact: true });
    const help = drawer.getByRole("button", { name: "Help for Synthetic recovery phrase", exact: true });
    await page.getByRole("button", { name: "Close", exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(input).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(help).toBeFocused();
    const [inputBox, helpBox] = await Promise.all([input.boundingBox(), help.boundingBox()]);
    if (!inputBox || !helpBox) throw new Error("The field and help button must be visible");
    expect(helpBox.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height);
    await expect(help).toHaveAccessibleName(/Synthetic recovery phrase/i);
    const advice = "Use a unique synthetic recovery phrase. Store it offline and never reuse an account password.";
    const tooltip = page.getByRole("tooltip");
    await expect(tooltip).toHaveText(advice);
    await expect(tooltip).toBeVisible();
    await expect(tooltip.getByText(advice, { exact: true })).toHaveCSS("font-size", "10px");
    await expect(help).toHaveAccessibleDescription(advice);
    const tooltipBox = await tooltip.boundingBox();
    if (!tooltipBox) throw new Error("The help text must be visible");
    expect(tooltipBox.y).toBeGreaterThanOrEqual(helpBox.y + helpBox.height);
    expect(await adviceIsUnobscured(page, advice), "Every rendered advice character must be above the drawer").toBe(
        true,
    );
    await page.keyboard.press("Escape");
    await expect(tooltip).toBeHidden();
    await expect(help).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(drawer.getByRole("button", { name: "Archive synthetic resource", exact: true })).toBeFocused();
});

/**
 * 显式必填字段和隐式可选字段都要经过浏览器测量，帮助文字放在输入框下方并补充原有读屏描述，而不更改字段名。
 */
for (const { name, hint, description, required } of [
    {
        name: "Synthetic nickname",
        hint: "Shown to synthetic peers.",
        description: "Visible to current members. Shown to synthetic peers.",
        required: true,
    },
    {
        name: "Synthetic initials",
        hint: "Used in the avatar.",
        description: "Used in the avatar.",
        required: false,
    },
]) {
    test(`inline guidance follows the control for ${name}`, async ({ page }) => {
        await page.getByRole("button", { name: "Edit synthetic resource", exact: true }).click();
        const drawer = page.getByRole("dialog", { name: "Synthetic resource", exact: true });
        const caption = drawer.locator("label").filter({ has: page.getByText(name, { exact: true }) });
        const label = caption.getByText(name, { exact: true });
        const advice = drawer.getByText(hint, { exact: true });
        const input = drawer.getByRole("textbox", { name, exact: true });
        const [labelBox, inputBox, adviceBox] = await Promise.all([
            label.boundingBox(),
            input.boundingBox(),
            advice.boundingBox(),
        ]);
        if (!labelBox || !inputBox || !adviceBox) throw new Error("The field, label and advice must be visible");
        expect(inputBox.y).toBeGreaterThanOrEqual(labelBox.y + labelBox.height);
        expect(adviceBox.y).toBeGreaterThanOrEqual(inputBox.y + inputBox.height);
        await expect(advice).toHaveCSS("font-size", "10px");
        await expect(input).toHaveAccessibleDescription(description);
        await expect(input).toHaveJSProperty("required", required);

        const marker = caption.getByText("*", { exact: true });
        if (required) {
            await expect(marker).toHaveCSS("color", "rgb(166, 45, 45)");
            const markerBox = await marker.boundingBox();
            if (!markerBox) throw new Error("The required marker must be visible");
            expect(markerBox.x + markerBox.width).toBeLessThanOrEqual(labelBox.x);
            expect(markerBox.y).toBeLessThan(labelBox.y + labelBox.height);
            expect(markerBox.y + markerBox.height).toBeGreaterThan(labelBox.y);
        } else {
            await expect(marker).toHaveCount(0);
        }
    });
}

/**
 * 窄窗口没有足够的三分之一宽度时仍应容纳字段；以键盘往返切换宽度并关闭，确认草稿和入口焦点都能完整保留。
 */
test("third-width drawer keeps its form usable in a narrow window", async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 800 });
    const trigger = page.getByRole("button", { name: "Edit synthetic resource", exact: true });
    await trigger.press("Enter");
    const drawer = page.getByRole("dialog", { name: "Synthetic resource", exact: true });
    await expect(drawer).toHaveCSS("width", "300px");
    await expect(drawer).toHaveCSS("border-radius", "0px");
    const input = drawer.getByRole("textbox", { name: /Synthetic recovery phrase/ });
    await input.fill("Unsaved synthetic advice");
    await drawer.getByRole("button", { name: "Full width", exact: true }).press("Enter");
    await expect(drawer).toHaveCSS("width", "640px");
    const shrink = drawer.getByRole("button", { name: "One third width", exact: true });
    await expect(shrink).toBeFocused();
    await shrink.press("Enter");
    await expect(drawer).toHaveCSS("width", "300px");
    await expect(input).toHaveValue("Unsaved synthetic advice");
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(trigger).toBeFocused();
});

/**
 * 从浏览器读取显式按钮档位的命中区域，确认紧凑行操作和常规按钮保持不同的高度，并为键盘留下同样的操作入口。
 */
test("explicit button sizes provide distinct hit areas", async ({ page }) => {
    const compact = page.getByRole("button", { name: "Compact synthetic action", exact: true });
    const regular = page.getByRole("button", { name: "Regular synthetic action", exact: true });
    await expect(compact).toHaveCSS("height", "28px");
    await expect(regular).toHaveCSS("height", "34px");
    await compact.focus();
    await page.keyboard.press("Tab");
    await expect(regular).toBeFocused();
});

/**
 * 紧凑与最低标准视口比较表格正文和分页按钮的实际字号及高度，同时保留长页码、键盘换页和边界禁用。
 */
test("pagination follows table typography and fits wide page numbers", async ({ page }) => {
    await page.goto("/tests/interaction-fixture.html?pagination");
    const row = page.getByRole("cell", { name: "Synthetic member", exact: true });
    const navigation = page.getByRole("navigation", { name: "Synthetic table pages", exact: true });
    const previous = navigation.getByRole("button", { name: "Previous", exact: true });
    const current = navigation.getByRole("button", { name: "10001", exact: true });
    const next = navigation.getByRole("button", { name: "Next", exact: true });
    const heights: number[] = [];
    for (const width of [1279, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        const bodySize = await row.evaluate((cell) => getComputedStyle(cell).fontSize);
        for (const button of [previous, current, next]) {
            await expect(button).toHaveCSS("font-size", bodySize);
        }
        const layout = await current.evaluate((button) => {
            const range = document.createRange();
            range.selectNodeContents(button);
            const text = range.getBoundingClientRect();
            const box = button.getBoundingClientRect();
            return { height: box.height, fits: text.left >= box.left && text.right <= box.right };
        });
        expect(layout.height).toBeLessThan(36);
        expect(layout.fits).toBe(true);
        heights.push(layout.height);
    }
    expect(heights[1]).toBeGreaterThan(heights[0]);
    await expect(current).toHaveAttribute("aria-current", "page");
    await next.press("Enter");
    await expect(navigation.getByRole("button", { name: "10002", exact: true })).toHaveAttribute(
        "aria-current",
        "page",
    );
    await expect(next).toBeDisabled();
});

/**
 * 使用鼠标悬停两种页码并读取实际底色以及文字颜色，随后在鼠标仍停留时用键盘聚焦，确保通用焦点颜色仍可辨认。
 */
for (const [theme, plainHover, plainText, focus] of [
    ["light", "rgb(242, 244, 247)", "rgb(52, 64, 84)", "rgb(110, 143, 210)"],
    ["dark", "rgb(38, 50, 68)", "rgb(208, 213, 221)", "rgb(154, 181, 240)"],
] as const) {
    test(`pagination keeps readable hover and keyboard focus in the ${theme} theme`, async ({ page }) => {
        await page.goto("/tests/interaction-fixture.html?pagination");
        await page.locator("html").evaluate((root, theme) => {
            root.dataset.theme = theme;
        }, theme);
        const navigation = page.getByRole("navigation", { name: "Synthetic table pages", exact: true });
        const plain = navigation.getByRole("button", { name: "10000", exact: true });
        const current = navigation.getByRole("button", { name: "10001", exact: true });
        await plain.hover();
        await expect(plain).toHaveCSS("background-color", plainHover);
        await expect(plain).toHaveCSS("color", plainText);
        await expect(current).toHaveCSS("background-color", "rgb(70, 95, 255)");
        await expect(current).toHaveCSS("color", "rgb(255, 255, 255)");

        await current.hover();
        await expect(current).toHaveCSS("background-color", "rgb(54, 65, 245)");
        await expect(current).toHaveCSS("color", "rgb(255, 255, 255)");

        await plain.focus();
        await page.keyboard.press("Tab");
        await expect(current).toBeFocused();
        expect(await current.evaluate((button) => button.matches(":hover:focus-visible"))).toBe(true);
        await expect(current).toHaveCSS("background-color", focus);
        await expect(current).toHaveCSS("color", "rgb(16, 31, 59)");
    });
}

/**
 * 数据集空态、筛选无匹配和仅导入行键时保留各自的表头，说明必须是真实单元格并跨过当前表头所有列。
 */
test("dataset editor keeps column headers above empty results", async ({ page }) => {
    await page.getByRole("button", { name: "Edit synthetic dataset", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Synthetic dataset", exact: true });
    const fields = drawer.getByRole("table", { name: "Dataset fields", exact: true });
    const rows = drawer.getByRole("table", { name: "Dataset rows", exact: true });
    await rows.getByRole("button", { name: "Remove row", exact: true }).click();
    await expect(rows.getByRole("columnheader", { name: "Row key" })).toBeVisible();
    const empty = rows.getByRole("cell", { name: "No dataset rows.", exact: true });
    await expect(empty).toHaveAttribute("colspan", "3");
    await expect(empty).toHaveCSS("text-align", "center");
    await drawer.getByRole("button", { name: "Add row", exact: true }).click();
    await drawer.getByRole("searchbox", { name: "Search row keys", exact: true }).fill("unmatched-row-key");
    const filtered = rows.getByRole("cell", { name: "No matching rows." });
    await expect(filtered).toHaveAttribute("colspan", "3");
    await expect(filtered).toHaveCSS("text-align", "center");
    await fields.getByRole("button", { name: "Remove field", exact: true }).click();
    await expect(fields.getByRole("columnheader", { name: "Field name" })).toBeVisible();
    await expect(fields.getByRole("cell", { name: "No dataset fields." })).toHaveAttribute("colspan", "5");
    await expect(filtered).toHaveAttribute("colspan", "2");

    const mappings = drawer.getByRole("table", { name: "Imported column mapping", exact: true });
    await expect(mappings).toHaveCount(0);
    await drawer.getByRole("textbox", { name: "Import text", exact: true }).fill("key\nimported_row\n");
    await drawer.getByRole("button", { name: "Preview import", exact: true }).click();
    await expect(mappings.getByRole("columnheader")).toHaveText(["File header", "Dataset field", "Field type"]);
    const unmapped = mappings.getByRole("cell", { name: "No column mappings.", exact: true });
    await expect(unmapped).toHaveAttribute("colspan", "3");
    await expect(unmapped).toHaveCSS("text-align", "center");
    await expect(drawer.getByRole("button", { name: "Apply import", exact: true })).toBeEnabled();
});

/**
 * 真实会话组件通过已授权的运行卡委托跟进，跨会话和重新打开后仅显示当前会话任务，停止跟进保留原运行状态。
 */
test("background following survives reopening and leaves the conversation and run independent", async ({ page }) => {
    test.setTimeout(55_000);
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const root = `/api/v1/workspaces/${workspaceId}`;
    const base = `${root}/agent/sessions`;
    const first = {
        id: "00000000-0000-4000-8000-000000000003",
        title: "Release tests",
        archived: false,
        createdAt: "2026-01-01T00:00:00Z",
    };
    const second = { ...first, id: "00000000-0000-4000-8000-000000000004", title: "Another conversation" };
    const thread = `${base}/${first.id}`;
    const otherThread = `${base}/${second.id}`;
    const runId = "00000000-0000-4000-8000-000000000005";
    const taskId = "00000000-0000-4000-8000-000000000006";
    const task = { id: taskId, runId, mode: "MANUAL", state: "FOLLOWING" };
    const turn = {
        id: "00000000-0000-4000-8000-000000000007",
        createdAt: first.createdAt,
        text: "Watch this run",
        status: "COMPLETED",
    };
    const proposal = {
        type: "TRIGGER_PLAN",
        planId: "00000000-0000-4000-8000-000000000009",
        planRevision: 1,
        delegateRun: true,
    };
    const queries: string[] = [];
    let created = false;
    let revoked = false;
    let finished = false;
    let analyzing = false;
    let analysis: { basis: string; suggestions: string[] } | undefined;
    const analysisTask = () => ({
        id: "00000000-0000-4000-8000-000000000008",
        runId,
        mode: "MANUAL",
        state: analysis ? "COMPLETED" : "ANALYZING",
        analysis,
    });
    const savedTurns: Record<string, unknown>[] = [{ ...turn, relatedRunId: runId, proposal }];
    const submissions: Record<string, unknown>[] = [];
    const requests: string[] = [];
    await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const { pathname, searchParams } = new URL(request.url());
        const data = (value: unknown) => route.fulfill({ json: { data: value } });
        const rows = (items: unknown[]) =>
            data({ items, page: 1, size: 25, total: items.length, totalPages: items.length ? 1 : 0 });
        if (pathname === root + "/agent/settings") return data({ providerStatus: "READY" });
        if (pathname === base) return rows(searchParams.get("archived") === "false" ? [first, second] : []);
        if (pathname === thread) return data(first);
        if (pathname === otherThread) return data(second);
        if (pathname === thread + "/turns" && request.method() === "GET") return rows(savedTurns);
        if (pathname === thread + "/turns" && request.method() === "POST") {
            const body = request.postDataJSON();
            submissions.push(body);
            const confirmed = {
                ...turn,
                id: body.requestId,
                text: body.text,
                reply: "Plan confirmed.",
                receipt: { type: "TRIGGER_PLAN", planId: proposal.planId, planRevision: 1, runId, decision: "REUSED" },
            };
            savedTurns.push(confirmed);
            return data(confirmed);
        }
        if (pathname === otherThread + "/turns" || pathname === otherThread + "/tasks") return rows([]);
        if (pathname === root + `/runs/${runId}/report/header`) {
            return data({
                run: { id: runId, workspaceId, state: finished ? "FINISHED" : "RUNNING" },
                finishedCaseCount: 0,
                statistics: { caseCount: 0 },
                gateAtExecution: { passed: true },
                gateNow: { passed: true },
            });
        }
        if (pathname.endsWith("/events/stream")) return route.abort();
        if (pathname === thread + "/tasks" && request.method() === "GET") {
            if (revoked) return route.fulfill({ status: 404, json: { code: "AGENT_SESSION_NOT_FOUND" } });
            if (searchParams.has("runId")) {
                expect(searchParams.get("runId")).toBe(runId);
                expect(searchParams.get("size")).toBe("1");
                return rows(analyzing ? [analysisTask()] : created ? [task] : []);
            }
            if (searchParams.has("q")) {
                queries.push(searchParams.get("q")!);
                await new Promise((resolve) => setTimeout(resolve, 180));
                return rows([]);
            }
            return rows(analyzing ? [analysisTask(), task] : created ? [task] : []);
        }
        requests.push(pathname);
        if (pathname === thread + "/tasks" && request.method() === "POST") {
            const requestId = expect.stringMatching(/^[a-f0-9-]{36}$/);
            if (created) {
                expect(request.postDataJSON()).toEqual({ runId, requestId, analyze: true });
                analyzing = true;
                return data(analysisTask());
            }
            expect(request.postDataJSON()).toEqual({ runId, requestId });
            created = true;
            return data(task);
        }
        if (pathname === thread + "/turns/stream") {
            const message = request.postDataJSON();
            submissions.push(message);
            const reply = { ...turn, id: message.requestId, text: message.text, reply: "Received" };
            savedTurns.push(reply);
            return route.fulfill({
                contentType: "text/event-stream",
                body: `event: done\ndata: ${JSON.stringify(reply)}\n\n`,
            });
        }
        if (pathname === `${thread}/tasks/${taskId}/stop` && request.method() === "POST") {
            expect(request.postData()).toBeNull();
            task.state = "STOPPED";
            return data(task);
        }
        return route.abort();
    });
    await page.goto("/tests/interaction-fixture.html?agent-appearance=wide");
    const choose = (title: string) => page.getByRole("button", { name: new RegExp(title) }).click();
    await choose(first.title);
    const report = page.getByRole("region", { name: "Run status" });
    await report.getByRole("button", { name: "Follow in background" }).click();
    const tasks = page.getByRole("region", { name: "Background tasks" });
    await expect(tasks).toContainText("Following run");
    const search = tasks.getByRole("searchbox");
    await search.pressSequentially("sam", { delay: 35 });
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("sam");
    await expect.poll(() => queries.includes("sam")).toBe(true);
    await expect(tasks).not.toContainText("Following run");
    await expect(report.getByRole("button", { name: "Follow in background" })).toHaveCount(0);
    await search.fill("");
    const mode = page.getByRole("combobox", { name: "Run follow-up" });
    await expect(mode).toHaveValue("AUTO");
    await mode.selectOption("SUBAGENT");
    await page.getByRole("textbox", { name: "Message" }).fill("Describe this run");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Received", { exact: true })).toBeVisible();
    expect(submissions[0]?.delegationMode).toEqual("SUBAGENT");
    await expect(mode).toHaveValue("AUTO");
    await mode.selectOption("MAIN");
    await page.getByRole("textbox", { name: "Message" }).fill("confirm action");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Plan confirmed.", { exact: true })).toBeVisible();
    expect(submissions[1]).toEqual({
        text: "confirm action",
        requestId: expect.stringMatching(/^[a-f0-9-]{36}$/),
        expectedProposalId: turn.id,
    });
    await choose(second.title);
    await expect(tasks).not.toContainText(runId);
    await page.reload();
    await choose(first.title);
    await tasks.getByRole("button", { name: "Stop following" }).click();
    await expect(tasks).toContainText("Stopped following");
    await expect(report).toContainText("RUNNING");
    expect(requests).toEqual([thread + "/tasks", thread + "/turns/stream", `${thread}/tasks/${taskId}/stop`]);
    finished = true;
    await report.getByRole("button", { name: "Refresh run status" }).click();
    await expect(report).toContainText("FINISHED");
    await report.getByRole("button", { name: "Analyze in background" }).click();
    await expect(tasks).toContainText("Analyzing run");
    await expect(tasks.getByRole("button", { name: "Stop following" })).toBeEnabled();
    analysis = { basis: "The readiness check timed out.", suggestions: ["Review the startup log."] };
    await expect(tasks).toContainText(analysis.basis);
    await expect(tasks.getByText(analysis.suggestions[0], { exact: true })).toBeVisible();
    revoked = true;
    await expect(page.getByRole("alert").filter({ hasText: "AGENT_SESSION_NOT_FOUND" })).toBeVisible({
        timeout: 15_000,
    });
    await expect(tasks).toHaveCount(0);
    await expect(report).toHaveCount(0);
});

/**
 * 以普通工作区管理员身份打开成员页，只能管理本空间内可操作的成员，修改和移除均通过实际表单发起。
 */
test("workspace administrators edit roles and membership status and confirm removal without system access", async ({
    page,
}) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const ws = "00000000-0000-4000-8000-000000000101";
    const base = `/api/v1/workspaces/${ws}`;
    const createdAt = "2026-01-01T00:00:00Z";
    const user = {
        id: "00000000-0000-4000-8000-000000000102",
        email: "admin@example.test",
        displayName: "Manager",
        systemAdmin: false,
        disabled: false,
        createdAt,
    };
    const owner = {
        userId: "00000000-0000-4000-8000-000000000103",
        email: "owner@example.test",
        displayName: "Owner",
        role: "OWNER",
        status: "ACTIVE",
        userDisabled: false,
    };
    const member = {
        ...owner,
        userId: "00000000-0000-4000-8000-000000000104",
        email: "worker@example.test",
        role: "EDITOR",
        displayName: "Worker",
    };
    const workspace = { id: ws, name: "Membership", key: "membership", role: "ADMIN", archived: false, createdAt };
    const requests: string[] = [];
    let removed = false;
    const responses: Record<string, unknown> = {
        "/api/v1/setup": { initialized: true },
        "/api/v1/auth/session": { user, csrfToken: "fixture" },
        "/api/v1/account": user,
        "/api/v1/workspaces": { items: [workspace], page: 1, size: 25, total: 1, totalPages: 1 },
        [base]: workspace,
        [base + "/invitations"]: { items: [], page: 1, size: 25, total: 0, totalPages: 0 },
        "/api/v1/notifications": { items: [], unreadCount: 0 },
    };
    await page.route("**/api/v1/**", async (route) => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        const reply = (data: unknown) => route.fulfill({ json: { data } });
        if (path === "/api/v1/admin/users") requests.push("system directory");
        if (path === base + "/members")
            return reply({
                items: removed ? [owner] : [owner, member],
                page: 1,
                size: 25,
                total: removed ? 1 : 2,
                totalPages: 1,
            });
        if (path === base + "/members/" + member.userId) {
            requests.push(req.method());
            if (req.method() === "PUT") {
                expect(req.postDataJSON()).toEqual({ role: "EXECUTOR", status: "DISABLED" });
                Object.assign(member, req.postDataJSON());
                return reply(member);
            }
            if (req.method() === "DELETE") {
                removed = true;
                return reply({});
            }
        }
        return path in responses ? reply(responses[path]) : route.abort();
    });
    await page.goto("/workspaces?tab=members");
    const table = page.getByRole("table", { name: "Members" });
    const row = table.getByRole("row").filter({ hasText: member.email });
    await expect(table.getByRole("row").filter({ hasText: owner.email }).getByRole("button")).toHaveCount(0);
    await row.getByRole("button", { name: "Edit membership" }).click();
    const dialog = page.getByRole("dialog", { name: "Edit membership" });
    await dialog.getByRole("combobox", { name: "Role", exact: true }).click();
    await expect(page.getByRole("option", { name: "Owner", exact: true })).toHaveCount(0);
    await page.getByRole("option", { name: "Executor", exact: true }).click();
    await dialog.getByRole("combobox", { name: "Membership status" }).click();
    await page.getByRole("option", { name: "Disabled", exact: true }).click();
    await dialog.getByRole("button", { name: "Save member" }).click();
    await expect(page.getByText("Membership updated", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(row).toContainText("Executor");
    await expect(row).toContainText("Disabled");
    await row.getByRole("button", { name: "Remove member" }).click();
    const removal = page.getByRole("dialog", { name: "Remove member" });
    await expect(removal).toContainText(member.email);
    expect(requests).toEqual(["PUT"]);
    await removal.getByRole("button", { name: "Remove member" }).click();
    await expect(page.getByText("Member removed", { exact: true })).toBeVisible();
    expect(requests).toEqual(["PUT", "DELETE"]);
    await expect(row).toHaveCount(0);
});

test("dataset version choices ignore an earlier response after reselection or removal", async ({ page }) => {
    const failedResponses: string[] = [];
    page.on("response", (response) => {
        if (response.status() >= 500) failedResponses.push(new URL(response.url()).pathname);
    });
    const root = "**/api/v1/workspaces/bindings/resource-version-options";
    const versions = ["original", "slow", "fast"].map((id) => ({
        id,
        kind: "DATASET",
        resourceId: id,
        resourceName: id,
        resourceKey: id,
        versionNo: 1,
    }));
    await page.route(root + "?*", (route) =>
        route.fulfill({ json: { data: { items: versions, page: 1, size: 25, total: 3, totalPages: 1 } } }),
    );
    const pause = () => Promise.withResolvers<void>();
    let delayed = pause();
    let delivered = pause();
    await page.route(root + "/*", async (route) => {
        const id = new URL(route.request().url()).pathname.split("/").at(-1);
        if (id === "slow") await delayed.promise;
        await route
            .fulfill({
                json: {
                    data: {
                        ...versions.find((row) => row.id === id),
                        content: {
                            kind: "DATASET",
                            document: { schemaVersion: "1.0", columns: {} },
                        },
                    },
                },
            })
            .catch(() => {});
        if (id === "slow") delivered.resolve();
    });
    const editors = new Map<string, number>();
    await page.route("**/api/v1/workspaces/bindings/table-queries**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const id = url.pathname.split("/").at(-1) ?? "";
        if (request.method() === "POST") {
            const body = request.postDataJSON();
            if (body.kind !== "EDITOR_CHOICES") return route.fallback();
            expect(body.rows).toEqual([{ id: "editor", value: { fields: {}, variables: {}, steps: [] } }]);
            const id = randomUUID();
            editors.set(id, 1);
            return route.fulfill({ json: { data: { id, revision: 1, expiresAt: "2099-01-01T00:00:00Z" } } });
        }
        const revision = editors.get(id);
        if (!revision) return route.fallback();
        if (request.method() === "DELETE") {
            editors.delete(id);
            return route.fulfill({ status: 204 });
        }
        if (request.method() === "PUT") {
            const body = request.postDataJSON();
            expect(body.revision).toBe(revision);
            expect(body.rows).toEqual([{ id: "editor", value: { fields: {}, variables: {}, steps: [] } }]);
            editors.set(id, revision + 1);
            return route.fulfill({
                json: { data: { id, revision: revision + 1, expiresAt: "2099-01-01T00:00:00Z" } },
            });
        }
        return route.fulfill({
            json: { data: { items: [], page: 1, size: 25, total: 0, totalPages: 0, revision } },
        });
    });
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?binding-race");
    const output = page.getByLabel("Bound version");
    const select = async (id: string) => {
        await page.getByRole("combobox", { name: "sample", exact: true }).click();
        const requested = page.waitForRequest((req) =>
            new URL(req.url()).pathname.endsWith("/resource-version-options/" + id),
        );
        await page.getByRole("option", { name: new RegExp("^" + id + " ·") }).click();
        await requested;
    };
    await select("slow");
    await select("fast");
    await expect(output).toContainText("fast");
    const finishDelayed = async () => {
        delayed.resolve();
        await delivered.promise;
        await page.evaluate(
            () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
        );
    };
    await finishDelayed();
    await expect(output).toContainText("fast");
    delayed = pause();
    delivered = pause();
    await select("slow");
    await page.getByRole("button", { name: /Remove alias|删除别名/ }).click();
    await finishDelayed();
    await expect(output).toHaveText("{}");
    await expect(page.getByRole("combobox", { name: "sample", exact: true })).toHaveCount(0);
    expect(failedResponses).toEqual([]);
});

test("a new streamed turn jumps directly to the final page of a long conversation", async ({ page }) => {
    const session = { id: "00000000-0000-4000-8000-000000000003", title: "Long conversation", archived: false };
    const history = Array.from({ length: 51 }, (_, i) => ({
        id: "old-" + i,
        createdAt: new Date(i * 1000).toISOString(),
        text: "Prior saved " + i,
        reply: "Saved reply " + i,
        status: "COMPLETED",
    }));
    const requested: number[] = [];
    const envelope = (items: unknown[], page = 1, total = items.length) => ({
        items,
        page,
        size: 25,
        total,
        totalPages: Math.ceil(total / 25),
    });
    await page.route("**/api/v1/**", async (route) => {
        const { pathname, searchParams } = new URL(route.request().url());
        const response = (data: unknown) => route.fulfill({ json: { data } });
        if (pathname.endsWith("/settings")) return response({ providerStatus: "READY" });
        if (pathname.endsWith("/sessions"))
            return response(envelope(searchParams.get("archived") === "false" ? [session] : []));
        if (pathname.endsWith("/" + session.id)) return response(session);
        if (pathname.endsWith("/tasks")) return response(envelope([]));
        if (pathname.endsWith("/turns")) {
            const n = Number(searchParams.get("page"));
            requested.push(n);
            return response(envelope(history.slice((n - 1) * 25, n * 25), n, history.length));
        }
        if (pathname.endsWith("/turns/stream")) {
            const turn = {
                id: "live",
                createdAt: new Date().toISOString(),
                text: "New message",
                reply: "",
                status: "RUNNING",
            };
            history.push(turn);
            return route.fulfill({
                contentType: "text/event-stream",
                body:
                    "event: start\ndata: " +
                    JSON.stringify(turn) +
                    '\n\nevent: delta\ndata: {"text":"Live response"}\n\n',
            });
        }
        return route.abort();
    });
    await page.goto("/tests/interaction-fixture.html?agent-appearance=wide");
    await page.getByRole("button", { name: /Long conversation/ }).click();
    await expect(page.getByText("Prior saved 0", { exact: true })).toBeVisible();
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("New message");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Live response", { exact: true })).toBeVisible();
    await expect(page.getByText("Prior saved 0", { exact: true })).toHaveCount(0);
    expect(new Set(requested)).toEqual(new Set([1, 3]));
});

test("case binding choices use one raw editor source and directly request a selected page", async ({ page }) => {
    const base = "/api/v1/workspaces/bindings/table-queries";
    const calls: number[] = [];
    const owners = new Set<string>();
    let declarations: string[] = [];
    let revision = 0;
    let expired = false;
    await page.route("**" + base + "**", async (route) => {
        const req = route.request(),
            url = new URL(req.url());
        if (req.method() === "DELETE") return route.fulfill({ status: 204 });
        if (req.method() === "POST" || req.method() === "PUT") {
            const body = req.postDataJSON();
            if (req.method() === "POST") expect(body.kind).toBe("EDITOR_CHOICES");
            expect(body.rows).toHaveLength(1);
            declarations = Object.keys(body.rows[0].value.variables);
            expect(declarations).toHaveLength(60);
            revision++;
            return route.fulfill({
                json: { data: { id: "source-" + revision, revision, expiresAt: "2099-01-01T00:00:00Z" } },
            });
        }
        const field = url.searchParams.get("choiceField"),
            n = Number(url.searchParams.get("page"));
        const q = url.searchParams.get("q");
        if (field === "bindings") {
            owners.add(url.pathname);
            calls.push(n);
            if (q === "key59" && !expired) {
                expired = true;
                return route.fulfill({ status: 410, json: { code: "TABLE_QUERY_EXPIRED", message: "expired" } });
            }
        }
        const items = field === "bindings" ? declarations.filter((k) => !q || k.includes(q)) : [];
        return route.fulfill({
            json: {
                data: {
                    items: items.slice((n - 1) * 25, n * 25).map((k) => ({ id: k, value: "{{vars." + k + "}}" })),
                    total: items.length,
                    totalPages: Math.ceil(items.length / 25),
                    page: n,
                    size: 25,
                    revision,
                },
            },
        });
    });
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?binding-race&editor-choices");
    const select = page.getByRole("combobox", { name: /Insert binding/ }).first();
    await expect(select).toBeVisible({ timeout: 30000 });
    await select.click();
    await expect(page.getByRole("option", { name: "{{vars.key0}}", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    const binding = page.getByRole("navigation", { name: /Insert binding/ }).first();
    await binding.getByRole("button", { name: "3", exact: true }).click();
    await select.click();
    await expect(page.getByRole("option", { name: "{{vars.key59}}", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    expect(new Set(calls)).toEqual(new Set([1, 3]));
    expect(owners.size).toBe(1);
    await page
        .getByRole("searchbox", { name: /Insert binding/ })
        .first()
        .fill("key59");
    await expect.poll(() => owners.size).toBe(2);
    await select.click();
    await page.getByRole("option", { name: "{{vars.key59}}", exact: true }).click();
    await expect
        .poll(() =>
            page
                .locator("input")
                .evaluateAll((inputs) =>
                    inputs.some((i) => i instanceof HTMLInputElement && i.value === "{{vars.key59}}"),
                ),
        )
        .toBe(true);
});

test("step selectors retain an off-page value and scope late edits to the latest revision", async ({ page }) => {
    const base = "/api/v1/workspaces/bindings/table-queries";
    const calls: URL[] = [];
    const edits: string[] = [];
    const release = Promise.withResolvers<void>();
    let revision = 1;
    await page.route("**" + base + "**", async (route) => {
        const req = route.request(),
            url = new URL(req.url());
        if (req.method() === "DELETE") return route.fulfill({ status: 204 });
        if (req.method() === "POST" || req.method() === "PUT") {
            if (req.method() === "PUT") {
                edits.push(req.postDataJSON().rows[0].value.steps[1].id);
                if (edits.length === 1) await release.promise;
                revision++;
            }
            return route.fulfill({
                json: { data: { id: "step-editor", revision, expiresAt: "2099-01-01T00:00:00Z" } },
            });
        }
        calls.push(url);
        const field = url.searchParams.get("choiceField");
        const index = url.searchParams.get("stepIndex");
        let choices =
            field === "pages" && index === "1"
                ? Array.from({ length: 27 }, (_, i) => "tab" + i)
                : field === "requests"
                  ? ["request:api"]
                  : field === "responses"
                    ? ["response:api"]
                    : field === "sources"
                      ? ["request:api", "response:api"]
                      : [];
        const exact = url.searchParams.get("exactChoice");
        if (exact) choices = choices.filter((v) => v === exact);
        const size = Number(url.searchParams.get("size"));
        return route.fulfill({
            json: {
                data: {
                    items: choices.slice(0, size).map((v) => ({ id: v, value: v })),
                    total: choices.length,
                    totalPages: Math.ceil(choices.length / size),
                    page: 1,
                    size,
                    revision,
                },
            },
        });
    });
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?binding-race&scope");
    // 当前页只渲染正在编辑的步骤，也必须保留前一步产生的页外选择项。
    await page.getByRole("searchbox", { name: "Steps", exact: true }).fill("2");
    await expect(page.getByRole("textbox", { name: "Step ID", exact: true })).toHaveCount(1);
    const active = page.getByRole("combobox", { name: /Action page/ }).last();
    await expect(active).toHaveText(/tab26/, { timeout: 30000 });
    await active.click();
    await expect
        .poll(() =>
            calls.some(
                (u) =>
                    u.searchParams.get("exactChoice") === "tab26" &&
                    u.searchParams.get("choiceField") === "pages" &&
                    u.searchParams.get("stepIndex") === "1",
            ),
        )
        .toBe(true);
    await expect(page.getByRole("option", { name: "tab26", exact: true })).toBeEnabled();
    await page.keyboard.press("Escape");
    for (const select of await page.getByRole("combobox", { name: /Network source/ }).all()) {
        await select.click();
        await expect(page.getByRole("option").first()).toBeEnabled();
        await page.keyboard.press("Escape");
    }
    expect(
        calls.some((u) => u.searchParams.get("choiceField") === "responses" && u.searchParams.get("stepIndex") === "1"),
    ).toBe(true);
    expect(
        calls.some((u) => u.searchParams.get("choiceField") === "sources" && u.searchParams.get("stepIndex") === "1"),
    ).toBe(true);
    const id = page.getByRole("textbox", { name: /Step ID/ }).last();
    await id.fill("first-change");
    await expect.poll(() => edits.length).toBe(1);
    const finalEdit = "abcdefghijklmnopqrstuvwx";
    await id.press("ControlOrMeta+A");
    await id.pressSequentially(finalEdit);
    await expect(id).toHaveValue(finalEdit);
    expect(edits).toEqual(["first-change"]);
    release.resolve();
    await expect.poll(() => edits).toEqual(["first-change", finalEdit]);
    await active.click();
    await expect.poll(() => calls.some((u) => u.searchParams.get("revision") === "3")).toBe(true);
    expect(calls.some((u) => u.searchParams.get("revision") === "2")).toBe(false);
});

test("committed creates are closed after StrictMode, workspace A to B to A, and unmount", async ({ page }) => {
    const release = Promise.withResolvers<void>();
    const pending: string[] = [],
        closed: string[] = [],
        queries: string[] = [],
        warnings: string[] = [];
    page.on("console", (message) => {
        if (message.text().includes("cleanup failed")) warnings.push(message.text());
    });
    await page.route("**/api/v1/workspaces/*/table-queries**", async (route) => {
        const req = route.request(),
            path = new URL(req.url()).pathname;
        if (req.method() === "POST") {
            const id = req.postDataJSON().kind + "-" + pending.length;
            const owner = path + "/" + id;
            pending.push(owner);
            await release.promise;
            return route.fulfill({ json: { data: { id, revision: 1, expiresAt: "2099-01-01T00:00:00Z" } } });
        }
        if (req.method() === "DELETE") {
            closed.push(path);
            return route.fulfill({ status: 204 });
        }
        queries.push(path);
        return route.fulfill({
            json: { data: { items: [], page: 1, size: 25, total: 0, totalPages: 0, revision: 1 } },
        });
    });
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?binding-race&receipt");
    await expect.poll(() => pending.length).toBe(4);
    await page.getByRole("button", { name: "Workspace B" }).click();
    await expect.poll(() => pending.length).toBe(6);
    await page.getByRole("button", { name: "Workspace A" }).click();
    await expect.poll(() => pending.length).toBe(8);
    const obsolete = pending.slice(0, 6);
    release.resolve();
    await expect.poll(() => [...closed].sort()).toEqual([...obsolete].sort());
    await expect.poll(() => queries.length).toBeGreaterThan(0);
    expect(queries.every((path) => !obsolete.includes(path))).toBe(true);
    await page.getByRole("button", { name: "Unmount editors" }).click();
    await expect.poll(() => [...closed].sort()).toEqual([...pending].sort());
    expect(warnings).toEqual([]);
});

test("sixty untouched steps issue no choice reads and a slow network default leaves URL editable", async ({ page }) => {
    test.setTimeout(65000);
    const reads: URL[] = [];
    const network = Promise.withResolvers<void>();
    let tabs: string[] = [];
    let revision = 0,
        calls = 0;
    await page.route("**/api/v1/workspaces/bindings/table-queries**", async (route) => {
        const req = route.request(),
            url = new URL(req.url());
        if (req.method() === "DELETE") return route.fulfill({ status: 204 });
        if (req.method() !== "GET") {
            const steps = req.postDataJSON().rows[0].value.steps;
            expect(steps).toHaveLength(60);
            tabs = steps[0].observers.map((o: { pageKey: string }) => o.pageKey);
            return route.fulfill({
                json: { data: { id: "choice", revision: ++revision, expiresAt: "2099-01-01T00:00:00Z" } },
            });
        }
        reads.push(url);
        if (url.searchParams.get("choiceField") === "network") {
            calls++;
            expect(url.searchParams.get("size")).toBe("1");
            if (calls === 1) await network.promise;
            if (calls <= 2)
                return route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "network unavailable" } });
            return route.fulfill({
                json: {
                    data: {
                        items: [{ id: "first", value: "from-backend" }],
                        page: 1,
                        size: 1,
                        total: 1,
                        totalPages: 1,
                        revision,
                    },
                },
            });
        }
        if (url.searchParams.get("choiceField") === "pages" && url.searchParams.get("stepIndex") === "1") {
            const n = Number(url.searchParams.get("page")),
                size = Number(url.searchParams.get("size"));
            const exact = url.searchParams.get("exactChoice");
            const available = exact ? tabs.filter((k) => k === exact) : tabs;
            return route.fulfill({
                json: {
                    data: {
                        items: available.slice((n - 1) * size, n * size).map((k) => ({ id: k, value: k })),
                        page: n,
                        size,
                        total: available.length,
                        totalPages: Math.ceil(available.length / size),
                        revision,
                    },
                },
            });
        }
        return route.fulfill({ json: { data: { items: [], page: 1, size: 25, total: 0, totalPages: 0, revision } } });
    });
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?binding-race&scope&large");
    const steps = page.getByRole("heading", { name: "Steps", exact: true }).locator("..");
    const stepIds = steps.getByRole("textbox", { name: "Step ID", exact: true });
    await expect(stepIds).toHaveCount(25);
    await expect.poll(() => revision).toBeGreaterThan(0);
    expect(reads).toEqual([]);
    await steps.getByRole("searchbox", { name: "Steps", exact: true }).fill("scoped-");
    await expect(stepIds).toHaveCount(2);
    const path = page.locator('input[name="content.document.steps.0.path"]');
    const first = revision;
    await path.fill("/only-related-to-action");
    await expect.poll(() => revision).toBeGreaterThan(first);
    const type = page.getByRole("combobox", { name: /Assertion type/ }).first();
    expect(reads.map((u) => u.searchParams.get("choiceField"))).toEqual([]);
    await type.click();
    await page.getByRole("option", { name: "httpStatus", exact: true }).click();
    await expect.poll(() => reads.filter((u) => u.searchParams.get("choiceField") === "network").length).toBe(1);
    await type.click();
    await page.getByRole("option", { name: "url", exact: true }).click();
    await expect(type).toHaveText(/url/);
    network.resolve();
    await type.click();
    await page.getByRole("option", { name: "httpStatus", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "network unavailable" })).toBeVisible();
    await type.click();
    await page.getByRole("option", { name: "ui", exact: true }).click();
    await expect(type).toHaveText(/ui/);
    await page
        .getByRole("button", { name: /Add .*Extractions/ })
        .nth(1)
        .click();
    await expect(
        page.getByRole("combobox", { name: /Network source/ }).filter({ hasText: "response:from-backend" }),
    ).toBeVisible();
    expect(calls).toBe(3);
    const pages = page.getByRole("combobox", { name: /Action page/ }).nth(1);
    await pages.click();
    await expect(page.getByRole("option", { name: "tab26", exact: true })).toBeEnabled();
    await page.keyboard.press("Escape");
    await page
        .getByRole("navigation", { name: /Action page/ })
        .getByRole("button", { name: "3", exact: true })
        .click();
    await pages.click();
    await expect(page.getByRole("option", { name: "tab59", exact: true })).toBeVisible();
    const pagesRead = reads.filter((u) => u.searchParams.get("choiceField") === "pages");
    expect(pagesRead.some((u) => u.searchParams.get("exactChoice") === "tab26")).toBe(true);
    expect(new Set(pagesRead.map((u) => u.searchParams.get("page")))).toEqual(new Set(["1", "3"]));
    await page.keyboard.press("Escape");
    await steps.getByRole("searchbox", { name: "Steps", exact: true }).fill("extra56");
    await expect(steps.locator('input[name="content.document.steps.58.id"]')).toHaveValue("extra56");
    await expect(steps.locator('input[name="content.document.steps.0.id"]')).toHaveCount(0);
});

for (const kind of ["legacy", "catalog"]) {
    test("paged form keeps input identity and existing row order for " + kind, async ({ page }) => {
        await serveFormPages(page);
        await page.goto("/tests/interaction-fixture.html?review-form=" + kind);
        const section = page
            .locator("section")
            .filter({
                has: page.getByRole("heading", {
                    name: kind === "legacy" ? /Dataset rows|数据行/ : /Elements|页面元素/,
                }),
            })
            .last();
        const keys = section.locator('input[name$=".key"]');
        await expect(keys).toHaveCount(25);
        const secondPage = page.waitForRequest((request) => {
            const url = new URL(request.url());
            return (
                request.method() === "GET" &&
                url.pathname.includes("/table-queries/") &&
                url.searchParams.get("page") === "2"
            );
        });
        if (kind === "legacy") {
            await section.getByRole("button", { name: /Move row 25 down|第 25 行下移/ }).click();
        } else {
            await expect(section.getByRole("button", { name: /Move row|行上移|行下移/ })).toHaveCount(0);
            await section.getByRole("navigation").getByRole("button", { name: "2", exact: true }).click();
        }
        await secondPage;
        const firstKey = kind === "legacy" ? "row_24" : "row_25";
        await expect(keys).toHaveCount(5);
        await expect(keys.first()).toHaveValue(firstKey);
        await keys.first().press("Home");
        await keys.first().pressSequentially("_xyz");
        await expect(keys.first()).toHaveValue("_xyz" + firstKey);
        await expect(keys.first()).toBeFocused();
        const search = section.getByRole("searchbox").first();
        await search.fill("row_29");
        await expect(keys).toHaveCount(1);
        await expect(keys.first()).toHaveValue("row_29");
        await section
            .getByRole("button", { name: /Remove|删除/ })
            .first()
            .click();
        await expect(keys).toHaveCount(0);
        await search.fill("");
        await expect(keys.first()).toHaveValue("row_0");
        await section
            .getByRole("button", { name: /Add |添加/ })
            .last()
            .click();
        await expect(keys).toHaveCount(5);
        await expect(keys.first()).toHaveValue("_xyz" + firstKey);
        await expect(keys.last()).toHaveValue(kind === "legacy" ? /^row_[0-9a-f]{8}$/ : /^element_[0-9a-f]{8}$/);
    });
}
test("audit retains focus and report refresh loads only the selected case page", async ({ page }) => {
    const queries: string[] = [],
        pages: number[] = [];
    let full = 0;
    const report = {
        run: { id: "sample", workspaceId: "bindings", state: "RUNNING", source: "MANUAL", createdAt: "2026" },
        finishedCaseCount: 0,
        statistics: { caseCount: 61, firstPassCount: 0, retryPassCount: 0, infrastructureErrorCount: 0 },
        gateNow: { passed: false, reasons: [] },
        gateAtExecution: { passed: false, reasons: [] },
    };
    await page.route("**/api/v1/workspaces/bindings/**", async (route) => {
        const req = route.request(),
            u = new URL(req.url());
        if (u.pathname.endsWith("/report")) {
            full++;
            return route.abort();
        }
        if (u.pathname.endsWith("/report/header")) return route.fulfill({ json: { data: report } });
        if (u.pathname.endsWith("/events/stream")) {
            expect(req.postDataJSON()).toEqual({ projection: "header" });
            return route.fulfill({
                contentType: "text/event-stream",
                body: "event: header\ndata: " + JSON.stringify(report) + "\n\n",
            });
        }
        const n = Number(u.searchParams.get("page") ?? 1),
            size = Number(u.searchParams.get("size") ?? 25);
        if (u.pathname.endsWith("/audit")) {
            queries.push(u.searchParams.get("q") ?? "");
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        if (u.pathname.endsWith("/report/cases")) pages.push(n);
        return route.fulfill({ json: { data: { items: [], page: n, size, total: 61, totalPages: 3 } } });
    });
    await page.goto("/tests/interaction-fixture.html?review-report");
    const search = page.locator("details input[type=search]");
    await search.pressSequentially("sam", { delay: 40 });
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("sam");
    await expect.poll(() => queries.includes("sam")).toBe(true);
    const nav = page
        .getByRole("navigation")
        .filter({ has: page.getByRole("button", { name: "3", exact: true }) })
        .last();
    await nav.getByRole("button", { name: "3", exact: true }).click();
    await expect.poll(() => pages.filter((n) => n === 3).length).toBeGreaterThan(1);
    expect(full).toBe(0);
});

test("choice blur aborts its outstanding GET after the last shared observer leaves", async ({ page }) => {
    const pending = Promise.withResolvers<void>();
    let creates = 0;
    await page.route("**/api/v1/workspaces/bindings/table-queries**", async (route) => {
        if (route.request().method() === "DELETE") return route.fulfill({ status: 204 });
        if (route.request().method() === "POST")
            return route.fulfill({
                json: { data: { id: "choice-" + ++creates, revision: 1, expiresAt: "2099-01-01T00:00:00Z" } },
            });
        await pending.promise;
        return route
            .fulfill({ json: { data: { items: [], page: 1, size: 25, total: 0, totalPages: 0, revision: 1 } } })
            .catch(() => {});
    });
    await page.addInitScript(() => {
        const reads: AbortSignal[] = [];
        Object.assign(window, { choiceReads: reads });
        const original = window.fetch;
        window.fetch = (input, init) => {
            if (String(input).includes("choiceField=") && init?.signal) reads.push(init.signal);
            return original(input, init);
        };
    });
    await page.goto("/tests/interaction-fixture.html?blur-choice");
    const statuses = () =>
        page.evaluate(() => Reflect.get(window, "choiceReads").map((signal: AbortSignal) => signal.aborted));
    const choice = page.getByRole("combobox", { name: "Parameter" });
    await choice.focus();
    await expect.poll(statuses).toEqual([false]);
    await page.getByRole("button", { name: "Outside" }).focus();
    await expect.poll(statuses).toEqual([true]);
    await choice.focus();
    await expect.poll(statuses).toEqual([true, false]);
    await page.evaluate(() => Reflect.get(window, "choicePeer")(true));
    await page.getByRole("button", { name: "Outside" }).focus();
    await expect(choice).not.toBeFocused();
    expect(await statuses()).toEqual([true, false]);
    await page.evaluate(() => Reflect.get(window, "choicePeer")(false));
    await expect.poll(statuses).toEqual([true, true]);
    pending.resolve();
});

test("seventeen messages keep all thirty-four tables readable under the shared quota", async ({ page }) => {
    const stored = new Map<string, unknown[]>();
    let denied = 0,
        peak = 0,
        issued = 0;
    await page.route("**/workspaces/bindings/table-queries**", async (route) => {
        const req = route.request(),
            url = new URL(req.url()),
            id = url.pathname.split("/").at(-1)!;
        if (req.method() === "POST") {
            if (stored.size >= 32) {
                denied++;
                return route.fulfill({ status: 429, json: { code: "TABLE_QUERY_LIMIT" } });
            }
            const key = randomUUID();
            stored.set(key, req.postDataJSON().rows);
            issued++;
            peak = Math.max(peak, stored.size);
            return route.fulfill({ json: { data: { id: key, revision: 1, expiresAt: "2099-01-01T00:00:00Z" } } });
        }
        if (req.method() === "DELETE") {
            stored.delete(id);
            return route.fulfill({ status: 204 });
        }
        const items = stored.get(id);
        if (!items) return route.fulfill({ status: 404, json: { code: "TABLE_QUERY_NOT_FOUND" } });
        return route.fulfill({ json: { data: { items, page: 1, size: 25, total: 1, totalPages: 1, revision: 1 } } });
    });
    await page.goto("/tests/interaction-fixture.html?many-tables");
    await expect(page.getByRole("cell", { name: /^(first|second)-/ })).toHaveCount(34);
    expect(denied).toBe(0);
    expect(peak).toBeLessThanOrEqual(12);
    expect(issued).toBeGreaterThanOrEqual(34);
    await page.getByRole("button", { name: "Close conversation" }).click();
    await expect.poll(() => stored.size).toBe(0);
});

test("version comparison reads only selected bodies and the selected version file page", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const bodies = new Set<string>(),
        summaries: string[] = [],
        filePages: number[] = [];
    let full = 0;
    await page.route("**/workspaces/bindings/**", async (route) => {
        const u = new URL(route.request().url()),
            send = (data: unknown) => route.fulfill({ json: { data } });
        const headers = Array.from({ length: 4 }, (_, i) => ({
            id: "v" + (i + 1),
            versionNo: i + 1,
            resourceId: "dataset",
            resourceName: "Dataset",
            resourceKey: "dataset",
            kind: "DATASET",
            sha256: String(i + 1).repeat(64),
        }));
        const body = u.pathname.match(/\/versions\/(v[1-4])$/);
        if (body) {
            const entry = headers.find((h) => h.id === body[1])!;
            bodies.add(entry.id);
            return send({
                ...entry,
                content: {
                    kind: "DATASET",
                    document: {
                        schemaVersion: "1.0",
                        columns: { label: "string" },
                        rows: [{ key: "row", values: { label: entry.id } }],
                    },
                },
            });
        }
        if (u.pathname.endsWith("/resource-version-options")) {
            summaries.push(u.searchParams.get("resourceId") ?? "");
            return send({ items: headers, page: 1, size: 25, total: 4, totalPages: 1 });
        }
        if (u.pathname.endsWith("/compiled-source/files")) {
            const n = Number(u.searchParams.get("page") ?? 1);
            filePages.push(n);
            return send({
                descriptorSha256: "f".repeat(64),
                page: n,
                size: 25,
                total: 56,
                totalPages: 3,
                items: [{ path: "case" + n + ".ts", sha256: "a".repeat(64), sizeBytes: 2 }],
            });
        }
        full++;
        return route.abort();
    });
    await page.goto("/tests/interaction-fixture.html?review-versions");
    await expect(page.getByRole("combobox", { name: "Base version" })).toContainText("v4");
    await page.getByRole("combobox", { name: "Compare with" }).click();
    await page.getByRole("option", { name: "v2", exact: true }).click();
    await expect.poll(() => [...bodies].sort()).toEqual(["v2", "v4"]);
    await page
        .getByRole("navigation", { name: "Retained file" })
        .getByRole("button", { name: "3", exact: true })
        .click();
    await expect.poll(() => filePages.includes(3)).toBe(true);
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries.every((id) => id === "dataset")).toBe(true);
    expect(full).toBe(0);
});

test("paging and searching a stable input do not serialize every source row again", async ({ page }) => {
    await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?memo-table");
    const visible = page.getByLabel("Visible rows"),
        count = page.getByLabel("Serialized terms");
    await expect(visible).toContainText("row24");
    const first = await count.textContent();
    expect(Number(first)).toBeGreaterThanOrEqual(75);
    await page.getByRole("navigation", { name: "Memo rows" }).getByRole("button", { name: "3", exact: true }).click();
    await expect(visible).toContainText("row74");
    await page.getByRole("searchbox", { name: "Memo rows" }).fill("row71");
    await expect(visible).toHaveText("row71");
    await expect(count).toHaveText(first!);
});

test("masked sample pages reuse one preview receipt and release it when closed", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    let starts = 0,
        closes = 0;
    const reads: string[] = [];
    const id = randomUUID(),
        expiresAt = "2099-01-01T00:00:00Z";
    await page.route("**/workspaces/bindings/**", async (route) => {
        const req = route.request(),
            url = new URL(req.url()),
            send = (data: unknown) => route.fulfill({ json: { data } });
        if (url.pathname.endsWith("/http-preview")) {
            const body = req.postDataJSON(),
                query = body.samplePage;
            if (!query.id) {
                starts++;
                return send({ rowCount: 12, context: { id, revision: 1, expiresAt } });
            }
            expect(query.id).toBe(id);
            expect(query.revision).toBe(1);
            reads.push(query.q ?? "");
            return send({
                page: 1,
                size: 25,
                total: 10,
                totalPages: 1,
                revision: 1,
                items: Array.from({ length: 10 }, (_, i) => ({ id: String(i), value: { fields: ["label"] } })),
            });
        }
        if (req.method() === "DELETE") {
            if (url.pathname.endsWith("/" + id)) closes++;
            return route.fulfill({ status: 204 });
        }
        if (req.method() === "POST") return send({ id: randomUUID(), revision: 1, expiresAt });
        return send({ page: 1, size: 25, total: 0, totalPages: 0, items: [], revision: 1 });
    });
    await page.goto("/tests/interaction-fixture.html?sample");
    await page.getByRole("button", { name: "Preview mapped rows" }).click();
    const dialog = page.getByRole("dialog", { name: "Operation succeeded" });
    await expect(dialog).toContainText("Mapped rows · 12");
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByRole("listitem").filter({ hasText: "label" })).toHaveCount(10);
    await page.getByRole("searchbox", { name: "Masked preview" }).fill("lab");
    await expect.poll(() => reads.includes("lab")).toBe(true);
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => closes).toBe(1);
    await expect(page.getByRole("searchbox", { name: "Masked preview" })).toHaveCount(0);
    expect(starts).toBe(1);
});

test("wide V1 rows share the declared field page and repair one original row", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
    const { sources, activeRepairs } = await serveFormPages(page);
    await page.goto("/tests/interaction-fixture.html?review-form=wide");
    const keys = page.locator('input[name$=".key"]'),
        heading = page.getByRole("heading", { name: "col_30 (string)", exact: true });
    await expect(keys).toHaveCount(25);
    await expect(page.getByRole("heading", { name: "col_0 (string)", exact: true })).toHaveCount(25);
    await expect(heading).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Odd.字段", exact: true })).toHaveCount(0);
    expect(sources).toHaveLength(0);
    const second = (label: string) =>
        page
            .getByRole("navigation", { name: label, exact: true })
            .getByRole("button", { name: "2", exact: true })
            .click();
    await second("Column types");
    await expect(heading).toHaveCount(25);
    await second("Dataset rows");
    await expect(keys).toHaveCount(5);
    await expect(keys.first()).toHaveValue("row_25");
    await page.getByRole("searchbox", { name: "Column types", exact: true }).fill("col_30");
    await expect(page.getByRole("heading", { name: "col_29 (string)", exact: true })).toHaveCount(0);
    const cell = heading.first().locator(".."),
        input = cell.getByRole("textbox", { name: "col_30", exact: true });
    await input.fill("edited declared");
    async function inspect() {
        await page.getByRole("button", { name: "Inspect saved paths" }).click();
        return JSON.parse(await page.getByRole("status", { name: "Saved paths" }).innerText()) as {
            key: string;
            values: Record<string, unknown>;
        }[];
    }
    let [row, neighbor] = await inspect();
    expect(row?.values.col_30).toBe("edited declared");
    expect(neighbor?.values.col_30).toBe("row-value-26");
    await cell.getByRole("button", { name: "Mark missing" }).click();
    expect((await inspect())[0]?.values).not.toHaveProperty("col_30");
    await cell.getByRole("button", { name: /Set.*col_30/ }).click();
    await cell.getByRole("combobox").click();
    await page.getByRole("option", { name: "null", exact: true }).click();
    expect((await inspect())[0]?.values.col_30).toBeNull();
    await page.getByRole("button", { name: "Undeclared fields", exact: true }).first().click();
    const repair = page.getByRole("searchbox", { name: "Undeclared fields" });
    await expect(page.getByRole("textbox", { name: "extra_0", exact: true })).toHaveCount(1);
    await expect(page.getByRole("textbox", { name: "Odd.字段", exact: true })).toHaveCount(0);
    await expect.poll(activeRepairs).toBe(1);
    const initialRequests = sources.length;
    expect(sources[0]?.declared).toHaveLength(31);
    await second("Undeclared fields");
    const odd = page.getByRole("textbox", { name: "Odd.字段", exact: true });
    await expect(odd).toHaveValue("private-25");
    await repair.fill("Odd.");
    await expect(page.getByRole("textbox", { name: "extra_31", exact: true })).toHaveCount(0);
    await odd.fill("edited private");
    [row, neighbor] = await inspect();
    expect(row?.values["Odd.字段"]).toBe("edited private");
    expect(row?.values).not.toHaveProperty("Odd");
    expect(neighbor?.values["Odd.字段"]).toBe("private-26");
    expect(sources).toHaveLength(initialRequests);
    await odd.locator("xpath=ancestor::section[1]").getByRole("button", { name: "Remove", exact: true }).click();
    await expect(odd).toHaveCount(0);
    expect(Object.hasOwn((await inspect())[0]!.values, "Odd.字段")).toBe(false);
});

for (const [status, code] of [
    [403, "DATASET_CONNECTION_FORBIDDEN"],
    [422, "DATASET_CONNECTION_UNAVAILABLE"],
    [410, "TABLE_QUERY_EXPIRED"],
    [404, "TABLE_QUERY_NOT_FOUND"],
    [409, "STALE_TABLE_QUERY"],
] as const) {
    test("masked sample discards cached rows and count after " + status, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        let revoked = false,
            starts = 0,
            closes = 0,
            reads = 0;
        const first = randomUUID(),
            second = randomUUID(),
            expiresAt = "2099-01-01T00:00:00Z";
        await page.route("**/workspaces/bindings/**", async (route) => {
            const req = route.request(),
                url = new URL(req.url()),
                send = (data: unknown) => route.fulfill({ json: { data } });
            if (url.pathname.endsWith("/http-preview")) {
                const { id } = req.postDataJSON().samplePage;
                if (!id)
                    return send({
                        rowCount: ++starts === 1 ? 12 : 2,
                        context: { id: starts === 1 ? first : second, revision: 1, expiresAt },
                    });
                if (id === first) {
                    reads++;
                    if (revoked) return route.fulfill({ status, json: { code, message: "prior sample unavailable" } });
                }
                return send({
                    items: [{ id: "0", value: { fields: [id === first ? "old masked field" : "fresh field"] } }],
                    size: 25,
                    page: 1,
                    total: 1,
                    totalPages: 1,
                    revision: 1,
                });
            }
            if (req.method() === "DELETE") {
                if (url.pathname.endsWith("/" + first)) closes++;
                return route.fulfill({ status: 204 });
            }
            if (req.method() === "POST") return send({ id: randomUUID(), revision: 1, expiresAt });
            return send({ page: 1, size: 25, total: 0, totalPages: 0, items: [], revision: 1 });
        });
        await page.goto("/tests/interaction-fixture.html?sample");
        const preview = page.getByRole("button", { name: "Preview mapped rows" });
        const dismiss = () =>
            page
                .getByRole("dialog", { name: "Operation succeeded" })
                .getByRole("button", { name: "Close", exact: true })
                .click();
        await preview.click();
        if (status !== 403) await dismiss();
        else await expect(page.getByRole("dialog", { name: "Operation succeeded" })).toContainText("Mapped rows · 12");
        await expect(page.getByText("old masked field", { exact: true })).toBeAttached();
        await expect(page.getByText("Mapped rows · 12", { exact: true }).last()).toBeVisible();
        const previousReads = reads;
        revoked = true;
        await page.evaluate(() => Reflect.get(window, "refocusSample")());
        await expect(page.getByRole("alert").filter({ hasText: "prior sample unavailable" })).toBeVisible();
        await expect(page.getByText("old masked field", { exact: true })).toHaveCount(0);
        await expect(page.getByText("Mapped rows · 12", { exact: true })).toHaveCount(0);
        await expect.poll(() => closes).toBe(1);
        expect([starts, reads]).toEqual([1, previousReads + 1]);
        await preview.click();
        await dismiss();
        await expect(page.getByText("fresh field", { exact: true })).toBeVisible();
        expect([starts, closes]).toEqual([2, 1]);
    });
}
test.describe("element catalog upgrade", () => {
    test.use({ actionTimeout: 15000 });
    test.describe.configure({ timeout: 90000 });
    test("catalog revocation removes cached rows and closes creation", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        let status = 200;
        let reads = 0;
        await page.route("**/api/v1/**", async (route) => {
            reads++;
            await route.fulfill({
                status,
                json:
                    status === 200
                        ? {
                              data: {
                                  items: [
                                      {
                                          id: "catalog",
                                          key: "secret",
                                          name: "Private catalog",
                                          kind: "ELEMENT_CATALOG",
                                          status: "DRAFT",
                                      },
                                  ],
                                  total: 1,
                                  totalPages: 1,
                                  page: 1,
                                  size: 25,
                              },
                          }
                        : { code: status === 403 ? "FORBIDDEN" : "UNAVAILABLE", message: "Read rejected" },
            });
        });
        const firstResponse = page.waitForResponse((response) => response.url().includes("/resources?"));
        await page.goto("/tests/interaction-fixture.html?resource-directory&element-catalog");
        await firstResponse;
        await expect(page.getByText("Private catalog", { exact: true })).toBeVisible();
        status = 503;
        const previousReads = reads;
        await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        await expect.poll(() => reads).toBeGreaterThan(previousReads);
        await expect(page.getByRole("alert")).toContainText("UNAVAILABLE");
        await expect(page.getByText("Private catalog", { exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
        await page.getByRole("button", { name: "New element catalog" }).click();
        await expect(page.getByRole("dialog", { name: "New element catalog" })).toBeVisible();
        status = 403;
        await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        await expect(page.getByRole("alert", { includeHidden: true })).toContainText("FORBIDDEN");
        await expect(page.getByText("Private catalog", { exact: true })).toHaveCount(0);
        await expect(page.getByText("Showing 0 to 0 of 0 entries", { exact: true })).toBeVisible();
        await expect(page.getByRole("dialog", { name: "New element catalog" })).toHaveCount(0);
        await expect(page.getByRole("button", { name: "New element catalog" })).toBeDisabled();
        await expect(page.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
    });

    test("known catalog denial cannot revive a previously cached detail", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        const ws = "00000000-0000-4000-8000-000000000001";
        const id = "00000000-0000-4000-8000-000000000002";
        const base = `/api/v1/workspaces/${ws}`;
        const user = { id: "owner", email: "owner@example.test", displayName: "Owner", systemAdmin: false };
        const workspace = { id: ws, key: "catalog", name: "Catalog workspace", role: "OWNER", archived: false };
        const resource = {
            id,
            workspaceId: ws,
            key: "secret",
            name: "Private catalog",
            kind: "ELEMENT_CATALOG",
            status: "DRAFT",
            latestVersionId: null,
        };
        const content = {
            kind: "ELEMENT_CATALOG",
            document: {
                schemaVersion: "1.0",
                elements: [{ key: "submit", locator: { by: "css", value: "button.private" } }],
            },
        };
        const responses: Record<string, unknown> = {
            "/api/v1/setup": { initialized: true },
            "/api/v1/auth/session": { user, csrfToken: "fixture" },
            "/api/v1/account": user,
            "/api/v1/workspaces": { items: [workspace], page: 1, size: 25, total: 1, totalPages: 1 },
            "/api/v1/notifications": { items: [], unreadCount: 0 },
            [base]: workspace,
        };
        let denied = false;
        let holdHeader = false;
        let heldHeaders = 0;
        let draftReads = 0;
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        await page.route("**/api/v1/**", async (route) => {
            const path = new URL(route.request().url()).pathname;
            const reply = (data: unknown) => route.fulfill({ json: { data } });
            const forbidden = () =>
                route.fulfill({ status: 403, json: { code: "FORBIDDEN", message: "Read rejected" } });
            if (path in responses) return reply(responses[path]);
            if (path === base + "/resources")
                return denied
                    ? forbidden()
                    : reply({
                          items: [resource],
                          page: 1,
                          size: 25,
                          total: 1,
                          totalPages: 1,
                      });
            if (path === `${base}/resources/${id}`) {
                if (holdHeader) {
                    heldHeaders++;
                    await held;
                }
                return denied ? forbidden() : reply(resource);
            }
            if (path.endsWith("/draft")) {
                draftReads++;
                return denied ? forbidden() : reply({ revision: 1, documentHash: "a".repeat(64), content });
            }
            if (path.endsWith("/versions") || path.endsWith("/dependents"))
                return reply({ items: [], page: 1, size: 25, total: 0, totalPages: 0 });
            return route.abort();
        });
        const detail = `/resources/element-catalogs/${id}?workspaceId=${ws}`;
        await serveFormPages(page);
        await page.goto(detail);
        await expect(page.getByRole("textbox", { name: "CSS", exact: true })).toHaveValue("button.private");
        await page
            .getByRole("navigation", { name: "Breadcrumb" })
            .getByRole("link", { name: "Element catalogs", exact: true })
            .click();
        await expect(page.getByRole("cell", { name: "Private catalog", exact: true })).toBeVisible();
        denied = true;
        await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        await expect(page.getByRole("alert")).toContainText("FORBIDDEN");
        const previousDraftReads = draftReads;
        holdHeader = true;
        await page.evaluate((url) => {
            history.pushState({}, "", url);
            dispatchEvent(new PopStateEvent("popstate"));
        }, detail);
        try {
            await expect.poll(() => heldHeaders).toBeGreaterThan(0);
            await expect(page.getByRole("heading", { name: "Private catalog", exact: true })).toHaveCount(0);
            await expect(page.getByRole("textbox", { name: "CSS", exact: true })).toHaveCount(0);
            expect(draftReads).toBe(previousDraftReads);
        } finally {
            release();
        }
        await expect(page.getByRole("alert")).toContainText("FORBIDDEN");
        await expect(page.getByRole("button", { name: "Save draft", exact: true })).toHaveCount(0);
    });

    test("catalog falls back to the last available page after matching rows shrink", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        let total = 26;
        const requests: number[] = [];
        await page.route("**/api/v1/**", async (route) => {
            const number = Number(new URL(route.request().url()).searchParams.get("page"));
            requests.push(number);
            await route.fulfill({
                json: {
                    data: {
                        page: number,
                        size: 25,
                        total,
                        totalPages: Math.ceil(total / 25),
                        items:
                            number === 1 || total === 26
                                ? [
                                      {
                                          id: "catalog",
                                          key: "key",
                                          name: `Page ${number} catalog`,
                                          kind: "ELEMENT_CATALOG",
                                          status: "DRAFT",
                                      },
                                  ]
                                : [],
                    },
                },
            });
        });
        await page.goto("/tests/interaction-fixture.html?resource-directory&element-catalog");
        await page.getByRole("button", { name: "2", exact: true }).click();
        await expect(page.getByText("Page 2 catalog", { exact: true })).toBeVisible();
        total = 1;
        await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
        await expect(page.getByText("Page 1 catalog", { exact: true })).toBeVisible();
        expect(requests.slice(-2)).toEqual([2, 1]);
        await expect(page.getByRole("button", { name: "Previous", exact: true })).toBeDisabled();
        await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
    });

    for (const field of ["name", "search"] as const) {
        test(`catalog accepts 160 Unicode characters in ${field}`, async ({ page }) => {
            await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
            const value = "😀".repeat(160);
            let expectedName = value;
            let writes = 0;
            const queries: string[] = [];
            await page.route("**/api/v1/**", async (route) => {
                if (route.request().method() === "POST") {
                    writes++;
                    expect(route.request().postDataJSON().name).toBe(expectedName);
                    return route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Existing key" } });
                }
                queries.push(new URL(route.request().url()).searchParams.get("q") ?? "");
                return route.fulfill({ json: { data: { items: [], page: 1, size: 25, total: 0, totalPages: 0 } } });
            });
            const firstResponse = page.waitForResponse((response) => response.url().includes("/resources?"));
            await page.goto("/tests/interaction-fixture.html?resource-directory&element-catalog");
            await firstResponse;
            if (field === "search") {
                await page.getByRole("searchbox").fill(value);
                await expect(page.getByRole("searchbox")).toHaveValue(value);
                await expect.poll(() => queries.at(-1)).toBe(value);
                for (const text of ["😀".repeat(255), "a".repeat(255)]) {
                    await page.getByRole("searchbox").fill(text);
                    const limited = Array.from(text).slice(0, 254).join("");
                    await expect(page.getByRole("searchbox")).toHaveValue(limited);
                    await expect.poll(() => queries.at(-1)).toBe(limited);
                }
            } else {
                await page.getByRole("button", { name: "New element catalog" }).click();
                const form = page.getByRole("dialog", { name: "New element catalog" });
                await form.getByRole("textbox", { name: "Name", exact: true }).fill(value);
                await form.getByRole("textbox", { name: "Key", exact: true }).fill("unicode");
                await form.getByRole("button", { name: "Create resource", exact: true }).click();
                await expect.poll(() => writes).toBe(1);
                await expect(page.getByRole("dialog").last()).toContainText("CONFLICT");
                await page.getByRole("dialog").last().getByRole("button", { name: "OK", exact: true }).click();
                expectedName = "a".repeat(160);
                await form.getByRole("textbox", { name: "Name", exact: true }).fill(expectedName);
                await form.getByRole("button", { name: "Create resource", exact: true }).click();
                await expect.poll(() => writes).toBe(2);
                await page.getByRole("dialog").last().getByRole("button", { name: "OK", exact: true }).click();
                for (const invalid of [value + "😀", "a".repeat(161)]) {
                    await form.getByRole("textbox", { name: "Name", exact: true }).fill(invalid);
                    await form.getByRole("button", { name: "Create resource", exact: true }).click();
                    await expect(page.getByRole("dialog").last()).toContainText(
                        "Enter a name of up to 160 characters.",
                    );
                    expect(writes).toBe(2);
                    await page.getByRole("dialog").last().getByRole("button", { name: "OK", exact: true }).click();
                    await expect(form.getByRole("textbox", { name: "Name", exact: true })).toHaveValue(invalid);
                }
            }
        });
    }

    test("catalog cancels superseded searches and exports only the current server page", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        let slowReads = 0;
        const cancelled: string[] = [];
        page.on("requestfailed", (request) => cancelled.push(new URL(request.url()).searchParams.get("q") ?? ""));
        await page.route("**/api/v1/**", async (route) => {
            const params = new URL(route.request().url()).searchParams;
            const search = params.get("q");
            const number = Number(params.get("page"));
            if (search === "slow") {
                slowReads++;
                await held;
            }
            await route.fulfill({
                json: {
                    data: {
                        page: number,
                        size: 25,
                        total: 26,
                        totalPages: 2,
                        items: [
                            {
                                id: `catalog-${number}`,
                                key: `key-${number}`,
                                name: search === "slow" ? "Stale catalog" : `=Current, "page ${number}"`,
                                kind: "ELEMENT_CATALOG",
                                status: "DRAFT",
                                workspaceId: "hidden-workspace",
                            },
                        ],
                    },
                },
            });
        });
        const firstResponse = page.waitForResponse((response) => response.url().includes("/resources?"));
        await page.goto("/tests/interaction-fixture.html?resource-directory&element-catalog");
        await firstResponse;
        const search = page.getByRole("searchbox");
        await search.fill("slow");
        await expect.poll(() => slowReads).toBe(1);
        await expect(page.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
        try {
            await search.fill("current");
            await expect(page.getByRole("cell", { name: '=Current, "page 1"', exact: true })).toBeVisible();
            await expect.poll(() => cancelled.includes("slow")).toBe(true);
        } finally {
            release();
        }
        await page.getByRole("button", { name: "2", exact: true }).click();
        await expect(page.getByRole("cell", { name: '=Current, "page 2"', exact: true })).toBeVisible();
        await expect(page.getByText("Stale catalog", { exact: true })).toHaveCount(0);
        const downloaded = page.waitForEvent("download");
        await page.getByRole("button", { name: "Download", exact: true }).click();
        const path = await (await downloaded).path();
        if (!path) throw new Error("Expected a CSV download path");
        expect(await readFile(path, "utf8")).toBe(
            '\uFEFF"Name","Key","Kind","Status"\r\n"\'=Current, ""page 2""","key-2","Element catalog","Draft"\r\n',
        );
    });

    test("element catalog supports seven locators without sequence controls", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        await serveFormPages(page);
        await page.goto("/tests/interaction-fixture.html?catalog-form");
        await expect(page.getByRole("button", { name: /Move row/ })).toHaveCount(0);
        const locator = page.getByRole("combobox", { name: "Locator" });
        await locator.click();
        await expect(page.getByRole("option")).toHaveCount(7);
        await page.getByRole("option", { name: "Role", exact: true }).click();
        const exact = page.getByRole("checkbox", { name: "Exact", exact: true });
        await expect(exact).toBeDisabled();
        await expect(exact).toHaveAccessibleDescription("Exact matching applies when an accessible name is provided.");
        await page.getByRole("textbox", { name: "Accessible name", exact: true }).fill("Save");
        await expect(exact).toBeEnabled();
        await page.getByRole("combobox", { name: "ARIA role" }).click();
        await page.getByRole("option", { name: "button — Button", exact: true }).click();
        await locator.click();
        await page.getByRole("option", { name: "Text", exact: true }).click();
        await expect(page.getByRole("checkbox", { name: "Exact" })).toBeChecked();
        await page.getByRole("textbox", { name: "Text" }).fill("Save");
        await expect(page.getByLabel("Catalog JSON")).toContainText('"by":"text","value":"Save","exact":true');
    });

    for (const language of ["en", "zh"] as const) {
        test(`catalog exposes all roles and preserves invalid legacy values in ${language}`, async ({ page }) => {
            await page.addInitScript((language) => localStorage.setItem("veriq.language", language), language);
            await serveFormPages(page);
            await page.goto("/tests/interaction-fixture.html?catalog-form&legacy-role");
            const roles = page.getByRole("combobox", { name: "ARIA role", exact: true });
            await expect(roles).toContainText("legacy-role");
            await expect(
                page.getByRole("textbox", {
                    name: language === "en" ? "Parent scope" : "父作用域 key",
                    exact: true,
                }),
            ).not.toHaveAttribute("aria-required", "true");
            await expect(
                page.getByRole("textbox", {
                    name: language === "en" ? "Record key" : "记录 key",
                    exact: true,
                }),
            ).not.toHaveAttribute("aria-required", "true");
            await roles.click();
            await expect(page.getByRole("option")).toHaveCount(83);
            await expect(page.getByRole("option", { name: /legacy-role/ })).toBeDisabled();
            await expect(
                page.getByRole("option", {
                    name: language === "en" ? "button — Button" : "button — 按钮",
                    exact: true,
                }),
            ).toBeAttached();
            await page
                .getByRole("option", {
                    name: language === "en" ? "treeitem — Tree item" : "treeitem — 树节点",
                    exact: true,
                })
                .click();
            await expect(roles).toContainText("treeitem");
            await expect(page.getByLabel("Catalog JSON")).toContainText('"role":"treeitem"');
            await expect(page.getByLabel("Catalog JSON")).not.toContainText("legacy-role");
            await page
                .getByRole("button", { name: language === "en" ? "Add Elements" : "添加 页面元素", exact: true })
                .click();
            await expect(
                page.getByRole("combobox", { name: language === "en" ? "Locator" : "定位方式", exact: true }),
            ).toHaveCount(2);
            await expect(page.getByRole("button", { name: /Move row|Drag to reorder|上移|下移|拖动排序/ })).toHaveCount(
                0,
            );
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        });
    }

    test("element catalog queries pages on the server and validates creation in feedback", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        const queries: URLSearchParams[] = [];
        await page.route("**/api/v1/**", async (route) => {
            const url = new URL(route.request().url());
            queries.push(url.searchParams);
            await route.fulfill({
                json: {
                    code: "OK",
                    data: {
                        items: [
                            {
                                id: "catalog",
                                key: "checkout",
                                name: "Checkout catalog",
                                kind: "ELEMENT_CATALOG",
                                status: "DRAFT",
                            },
                        ],
                        total: 26,
                        totalPages: Math.ceil(26 / Number(url.searchParams.get("size"))),
                        page: Number(url.searchParams.get("page")),
                        size: Number(url.searchParams.get("size")),
                    },
                },
            });
        });
        await page.goto("/tests/interaction-fixture.html?resource-directory&element-catalog");
        await page.getByRole("searchbox").fill("checkout");
        await expect.poll(() => queries.at(-1)?.get("q")).toBe("checkout");
        expect(queries.at(-1)?.get("page")).toBe("1");
        expect(queries.at(-1)?.get("size")).toBe("25");
        expect(queries.at(-1)?.get("kind")).toBe("ELEMENT_CATALOG");
        await page.getByRole("button", { name: "2", exact: true }).click();
        await expect.poll(() => queries.at(-1)?.get("page")).toBe("2");
        await page.getByRole("button", { name: "Filter", exact: true }).press("Enter");
        await page.getByRole("menuitem", { name: "Status", exact: true }).press("ArrowRight");
        await page.getByRole("menuitemradio", { name: "Published", exact: true }).click();
        await expect.poll(() => queries.at(-1)?.get("status")).toBe("PUBLISHED");
        expect(queries.at(-1)?.get("page")).toBe("1");
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await page.getByRole("combobox", { name: "Rows per page" }).click();
        await page.getByRole("option", { name: "20", exact: true }).click();
        await expect.poll(() => queries.at(-1)?.get("size")).toBe("20");
        await page.getByRole("button", { name: "See all", exact: true }).click();
        await expect.poll(() => queries.at(-1)?.get("q")).toBeNull();
        expect(queries.at(-1)?.get("status")).toBeNull();
        expect(queries.at(-1)?.get("size")).toBe("20");
        expect(queries.every((query) => !query.has("cursor") && !query.has("limit"))).toBe(true);
        await page.getByRole("button", { name: "New element catalog" }).click();
        const dialog = page.getByRole("dialog", { name: "New element catalog" });
        await expect(dialog.getByRole("textbox")).toHaveCount(2);
        await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Checkout");
        await dialog.getByRole("button", { name: "Create resource", exact: true }).click();
        await expect(page.getByRole("dialog").last()).toContainText("Resource key");
        await page.getByRole("dialog").last().getByRole("button").last().click();
        await expect(dialog.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("Checkout");
    });

    test("standalone catalog retains edits and uses one dialog for save compile and publish", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        const ws = "00000000-0000-4000-8000-000000000001";
        const id = "00000000-0000-4000-8000-000000000002";
        const base = `/api/v1/workspaces/${ws}`;
        const resourcePath = `${base}/resources/${id}`;
        const user = { id: "owner", email: "owner@example.test", displayName: "Owner", systemAdmin: false };
        const workspace = { id: ws, key: "catalog", name: "Catalog workspace", role: "OWNER", archived: false };
        const resource = {
            id,
            workspaceId: ws,
            key: "catalog",
            name: "Catalog",
            kind: "ELEMENT_CATALOG",
            status: "DRAFT",
            latestVersionId: null,
        };
        const content = {
            kind: "ELEMENT_CATALOG",
            document: {
                schemaVersion: "1.0",
                elements: [{ key: "submit", locator: { by: "css", value: "button.submit" } }],
            },
        };
        const revision = { resourceId: id, revision: 1, documentHash: "a".repeat(64), content };
        const proof = {
            id: "receipt",
            workspaceId: ws,
            resourceId: id,
            jobId: "job",
            revision: 1,
            sourceHash: "b".repeat(64),
            engineVersion: "engine",
        };
        const responses: Record<string, unknown> = {
            "/api/v1/setup": { initialized: true },
            "/api/v1/auth/session": { user, csrfToken: "fixture" },
            "/api/v1/account": user,
            "/api/v1/workspaces": { items: [workspace], page: 1, size: 25, total: 1, totalPages: 1 },
            "/api/v1/notifications": { items: [], unreadCount: 0 },
            [base]: workspace,
            [resourcePath]: resource,
            [resourcePath + "/draft"]: revision,
            [base + "/jobs/job"]: { id: "job", state: "FINISHED", outcome: "PASSED" },
            [base + "/jobs/job/validation-receipt"]: proof,
        };
        const releases: (() => void)[] = [];
        const holds = Array.from({ length: 3 }, () => new Promise<void>((resolve) => releases.push(resolve)));
        const calls = [0, 0, 0];
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.route("**/api/v1/**", async (route) => {
            const path = new URL(route.request().url()).pathname;
            const method = route.request().method();
            const reply = (data: unknown) => route.fulfill({ json: { data } });
            if (path === resourcePath + "/draft" && method === "PUT") {
                calls[0]++;
                expect(route.request().postDataJSON().content.document.elements[0].locator.value).toBe("button.edited");
                await holds[0];
                return route.fulfill({ status: 503, json: { code: "SAVE_REJECTED", message: "Save failed" } });
            }
            if (path === resourcePath + "/validation-preview") {
                calls[1]++;
                await holds[1];
                return reply({
                    revision: 1,
                    documentHash: revision.documentHash,
                    sourceHash: proof.sourceHash,
                    engineVersion: proof.engineVersion,
                });
            }
            if (path === resourcePath + "/validate") return reply({ id: "job", state: "QUEUED" });
            if (path === resourcePath + "/publish") {
                calls[2]++;
                expect(route.request().postDataJSON()).toEqual({ revision: 1, validationReceiptId: "receipt" });
                await holds[2];
                return route.fulfill({ status: 503, json: { code: "PUBLISH_REJECTED", message: "Publish failed" } });
            }
            if (path in responses) return reply(responses[path]);
            if (path.endsWith("/versions") || path.endsWith("/dependents"))
                return reply({ items: [], page: 1, size: 25, total: 0, totalPages: 0 });
            return route.abort();
        });
        await serveFormPages(page);
        await page.goto(`/resources/element-catalogs/${id}?workspaceId=${ws}`);
        const css = page.getByRole("textbox", { name: "CSS", exact: true });
        await expect(css).toHaveValue("button.submit");
        await css.fill("");
        await page.getByRole("button", { name: "Save draft", exact: true }).click();
        const feedback = page.getByRole("dialog");
        await expect(feedback).toContainText("Correct validation issues");
        expect(calls[0]).toBe(0);
        await feedback.getByRole("button", { name: "OK", exact: true }).click();
        await expect(css).toHaveValue("");
        await css.fill("button.edited");
        await page.getByRole("button", { name: "Save draft", exact: true }).click();
        await expect(feedback).toHaveAttribute("data-result", "pending");
        await expect(feedback).toContainText("Saving draft");
        const saveDialog = await feedback.elementHandle();
        await expect.poll(() => calls[0]).toBe(1);
        releases[0]();
        await expect(feedback).toHaveAttribute("data-result", "failure");
        await expect(feedback).toContainText("SAVE_REJECTED");
        expect(await saveDialog?.evaluate((node) => node.isConnected)).toBe(true);
        await feedback.getByRole("button", { name: "OK", exact: true }).click();
        await expect(css).toHaveValue("button.edited");
        await css.fill("button.submit");
        await page.getByRole("button", { name: "Compile and validate", exact: true }).click();
        await expect(feedback).toHaveAttribute("data-result", "pending");
        await expect(feedback).toContainText("Submitting compilation");
        const compileDialog = await feedback.elementHandle();
        await expect.poll(() => calls[1]).toBe(1);
        releases[1]();
        await expect(feedback).toHaveAttribute("data-result", "success");
        expect(await compileDialog?.evaluate((node) => node.isConnected)).toBe(true);
        await feedback.getByRole("button", { name: "OK", exact: true }).click();
        await page.getByRole("button", { name: "Publish version", exact: true }).click();
        await expect(feedback).toHaveAttribute("data-result", "pending");
        await expect(feedback).toContainText("Publishing version");
        const publishDialog = await feedback.elementHandle();
        await expect.poll(() => calls[2]).toBe(1);
        releases[2]();
        await expect(feedback).toHaveAttribute("data-result", "failure");
        await expect(feedback).toContainText("PUBLISH_REJECTED");
        expect(await publishDialog?.evaluate((node) => node.isConnected)).toBe(true);
        await feedback.getByRole("button", { name: "OK", exact: true }).click();
        await expect(css).toHaveValue("button.submit");
        expect(calls).toEqual([1, 1, 1]);
        expect(errors).toEqual([]);
    });

    test("catalog breadcrumb restores search status size and page after a detail refresh", async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
        const ws = "00000000-0000-4000-8000-000000000001";
        const base = `/api/v1/workspaces/${ws}`;
        const user = { id: "owner", email: "owner@example.test", displayName: "Owner", systemAdmin: false };
        const workspace = { id: ws, key: "catalog", name: "Catalog workspace", role: "OWNER", archived: false };
        const resources = Array.from({ length: 12 }, (_, index) => ({
            id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, "0")}`,
            workspaceId: ws,
            key: `catalog-${String(index + 1).padStart(2, "0")}`,
            name: `Catalog ${index + 1}`,
            kind: "ELEMENT_CATALOG",
            status: "DRAFT",
            latestVersionId: null,
        }));
        const content = {
            kind: "ELEMENT_CATALOG",
            document: {
                schemaVersion: "1.0",
                elements: [{ key: "submit", locator: { by: "css", value: "button.submit" } }],
            },
        };
        const responses: Record<string, unknown> = {
            "/api/v1/setup": { initialized: true },
            "/api/v1/auth/session": { user, csrfToken: "fixture" },
            "/api/v1/account": user,
            "/api/v1/workspaces": { items: [workspace], page: 1, size: 25, total: 1, totalPages: 1 },
            "/api/v1/notifications": { items: [], unreadCount: 0 },
            [base]: workspace,
        };
        const queries: URLSearchParams[] = [];
        await page.route("**/api/v1/**", async (route) => {
            const url = new URL(route.request().url());
            const path = url.pathname;
            const reply = (data: unknown) => route.fulfill({ json: { data } });
            if (path in responses) return reply(responses[path]);
            if (path === base + "/resources") {
                queries.push(url.searchParams);
                const number = Number(url.searchParams.get("page"));
                const size = Number(url.searchParams.get("size"));
                return reply({
                    page: number,
                    size,
                    total: resources.length,
                    totalPages: Math.ceil(resources.length / size),
                    items: resources.slice((number - 1) * size, number * size),
                });
            }
            const resource = resources.find((item) => path === `${base}/resources/${item.id}`);
            if (resource) return reply(resource);
            if (path.endsWith("/draft")) return reply({ revision: 1, documentHash: "a".repeat(64), content });
            if (path.endsWith("/versions") || path.endsWith("/dependents"))
                return reply({ items: [], page: 1, size: 25, total: 0, totalPages: 0 });
            return route.abort();
        });
        await serveFormPages(page);
        await page.goto("/resources/element-catalogs");
        const search = page.getByRole("searchbox", { name: "Search name or key", exact: true });
        await search.fill("Catalog");
        await page.getByRole("button", { name: "Filter", exact: true }).click();
        await page.getByRole("menuitem", { name: "Status", exact: true }).press("ArrowRight");
        await page.getByRole("menuitemradio", { name: "Draft", exact: true }).click();
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await page.getByRole("combobox", { name: "Rows per page" }).click();
        await page.getByRole("option", { name: "5", exact: true }).click();
        await page.getByRole("button", { name: "2", exact: true }).click();
        await page.getByRole("link", { name: "Details for Catalog 6 (catalog-06)", exact: true }).click();
        await expect(page.getByRole("heading", { name: "Catalog 6", exact: true })).toBeVisible();
        await page.reload();
        await expect(page.getByRole("textbox", { name: "CSS", exact: true })).toHaveValue("button.submit");
        await page
            .getByRole("navigation", { name: "Breadcrumb" })
            .getByRole("link", { name: "Element catalogs", exact: true })
            .click();
        await expect(page).toHaveURL(/\/resources\/element-catalogs$/);
        await expect(page.getByRole("searchbox", { name: "Search name or key", exact: true })).toHaveValue("Catalog");
        await expect(page.getByRole("combobox", { name: "Rows per page" })).toHaveText("5▾");
        await expect(page.getByRole("button", { name: "2", exact: true })).toHaveAttribute("aria-current", "page");
        await expect(page.getByRole("cell", { name: "Catalog 6", exact: true })).toBeVisible();
        await expect(page.getByRole("cell", { name: "Catalog 1", exact: true })).toHaveCount(0);
        const restoredQuery = queries.at(-1);
        if (!restoredQuery) throw new Error("Expected a restored catalog page request");
        expect(Object.fromEntries(restoredQuery)).toMatchObject({
            page: "2",
            size: "5",
            q: "Catalog",
            status: "DRAFT",
        });
    });

    for (const language of ["en", "zh"] as const) {
        test(`element catalog creates a standalone page and refreshes in ${language}`, async ({ page }) => {
            await page.setViewportSize({ width: 1280, height: 800 });
            await page.addInitScript((language) => localStorage.setItem("veriq.language", language), language);
            const ws = "00000000-0000-4000-8000-000000000001";
            const id = "00000000-0000-4000-8000-000000000002";
            const base = `/api/v1/workspaces/${ws}`;
            const stamp = "2026-01-01T00:00:00Z";
            const user = {
                id: "00000000-0000-4000-8000-000000000003",
                username: "owner",
                email: "owner@example.test",
                displayName: "Owner",
                systemRole: "USER",
                status: "ACTIVE",
                createdAt: stamp,
            };
            const workspace = {
                id: ws,
                name: "Catalog workspace",
                key: "catalog-workspace",
                role: "OWNER",
                archived: false,
                createdAt: stamp,
            };
            const content = {
                kind: "ELEMENT_CATALOG",
                document: {
                    schemaVersion: "1.0",
                    elements: [{ key: "submit", locator: { by: "css", value: "button.submit" } }],
                },
            };
            const resource = {
                id,
                workspaceId: ws,
                key: "checkout.catalog",
                name: "Checkout catalog",
                kind: "ELEMENT_CATALOG",
                status: "DRAFT",
                createdAt: stamp,
                updatedAt: stamp,
                latestVersionId: null,
            };
            const responses: Record<string, unknown> = {
                "/api/v1/setup": { initialized: true },
                "/api/v1/auth/session": { user, csrfToken: "fixture" },
                "/api/v1/account": user,
                "/api/v1/workspaces": { items: [workspace], page: 1, size: 25, total: 1, totalPages: 1 },
                [base]: workspace,
                "/api/v1/notifications": { items: [], unreadCount: 0 },
                [base + "/resources/" + id]: resource,
                [base + "/resources/" + id + "/draft"]: {
                    resourceId: id,
                    revision: 1,
                    documentHash: "a".repeat(64),
                    content,
                    updatedAt: stamp,
                },
            };
            const draftWrites: unknown[] = [];
            let created = false;
            let fail = true;
            let writes = 0;
            const draftReads: string[] = [];
            await page.route("**/api/v1/**", async (route) => {
                const request = route.request();
                const url = new URL(request.url());
                const path = url.pathname;
                const reply = (data: unknown) => route.fulfill({ json: { data } });
                if (path === base + "/resources") {
                    if (request.method() === "POST") {
                        writes++;
                        expect(request.postDataJSON()).toMatchObject({
                            kind: "ELEMENT_CATALOG",
                            key: resource.key,
                            name: resource.name,
                        });
                        if (fail)
                            return route.fulfill({
                                status: 409,
                                json: { code: "CONFLICT", message: "Catalog key already exists" },
                            });
                        created = true;
                        return reply(resource);
                    }
                    return reply({
                        items: created ? [resource] : [],
                        total: created ? 1 : 0,
                        totalPages: created ? 1 : 0,
                        page: 1,
                        size: 25,
                    });
                }
                if (path.endsWith("/draft") && route.request().method() === "PUT") {
                    const next = route.request().postDataJSON().content;
                    draftWrites.push(next);
                    responses[path] = {
                        resourceId: id,
                        revision: 2,
                        documentHash: "b".repeat(64),
                        content: next,
                        updatedAt: stamp,
                    };
                    return reply(responses[path]);
                }
                if (path.endsWith("/draft")) draftReads.push(path);
                if (path in responses) return reply(responses[path]);
                if (path.endsWith("/versions") || path.endsWith("/dependents"))
                    return reply({ items: [], page: 1, size: 25, total: 0, totalPages: 0 });
                return route.abort();
            });
            await serveFormPages(page);
            await page.goto("/resources/element-catalogs");
            await page
                .getByRole("button", { name: language === "en" ? "New element catalog" : "新建元素目录" })
                .click();
            const creation = page.getByRole("dialog", {
                name: language === "en" ? "New element catalog" : "新建元素目录",
            });
            await creation
                .getByRole("textbox", { name: language === "en" ? "Name" : "名称", exact: true })
                .fill(resource.name);
            await creation
                .getByRole("textbox", { name: language === "en" ? "Key" : "标识", exact: true })
                .fill(resource.key);
            await creation
                .getByRole("button", { name: language === "en" ? "Create resource" : "创建资源", exact: true })
                .click();
            const feedback = page.getByRole("dialog").last();
            await expect(feedback).toContainText("CONFLICT");
            await feedback.getByRole("button").last().click();
            await expect(
                creation.getByRole("textbox", { name: language === "en" ? "Name" : "名称", exact: true }),
            ).toHaveValue(resource.name);
            fail = false;
            await creation
                .getByRole("button", { name: language === "en" ? "Create resource" : "创建资源", exact: true })
                .click();
            await expect(page.getByRole("dialog").last()).toContainText(
                language === "en" ? "Resource created" : "资源已创建",
            );
            await page.getByRole("dialog").last().getByRole("button").last().click();
            await expect(page).toHaveURL(`/resources/element-catalogs/${id}?workspaceId=${ws}`);
            await expect(page.getByRole("heading", { name: resource.name, level: 1 })).toBeVisible();
            await expect(page.getByRole("dialog")).toHaveCount(0);
            await expect(page.getByRole("textbox", { name: "CSS", exact: true })).toHaveValue("button.submit");
            const editorTabs = page.getByRole("tablist", {
                name: language === "en" ? "Element catalog editor" : "元素目录编辑器",
            });
            const visualTab = editorTabs.getByRole("tab", {
                name: language === "en" ? "Elements (Form)" : "元素（表单）",
                exact: true,
            });
            const jsonTab = editorTabs.getByRole("tab", {
                name: language === "en" ? "Elements (JSON)" : "元素（JSON）",
                exact: true,
            });
            await expect(editorTabs.getByRole("tab")).toHaveCount(4);
            const versionsTab = editorTabs.getByRole("tab", {
                name: language === "en" ? "Versions" : "版本",
                exact: true,
            });
            const settingsTab = editorTabs.getByRole("tab", {
                name: language === "en" ? "Settings & references" : "设置与引用",
                exact: true,
            });
            const rename = page.getByRole("textbox", { name: language === "en" ? "Name" : "名称", exact: true });
            const css = page.getByRole("textbox", { name: "CSS", exact: true });
            const versionHeading = page.getByRole("heading", {
                name: language === "en" ? "Immutable versions and diff" : "不可变版本与差异",
                exact: true,
            });
            await expect(rename).not.toBeVisible();
            await expect(versionHeading).not.toBeVisible();
            await css.fill("button.unsaved");
            await versionsTab.click();
            await expect(versionHeading).toBeVisible();
            await expect(css).not.toBeVisible();
            await expect(rename).not.toBeVisible();
            await settingsTab.click();
            await expect(rename).toHaveValue(resource.name);
            await expect(versionHeading).not.toBeVisible();
            await expect(
                page.getByRole("heading", {
                    name: language === "en" ? "Reference impact" : "引用影响",
                    exact: true,
                }),
            ).toBeVisible();
            await visualTab.click();
            await expect(css).toHaveValue("button.unsaved");
            await expect(visualTab).toHaveAttribute("aria-selected", "true");
            await expect(visualTab).toHaveCSS("border-bottom-style", "solid");
            await expect(visualTab).toHaveCSS("border-bottom-width", "2px");
            await visualTab.focus();
            await visualTab.press("ArrowRight");
            await expect(jsonTab).toBeFocused();
            await expect(visualTab).toHaveAttribute("aria-selected", "true");
            await jsonTab.press("Enter");
            await expect(jsonTab).toHaveAttribute("aria-selected", "true");
            await expect(page.getByRole("tabpanel")).toHaveCount(1);
            const source = page.getByRole("textbox", {
                name: language === "en" ? "JSON source" : "JSON 源码",
                exact: true,
            });
            await expect(source).toBeVisible();
            await page.locator(".vq-monaco .view-lines").click();
            await page.keyboard.press("ControlOrMeta+End");
            await page.keyboard.insertText(" ");
            const pendingJson = page.getByRole("alert").filter({
                hasText: language === "en" ? "Unapplied JSON changes" : "JSON 有尚未应用的更改",
            });
            await expect(pendingJson).toBeVisible();
            await versionsTab.click();
            await expect(pendingJson).not.toBeVisible();
            await jsonTab.click();
            await expect(pendingJson).toBeVisible();
            await page
                .getByRole("button", {
                    name: language === "en" ? "Discard JSON changes" : "放弃 JSON 更改",
                    exact: true,
                })
                .click();
            await page.getByRole("dialog").getByRole("button").last().click();
            await visualTab.click();
            await expect(css).toHaveValue("button.unsaved");
            await page
                .getByRole("button", {
                    name: language === "en" ? "Save draft" : "保存草稿",
                    exact: true,
                })
                .click();
            await expect(page.getByRole("dialog")).toContainText(language === "en" ? "Saved" : "已保存");
            await page.getByRole("dialog").getByRole("button").last().click();
            expect(draftWrites).toEqual([
                {
                    ...content,
                    document: {
                        ...content.document,
                        elements: [{ key: "submit", locator: { by: "css", value: "button.unsaved" } }],
                    },
                },
            ]);
            const breadcrumb = page.getByRole("navigation", { name: language === "en" ? "Breadcrumb" : "面包屑" });
            await expect(breadcrumb.locator('[aria-current="page"]')).toHaveText(
                language === "en" ? "Element catalog details" : "元素目录详情",
            );
            await page.reload();
            await expect(css).toHaveValue("button.unsaved");
            expect(draftReads.length).toBeGreaterThan(0);
            expect(writes).toBe(2);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            await page.screenshot({ path: test.info().outputPath(`element-catalog-${language}.png`), fullPage: true });
            const back = breadcrumb.getByRole("link", {
                name: language === "en" ? "Element catalogs" : "元素目录",
                exact: true,
            });
            await back.click();
            await expect(page).toHaveURL("/resources/element-catalogs");
            await expect(page.getByRole("link", { name: /Checkout catalog/ })).toBeVisible();
            await page.screenshot({
                path: test.info().outputPath(`element-catalog-list-${language}.png`),
                fullPage: true,
            });
            await page.getByRole("link", { name: /Checkout catalog/ }).click();
            await expect(css).toBeVisible();
            if (language === "en") workspace.role = "VIEWER";
            else resource.status = "ARCHIVED";
            await page.reload();
            await expect(css).toBeDisabled();
            await expect(
                page.getByRole("button", {
                    name: language === "en" ? "Save draft" : "保存草稿",
                    exact: true,
                }),
            ).toBeDisabled();
            await jsonTab.click();
            await expect(
                page.getByRole("button", {
                    name: language === "en" ? "Apply JSON" : "应用 JSON",
                    exact: true,
                }),
            ).toBeDisabled();
            await settingsTab.click();
            await expect(rename).toBeDisabled();
            expect(draftWrites).toHaveLength(1);
        });
    }
});

/**
 * 两类独立详情必须隔离同一资源标识的缓存；在客户端切换到错误类型路由时，等待元数据与读取失败期间都不得挂载旧编辑器。
 */
test.describe("resource detail cache isolation", () => {
    test.use({ actionTimeout: 15000 });
    for (const originalKind of ["ELEMENT_CATALOG", "DATASET"] as const) {
        test(`${originalKind} cache cannot render on the other detail route`, async ({ page }) => {
            test.setTimeout(60000);
            await page.addInitScript(() => localStorage.setItem("veriq.language", "en"));
            const ws = "00000000-0000-4000-8000-000000000001";
            const id = "00000000-0000-4000-8000-000000000002";
            const base = `/api/v1/workspaces/${ws}`;
            const stamp = "2026-01-01T00:00:00Z";
            const user = { id: "owner", email: "owner@example.test", displayName: "Owner", systemAdmin: false };
            const workspace = {
                id: ws,
                key: "cache",
                name: "Cache workspace",
                role: "OWNER",
                archived: false,
                createdAt: stamp,
            };
            const resource = {
                id,
                workspaceId: ws,
                key: "original",
                name: "Original resource",
                kind: originalKind,
                status: "DRAFT",
                latestVersionId: null,
            };
            const content = {
                kind: originalKind,
                document:
                    originalKind === "ELEMENT_CATALOG"
                        ? {
                              schemaVersion: "1.0",
                              elements: [{ key: "submit", locator: { by: "css", value: "button" } }],
                          }
                        : {
                              schemaVersion: "2.0",
                              shape: "TABLE",
                              fields: { title: { type: "string", required: true, nullable: false } },
                              source: { kind: "STATIC", rows: [{ key: "one", values: { title: "First" } }] },
                          },
            };
            const responses: Record<string, unknown> = {
                "/api/v1/setup": { initialized: true },
                "/api/v1/auth/session": { user, csrfToken: "fixture" },
                "/api/v1/account": user,
                "/api/v1/workspaces": { items: [workspace], page: 1, size: 25, total: 1, totalPages: 1 },
                "/api/v1/notifications": { items: [], unreadCount: 0 },
                [base]: workspace,
            };
            let wrongRoute = false;
            let release: () => void = () => {};
            const heldHeader = new Promise<void>((resolve) => {
                release = resolve;
            });
            let heldReads = 0;
            let draftReads = 0;
            await page.route("**/api/v1/**", async (route) => {
                const path = new URL(route.request().url()).pathname;
                const reply = (data: unknown) => route.fulfill({ json: { data } });
                if (path in responses) return reply(responses[path]);
                if (path === base + "/resources/" + id) {
                    if (wrongRoute) {
                        heldReads++;
                        await heldHeader;
                    }
                    return reply(resource);
                }
                if (path.endsWith("/draft")) {
                    draftReads++;
                    return reply({
                        resourceId: id,
                        revision: 1,
                        content,
                        documentHash: "a".repeat(64),
                        updatedAt: stamp,
                    });
                }
                if (path === base + "/resources")
                    return reply({ items: [resource], page: 1, size: 25, total: 1, totalPages: 1 });
                if (path.endsWith("/versions") || path.endsWith("/dependents"))
                    return reply({ items: [], page: 1, size: 25, total: 0, totalPages: 0 });
                return route.abort();
            });
            const originalList = originalKind === "ELEMENT_CATALOG" ? "element-catalogs" : "datasets";
            const wrongList = originalKind === "ELEMENT_CATALOG" ? "datasets" : "element-catalogs";
            await serveFormPages(page);
            await page.goto(`/resources/${originalList}/${id}?workspaceId=${ws}`);
            const main = page.getByRole("main");
            await expect(main.getByRole("button", { name: "Save draft", exact: true })).toBeVisible();
            const validReads = draftReads;
            wrongRoute = true;
            await page.evaluate((url) => {
                history.pushState({}, "", url);
                dispatchEvent(new PopStateEvent("popstate"));
            }, `/resources/${wrongList}/${id}?workspaceId=${ws}`);
            try {
                await expect.poll(() => heldReads).toBeGreaterThan(0);
                await expect(main.getByRole("button", { name: "Save draft", exact: true })).toHaveCount(0);
                await expect(main.getByRole("heading", { name: resource.name, level: 1 })).toHaveCount(0);
            } finally {
                release();
            }
            await expect(main.getByRole("alert")).toContainText(
                originalKind === "ELEMENT_CATALOG" ? "Dataset not found." : "Element catalog not found.",
                { timeout: 15000 },
            );
            await expect(main.getByRole("button", { name: "Save draft", exact: true })).toHaveCount(0);
            expect(draftReads).toBe(validReads);
        });
    }
});
