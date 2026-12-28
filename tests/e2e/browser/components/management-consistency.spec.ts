import { tableDownload } from "../support/table-download";
import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { resizeDrawer } from "../support/resize-drawer";
/**
 * The browser follows real production page routes while the test provides isolated responses at the HTTP
 * boundary, verifying console interaction without a database.
 */
import { expect, test, type Locator, type Page } from "../../support/interactive-test";
import type { Runtime } from "../../../../apps/web/src/features/runtimes/adapters";
import {
    editSource,
    expectAiActionSize,
    expectTableTooltipByTab,
    openAiSection,
    searchAiReference,
} from "../support/console-controls";
import { consoleFixture, pageData, user, workspace } from "../support/mock-console";

async function expectCompactColumns(page: Page, table: Locator, headings: string[]) {
    const initial = requirePresent(page.viewportSize());
    const size = async (width: number) => {
        await page.setViewportSize({ width, height: 900 });
        return Promise.all(
            headings.map((name) =>
                table
                    .getByRole("columnheader", { name, exact: true })
                    .evaluate((cell) => cell.getBoundingClientRect().width),
            ),
        );
    };
    const normal = await size(1440);
    const wide = await size(1920);
    await page.setViewportSize(initial);
    for (const [index, name] of headings.entries()) {
        expect(Math.abs(requirePresent(wide[index]) - requirePresent(normal[index])), name).toBeLessThanOrEqual(1);
    }
}

async function expectNumberedChoices(table: Locator, numbers: string[]) {
    const heads = table.getByRole("columnheader");
    await expect(heads.first()).toHaveText("#");
    await expect(table.locator("tbody tr > td:first-child")).toHaveText(numbers);
    for (const cell of [heads.first(), heads.nth(1)]) {
        await expect(cell).toHaveCSS("width", "50px");
        await expect(cell).toHaveCSS("position", "sticky");
    }
    await expect(heads.nth(1).getByRole("checkbox")).toBeVisible();
}

test("the console keeps its desktop layout and scrolls the page below the minimum width", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await consoleFixture(page, "en");
    await page.goto("/workspaces");
    const nav = page.getByRole("navigation", { name: "Main navigation", exact: true });
    await expect(nav).toBeVisible();
    const sidebarWidth = await page.locator("#vq-sidebar").evaluate((sidebar) => sidebar.getBoundingClientRect().width);
    await page.setViewportSize({ width: 1000, height: 800 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
    await expect(nav).toBeVisible();
    await expect(page.locator("#vq-sidebar")).toHaveCSS("width", `${sidebarWidth}px`);
    await expect
        .poll(async () =>
            page.evaluate(() => {
                window.scrollTo(280, 0);
                return window.scrollX;
            }),
        )
        .toBe(280);
});

async function installClipboardFixture(page: Page) {
    await page.addInitScript(() => {
        let attempts = 0;
        Object.defineProperty(navigator, "clipboard", {
            value: {
                async writeText(value: string) {
                    if (!attempts++) throw new Error("Clipboard unavailable");
                    document.body.dataset.copiedFixture = value;
                },
            },
        });
    });
}

test("credential history can retry a failed search while preparing a new version", async ({ page }) => {
    await consoleFixture(page);
    const queries: string[] = [];
    await page.route("**/credentials?*", async (route) => {
        const query = new URL(route.request().url()).searchParams.get("q");
        if (query) {
            queries.push(query);
            if (queries.length === 1) {
                await route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Try again" } });
                return;
            }
        }
        await route.fulfill({ json: pageData() });
    });
    await page.goto("/workspaces?tab=auth-credentials");
    await page.getByRole("tab", { name: "Credential versions" }).click();
    const operation = page.getByRole("combobox", { name: "Operation", exact: true });
    await operation.click();
    await page.getByRole("option", { name: "New version" }).click();
    const search = page.getByRole("searchbox", { name: "Search credential versions" });
    await search.fill("reader");
    await page.getByRole("alert").getByRole("button", { name: "Retry" }).click();
    await expect(search).toHaveValue("reader");
    await expect(search).toBeFocused();
    await expect(operation).toContainText("New version");
    expect(queries).toEqual(["reader", "reader"]);
});

test("an unsuccessful attachment upload keeps the selected file for a deliberate retry", async ({ page }) => {
    await consoleFixture(page);
    let attempts = 0;
    await page.route("**/attachment-uploads/*", async (route) => {
        const { sizeBytes } = route.request().postDataJSON();
        const uploadId = new URL(route.request().url()).pathname.split("/").pop();
        await route.fulfill({ json: { uploadId, receivedBytes: sizeBytes, complete: true } });
    });
    await page.route("**/attachment-library", async (route) => {
        if (++attempts === 1) {
            await route.fulfill({ status: 503, json: { code: "UNAVAILABLE", message: "Try again" } });
            return;
        }
        const { sha256, name } = route.request().postDataJSON();
        await route.fulfill({ json: { versionId: crypto.randomUUID(), name, sha256, sizeBytes: 7 } });
    });
    await page.goto("/workspaces?tab=attachments");
    const label = { name: "Upload attachment", exact: true };
    const trigger = page.getByRole("main").getByRole("button", label);
    await trigger.click();
    const dialog = page.getByRole("dialog", label);
    const fileInput = dialog.locator('input[type="file"]');
    await fileInput.setInputFiles({ name: "retry.txt", mimeType: "text/plain", buffer: Buffer.from("Example") });
    const submit = dialog.getByRole("button", label);
    await submit.click();
    const result = page.locator(".vq-operation-result");
    await expect(result).toHaveAttribute("data-result", "failure");
    await result.getByRole("button", { name: "OK" }).click();
    await expect(submit).toBeFocused();
    await expect(fileInput).toHaveValue(/retry\.txt$/);
    await submit.press("Enter");
    await expect(result).toHaveAttribute("data-result", "success");
    await result.getByRole("button", { name: "OK" }).click();
    await expect(trigger).toBeFocused();
    expect(attempts).toBe(2);
});

for (const language of ["en", "zh"] as const) {
    test(`attachment library uses matching search controls, KB sizes and uppercase versions (${language})`, async ({
        page,
    }) => {
        const zh = language === "zh";
        await consoleFixture(page, language);
        const files = [779, 1024, 1048576, 1].map((sizeBytes, index) => ({
            id: crypto.randomUUID(),
            name: `sample-${index}.txt`,
            source: "LIBRARY",
            type: "text",
            uploader: "Owner",
            version: index + 1,
            references: 0,
            createdAt: workspace.createdAt,
            sizeBytes,
        }));
        const path = `**/workspaces/${workspace.id}/attachment-library`;
        await page.route(path + "?*", (route) => route.fulfill({ json: pageData(files) }));
        await page.route(path + "/*/versions?*", (route) => route.fulfill({ json: pageData([files[0]]) }));
        await page.goto("/workspaces?tab=attachments");
        const table = page.getByRole("main").locator("table.vq-library-table");
        for (const [index, size] of ["0.761 KB", "1 KB", "1024 KB", "0.001 KB"].entries()) {
            const row = table.locator("tbody tr").nth(index);
            await expect(row.getByRole("cell", { name: size, exact: true })).toBeVisible();
            await expect(row.getByRole("cell", { name: `V${index + 1}`, exact: true })).toBeVisible();
        }
        const preview = { name: zh ? "附件预览" : "Attachment preview", exact: true };
        await expect(table.getByRole("button", preview).first()).toBeVisible();
        for (const label of [zh ? "上传附件" : "Upload attachment", zh ? "上传新版本" : "Upload new version"]) {
            await page.getByRole("button", { name: label, exact: true }).first().click();
            const dialog = page.getByRole("dialog", { name: label, exact: true });
            await dialog.locator('input[type="file"]').setInputFiles({
                name: "sample-0.txt",
                mimeType: "text/plain",
                buffer: Buffer.from("Example"),
            });
            await expect(dialog.getByRole("button", { name: label, exact: true })).toBeEnabled();
            await expect(dialog.getByRole("button", preview)).toHaveCount(0);
            await page.keyboard.press("Escape");
            await expect(dialog).toBeHidden();
        }
        const uploader = page.getByRole("searchbox", { name: zh ? "上传人" : "Uploaded by" });
        for (const field of [page.getByRole("searchbox", { name: zh ? "搜索文件名" : "Search filenames" }), uploader]) {
            const control = page.locator(".vq-user-search").filter({ has: field });
            const icon = control.locator("svg[aria-hidden=true]");
            await expect(icon).toBeVisible();
            await expect(icon).toHaveCSS("width", "16px");
            await expect(control.locator("svg.lucide-user-round")).toHaveCount(field === uploader ? 1 : 0);
            await expect(control).toHaveCSS("height", "36px");
        }
        const requested = page.waitForRequest((req) => {
            const url = new URL(req.url());
            return url.pathname.endsWith("/attachment-library") && url.searchParams.get("uploader") === "Owner";
        });
        await uploader.fill(" Owner ");
        await requested;
        await table
            .getByRole("button", { name: zh ? "版本历史" : "Version history" })
            .first()
            .click();
        await expect(page.getByRole("dialog").getByRole("cell", { name: "V1", exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(table.getByRole("button", { name: zh ? "版本历史" : "Version history" }).first()).toBeFocused();
    });

    test(`administrator reset links open in a copy dialog (${language})`, async ({ page }) => {
        const zh = language === "zh";
        await consoleFixture(page, language);
        const target = { ...user, id: crypto.randomUUID(), email: "recipient@example.test", systemAdmin: false };
        const url = "https://example.test/reset/confirm#token=synthetic-dialog-fixture";
        let issued = 0;
        await page.route("**/api/v1/admin/users?*", (route) => route.fulfill({ json: pageData([target]) }));
        await page.route(`**/api/v1/admin/users/${target.id}/reset-link`, (route) => {
            issued++;
            return route.fulfill({ json: { url, expiresAt: "2099-01-01T05:30:00Z" } });
        });
        await installClipboardFixture(page);
        await page.goto("/admin/users");
        const label = zh ? "重置链接" : "Reset link";
        const trigger = page.getByRole("button", { name: label, exact: true });
        const dialog = page.getByRole("dialog", { name: zh ? "一次性重置链接" : "One-time reset link" });
        await trigger.click();
        const input = dialog.getByRole("textbox", { name: label });
        await expect(input).toHaveValue(url);
        await expect(input).not.toBeEditable();
        await expect(dialog).toContainText(zh ? "过期" : "expires");
        await expect(page.getByRole("dialog")).toHaveCount(1);
        const copy = dialog.getByRole("button", { name: zh ? "复制链接" : "Copy link", exact: true });
        await expect(dialog.locator(".vq-one-time-token")).toHaveCSS("height", "36px");
        await copy.click();
        await expect(dialog.getByRole("alert")).toContainText(zh ? "手动复制" : "manually");
        await copy.click();
        await expect(page.locator("body")).toHaveAttribute("data-copied-fixture", url);
        await expect(dialog.getByRole("alert")).toHaveCount(0);
        await expect(dialog.getByRole("button", { name: zh ? "已复制" : "Copied!" })).toBeVisible();
        await expect(copy).toBeVisible();
        if (zh) await page.keyboard.press("Escape");
        else await dialog.getByRole("button", { name: "Close", exact: true }).click();
        await expect(trigger).toBeFocused();
        await expect(page.getByRole("textbox", { name: label })).toHaveCount(0);
        expect(issued).toBe(1);
    });

    test(`configuration instance roles use localized names (${language})`, async ({ page }) => {
        await consoleFixture(page, language);
        const instances = ["api", "worker", "scheduler", "custom"].map((role, index) => ({
            id: crypto.randomUUID(),
            instance: `node-${index}`,
            role,
            checked: "1",
            applied: "1",
            status: "applied",
            heartbeat: "2026-01-01T00:00:00Z",
        }));
        const zh = language === "zh";
        const requests: URLSearchParams[] = [];
        await page.route("**/api/v1/admin/config?*", (route) => {
            const query = new URL(route.request().url()).searchParams;
            requests.push(query);
            const pageNumber = Number(query.get("page"));
            const data = query.has("roles")
                ? pageData([instances[0]])
                : {
                      ...pageData(instances),
                      size: 10,
                      page: pageNumber,
                      total: 14,
                      totalPages: 2,
                  };
            return route.fulfill({ json: { ...data, generation: "1" } });
        });
        await page.goto("/admin/config?tab=consumers");
        const table = page.getByRole("table", { name: language === "zh" ? "实例状态" : "Instances" });
        const header = table.getByRole("columnheader", { name: language === "zh" ? "角色" : "Role", exact: true });
        const column = await header.evaluate((cell: HTMLTableCellElement) => cell.cellIndex + 1);
        await expect(table.locator(`tbody tr td:nth-child(${column})`)).toHaveText(
            language === "zh"
                ? ["API 服务", "后台任务处理", "任务调度", "custom"]
                : ["API service", "Background worker", "Task scheduler", "custom"],
        );
        await expectCompactColumns(
            page,
            table,
            zh
                ? ["最新发布序号", "检查序号", "应用序号", "状态", "最近心跳"]
                : ["Published", "Checked", "Applied", "Status", "Last heartbeat"],
        );
        const first = requirePresent(instances[0]);
        const instance = table.getByText(first.instance, { exact: true });
        await page.getByRole("searchbox", { name: zh ? "搜索角色或实例" : "Search roles or instances" }).click();
        await expectTableTooltipByTab(page, instance, first.id);
        await page.getByRole("button", { name: zh ? "下一页" : "Next", exact: true }).click();
        await expect.poll(() => requests.at(-1)?.get("page")).toBe("2");
        await page.getByRole("button", { name: zh ? "筛选" : "Filter", exact: true }).click();
        await page.getByRole("menuitem", { name: zh ? "角色" : "Role", exact: true }).hover();
        for (const name of zh ? ["API 服务", "后台任务处理"] : ["API service", "Background worker"]) {
            await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
        }
        await expect.poll(() => requests.at(-1)?.get("roles")).toBe("api,worker");
        expect(requests.at(-1)?.get("page")).toBe("1");
        await page.keyboard.press("Escape");
        await page.getByRole("menuitem", { name: zh ? "状态" : "Status", exact: true }).hover();
        for (const name of zh ? ["已应用", "离线"] : ["Applied", "Offline"]) {
            await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
        }
        await expect.poll(() => requests.at(-1)?.get("statuses")).toBe("applied,offline");
        expect(requests.at(-1)?.get("roles")).toBe("api,worker");
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await page.getByRole("searchbox").fill("node");
        await expect.poll(() => requests.at(-1)?.get("q")).toBe("node");
        expect(requests.at(-1)?.get("statuses")).toBe("applied,offline");
        await page.getByRole("button", { name: zh ? "查看全部" : "All", exact: true }).click();
        await expect
            .poll(() => Object.fromEntries(requests.at(-1) ?? []))
            .toEqual({
                view: "consumers",
                page: "1",
                size: "10",
            });
    });

    test(`skill upload uses 12px text and emphasizes only the drop title (${language})`, async ({ page }) => {
        const zh = language === "zh";
        await consoleFixture(page, language);
        await page.goto("/account");
        await page.getByRole("tab", { name: zh ? "我的技能" : "My skills", exact: true }).click();
        const upload = zh ? "上传技能" : "Upload skill";
        await page.getByRole("button", { name: upload, exact: true }).click();
        const drop = page.getByRole("dialog", { name: upload, exact: true }).locator(".vq-skill-drop");
        const check = async (selector: string, weight = "400") => {
            await expect(drop.locator(selector)).toHaveCSS("font-size", "12px");
            await expect(drop.locator(selector)).toHaveCSS("font-weight", weight);
        };
        await check("strong", "600");
        await check("strong + span");
        await check("u");
        await page.evaluate(() => document.fonts.ready);
        const box = requirePresent(await drop.boundingBox());
        const icon = requirePresent(await drop.locator(".vq-skill-upload-icon").boundingBox());
        const hint = requirePresent(await drop.locator("strong + span").boundingBox());
        const browse = requirePresent(await drop.locator("u").boundingBox());
        const top = icon.y - box.y;
        const bottom = box.y + box.height - browse.y - browse.height;
        expect(box.height).toBeLessThanOrEqual(220);
        expect(Math.abs(top - bottom)).toBeLessThanOrEqual(1);
        expect(hint.width).toBeGreaterThanOrEqual(box.width - 50);
        const input = drop.locator('input[type="file"]');
        await input.setInputFiles({ name: "invalid.txt", mimeType: "text/plain", buffer: Buffer.from("test") });
        await check('[role="alert"]');
        const fileName = "long-skill-name-".repeat(10) + ".md";
        const chooser = page.waitForEvent("filechooser");
        await drop.press("Enter");
        await (await chooser).setFiles({ name: fileName, mimeType: "text/markdown", buffer: Buffer.from("test") });
        await expect(drop.locator("strong")).toHaveText(fileName);
        await expect(drop.getByRole("alert")).toHaveCount(0);
        expect(await drop.evaluate((area) => area.scrollWidth - area.clientWidth)).toBe(0);
        await check("strong");
    });

    test(`skill labels follow the console language in settings and Agent chat (${language})`, async ({ page }) => {
        const zh = language === "zh";
        const upload = zh ? "上传技能" : "Upload skill";
        const library = zh ? "工作区技能" : "Workspace skills";
        await consoleFixture(page, language);
        await page.route("**/agent/settings", (route) => route.fulfill({ json: { providerStatus: "READY" } }));
        const session = { id: "33333333-3333-4333-8333-333333333333", title: "Review", archived: false };
        await page.route("**/agent/sessions?*", (route) =>
            route.fulfill({
                json: pageData(new URL(route.request().url()).searchParams.get("archived") === "true" ? [] : [session]),
            }),
        );
        await page.route(`**/agent/sessions/${session.id}`, (route) => route.fulfill({ json: session }));
        await page.goto("/account");
        await page.getByRole("tab", { name: zh ? "我的技能" : "My skills", exact: true }).click();
        await page.getByRole("button", { name: upload, exact: true }).click();
        await expect(page.getByRole("dialog", { name: upload, exact: true })).toContainText("SKILL.md");
        await page.keyboard.press("Escape");

        await page.goto("/workspaces?tab=agent-settings");
        await expect(page.getByRole("heading", { name: library, exact: true })).toBeVisible();
        await expect(page.getByRole("table", { name: library, exact: true })).toBeVisible();
        await page.getByRole("button", { name: zh ? "打开 Agent 窗口" : "Open Agent window", exact: true }).click();
        await page.getByRole("button", { name: zh ? "会话历史" : "Session history", exact: true }).click();
        await page.getByRole("button", { name: session.title, exact: true }).click();
        const footer = page.locator(".vq-agent-composer-footer");
        const skillName = zh ? "技能 · 继承会话默认值" : "Skill · Session defaults";
        const skill = footer.getByRole("button", { name: skillName, exact: true });
        const attach = footer.getByRole("button", { name: zh ? "添加附件" : "Add attachments", exact: true });
        await expect(skill).toHaveText("");
        await expect(skill.locator("svg")).toBeVisible();
        const [left, right] = await Promise.all([skill.boundingBox(), attach.boundingBox()]);
        if (!left || !right) throw new Error("Missing composer tools");
        const toolCount = await footer.getByRole("button").count();
        expect(left.y).toBeCloseTo(right.y, 0);
        expect(left.x + left.width).toBeLessThanOrEqual(right.x);
        await skill.focus();
        await expect(page.getByRole("tooltip")).toHaveText(skillName);
        const choices = Array.from({ length: 101 }, (_, i) => ({
            versionId: crypto.randomUUID(),
            name: "Demo " + i,
            code: "CHECK_" + i,
            revision: 1,
            scripted: false,
            enabled: true,
            permitted: true,
            uses: 0,
        }));
        const requests: URLSearchParams[] = [];
        await page.route("**/workspaces/*/skills?*", (route) => {
            const query = new URL(route.request().url()).searchParams;
            if (query.has("manage")) return route.fallback();
            requests.push(query);
            const rows = query.get("q") === "CHECK_100" ? [choices[100]] : choices;
            return route.fulfill({ json: { ...pageData(rows), size: rows.length } });
        });
        await skill.press("Enter");
        const picker = page.getByRole("dialog", { name: zh ? "选择技能" : "Select skills", exact: true });
        const defaults = picker.getByRole("radio", { name: zh ? "继承会话默认值" : "Use session defaults" });
        const none = picker.getByRole("radio", { name: zh ? "不使用技能" : "Use no skills" });
        await expect(defaults).toBeChecked();
        const table = picker.getByRole("table", { name: library, exact: true });
        const rows = table.locator("tbody tr");
        await expect(rows).toHaveCount(101);
        expect(requests).toHaveLength(1);
        expect([...requests[0].entries()]).toEqual([["all", "true"]]);
        await expect(picker.locator(".vq-data-table-size, .vq-data-table-footer")).toHaveCount(0);
        const toolbar = picker.locator(".vq-data-table-toolbar");
        const reset = toolbar.getByRole("button", { name: zh ? "查看全部" : "All", exact: true });
        await expect(toolbar.getByRole("button")).toHaveCount(1);
        await expect(reset).toBeVisible();
        await toolbar.getByRole("searchbox").fill("CHECK_100");
        await expect(rows).toHaveCount(1);
        expect(requests.at(-1)?.get("q")).toBe("CHECK_100");
        await table.getByRole("button", { name: zh ? "选择" : "Select", exact: true }).click();
        await expect(defaults).not.toBeChecked();
        await expect(none).not.toBeChecked();
        await expect(picker.getByRole("status")).toContainText("1 / 8");
        await reset.click();
        await expect(rows).toHaveCount(101);
        await page.keyboard.press("Escape");
        const selectedSkill = footer.getByRole("button", { name: zh ? "技能 · 1" : "Skill · 1", exact: true });
        await expect(selectedSkill).toBeFocused();
        await expect(footer.getByRole("button")).toHaveCount(toolCount);
        expect((await selectedSkill.boundingBox())?.x).toBeCloseTo(left.x, 0);
        expect((await attach.boundingBox())?.x).toBeCloseTo(right.x, 0);
        await selectedSkill.click();
        await table.getByRole("button", { name: zh ? "移除" : "Remove", exact: true }).click();
        await expect(none).toBeChecked();
        await defaults.check();
        await expect(none).not.toBeChecked();
        await none.check();
        await page.keyboard.press("Escape");
        await expect(footer.getByRole("button", { name: zh ? "技能 · 不使用" : "Skill · None" })).toBeFocused();
        const draft = page.locator(".vq-agent-composer textarea");
        await draft.fill("/");
        await expect(picker).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(draft).toHaveValue("");
    });

    test(`skill review actions distinguish requesting and revoking access (${language})`, async ({ page }) => {
        await consoleFixture(page, language);
        const zh = language === "zh";
        const skills = [false, true].map((reviewRequested) => ({
            skillId: crypto.randomUUID(),
            versionId: crypto.randomUUID(),
            name: reviewRequested ? "Submitted" : "Draft",
            code: reviewRequested ? "SUBMITTED" : "DRAFT",
            revision: 1,
            enabled: true,
            scripted: true,
            shared: false,
            reviewRequested,
            mine: true,
            isLatest: true,
            uses: 0,
        }));
        await page.route("**/account/skills?*", (route) => route.fulfill({ json: pageData(skills) }));
        await page.goto("/account");
        await page.getByRole("tab", { name: zh ? "我的技能" : "My skills", exact: true }).click();
        const submit = page.getByRole("button", { name: zh ? "申请审批" : "Request approval", exact: true });
        const revoke = page.getByRole("button", { name: zh ? "撤回审核授权" : "Revoke review access", exact: true });
        await expect(submit.locator("svg.lucide-send")).toBeVisible();
        await expect(revoke.locator("svg.lucide-undo-2")).toBeVisible();
    });

    test(`skill deletion requires a danger confirmation (${language})`, async ({ page }) => {
        await consoleFixture(page, language);
        const zh = language === "zh";
        const skillId = crypto.randomUUID();
        const name = zh ? "【演示】多文件 · 发布验收助手" : "Release checklist";
        const changes: unknown[] = [];
        await page.route("**/account/skills/" + skillId, async (route) => {
            changes.push(route.request().postDataJSON());
            await route.fulfill({ json: {} });
        });
        await page.route("**/account/skills?*", (route) =>
            route.fulfill({
                json: pageData([
                    {
                        skillId,
                        versionId: crypto.randomUUID(),
                        name,
                        code: "review",
                        revision: 1,
                        enabled: true,
                        permitted: true,
                        mine: true,
                        isLatest: true,
                        uses: 0,
                    },
                ]),
            }),
        );
        await page.goto("/account");
        await page.getByRole("tab", { name: zh ? "我的技能" : "My skills", exact: true }).click();
        const trigger = page.getByRole("button", { name: zh ? "删除" : "Delete", exact: true });
        await trigger.click();
        const dialog = page.getByRole("dialog", {
            name: zh ? "删除该技能的全部版本？" : "Delete all versions of this skill?",
        });
        const message = zh
            ? `删除“${name}”后工作区将无法继续使用。`
            : `Workspaces will no longer be able to use “${name}” after deletion.`;
        await expect(dialog).toHaveAccessibleDescription(message);
        await expect(dialog.locator(".vq-dialog-description")).toHaveText(message);
        const actions = dialog.locator(".vq-workspace-form-actions");
        const cancel = actions.getByRole("button", { name: zh ? "取消" : "Cancel", exact: true });
        const confirm = actions.getByRole("button", { name: zh ? "确认删除" : "Delete", exact: true });
        await expect(confirm).toHaveClass(/vq-btn-danger/);
        const [left, right, row] = await Promise.all([
            cancel.boundingBox(),
            confirm.boundingBox(),
            actions.boundingBox(),
        ]);
        if (!left || !right || !row) throw new Error("Missing skill confirmation controls");
        expect(left.y).toBeCloseTo(right.y, 0);
        expect(left.x + left.width).toBeLessThan(right.x);
        expect(right.x + right.width).toBeCloseTo(row.x + row.width, 0);
        const heading = await dialog.locator(".vq-card-heading").boundingBox();
        if (!heading) throw new Error("Missing confirmation heading");
        expect(right.x + right.width).toBeCloseTo(heading.x + heading.width, 0);
        await cancel.click();
        await expect(dialog).toBeHidden();
        await trigger.click();
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(page.getByRole("cell", { name, exact: true })).toBeVisible();
        expect(changes).toEqual([]);
        await trigger.click();
        await confirm.click();
        await expect(dialog).toBeHidden();
        expect(changes).toEqual([{ action: "DELETE", revision: 1 }]);
    });

    test(`report deep links select the ordered Execution submenu (${language})`, async ({ page }) => {
        const zh = language === "zh";
        const labels = zh ? ["执行计划", "执行设备", "报告"] : ["Plans", "Runtimes", "Reports"];
        const executionLabel = zh ? "执行" : "Execute";
        const runId = "44444444-4444-4444-8444-444444444444";
        const header = {
            run: { id: runId, state: "FINISHED", source: "MANUAL", outcome: "PASSED" },
            statistics: { caseCount: 0, firstPassCount: 0, retryPassCount: 0, infrastructureErrorCount: 0 },
            gateAtExecution: { passed: true },
            gateNow: { passed: true },
        };
        await page.setViewportSize({ width: 1280, height: 800 });
        await consoleFixture(page, language);
        await page.route("**/runs/*/report/header", (route) => route.fulfill({ json: header }));
        await page.route("**/runs/*/events/stream", (route) =>
            route.fulfill({
                contentType: "text/event-stream",
                body: "event: header\ndata: " + JSON.stringify(header) + "\n\n",
            }),
        );

        await page.goto(`/reports?workspaceId=${workspace.id}&runId=${runId}`);
        const nav = page.getByRole("navigation", { name: zh ? "主要导航" : "Main navigation", exact: true });
        const execution = nav.getByRole("button", { name: executionLabel, exact: true });
        await expect(execution).toHaveAttribute("aria-expanded", "true");
        const groupId = await execution.getAttribute("aria-controls");
        const group = nav.locator(`[id="${groupId}"]`);
        await expect(group.getByRole("link")).toHaveText(labels);
        await expect(nav.getByRole("link", { name: labels[2], exact: true })).toHaveCount(1);
        const reports = group.getByRole("link", { name: labels[2], exact: true });
        await expect(reports).toHaveAttribute("aria-current", "page");
        await expect(reports).toHaveCSS("font-weight", "450");
        await expect(reports).toHaveCSS("background-color", "rgb(236, 243, 255)");
        const breadcrumb = page.getByRole("navigation", { name: zh ? "面包屑导航" : "Breadcrumb", exact: true });
        await expect(breadcrumb.getByText(executionLabel, { exact: true })).toBeVisible();
        await expect(breadcrumb.locator('[aria-current="page"]')).toHaveText(zh ? "运行报告" : "Run report");

        if (!zh) {
            await execution.click();
            await expect(group).toBeHidden();
            const cases = nav.getByRole("link", { name: "Cases", exact: true });
            await cases.click();
            await expect(page).toHaveURL(/\/resources\/cases(?:[?#]|$)/u);
            await expect(cases).toHaveAttribute("aria-current", "page");
            await page.goBack();
            await expect(page).toHaveURL(/\/reports\?workspaceId=/u);
            await expect(execution).toHaveAttribute("aria-expanded", "true");
            await expect(reports).toHaveAttribute("aria-current", "page");

            await page.goto(`/reports/audit?workspaceId=${workspace.id}`);
            await expect(execution).toHaveAttribute("aria-expanded", "true");
            await expect(reports).toHaveAttribute("aria-current", "page");
            await expect(breadcrumb.getByRole("link", { name: "Reports", exact: true })).toHaveAttribute(
                "href",
                "/reports",
            );
        }
    });

    test(`AI submenu and breadcrumbs use Generation & Analysis (${language})`, async ({ page }) => {
        test.setTimeout(90_000);
        const zh = language === "zh";
        await page.setViewportSize({ width: 1280, height: 800 });
        await consoleFixture(page, language);
        await page.goto("/workspaces");

        const nav = page.getByRole("navigation", { name: zh ? "主要导航" : "Main navigation", exact: true });
        const authoring = nav.getByRole("button", { name: zh ? "测试设计" : "Test design", exact: true });
        const quality = nav.getByRole("button", { name: zh ? "质量管理" : "Quality management", exact: true });
        const ai = nav.getByRole("button", { name: "AI", exact: true });
        const generationLabel = zh ? "生成与分析" : "Generation & Analysis";
        const historyLabel = zh ? "调用历史" : "Call history";
        const generate = nav.getByRole("link", { name: generationLabel, exact: true });
        const history = nav.getByRole("link", { name: historyLabel, exact: true });
        await expect(authoring.locator("use").first()).toHaveAttribute("href", /#design$/);
        await expect(quality.locator("use").first()).toHaveAttribute("href", /#code-check$/);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        for (const selector of ["svg:first-child", "span"]) {
            const left = await authoring.locator(selector).evaluate((element) => element.getBoundingClientRect().left);
            expect(await ai.locator(selector).evaluate((element) => element.getBoundingClientRect().left)).toBe(left);
            expect(await quality.locator(selector).evaluate((element) => element.getBoundingClientRect().left)).toBe(
                left,
            );
        }
        for (const expanded of [true, false]) {
            await expect(quality).toHaveAttribute("aria-expanded", String(expanded));
            const geometry = await quality.evaluate((button) => {
                const label = button.querySelector("span");
                const arrow = button.querySelector("svg:last-child");
                if (!label || !arrow) throw new Error("Quality management label or arrow is missing");
                const text = document.createRange();
                text.selectNodeContents(label);
                const row = button.getBoundingClientRect();
                const labelBox = label.getBoundingClientRect();
                const textBox = text.getBoundingClientRect();
                const arrowBox = arrow.getBoundingClientRect();
                return {
                    endPadding: row.right - arrowBox.right,
                    labelToArrow: arrowBox.left - textBox.right,
                    labelRemainder: labelBox.right - textBox.right,
                };
            });
            expect(geometry.endPadding, JSON.stringify(geometry)).toBeGreaterThanOrEqual(4);
            expect(geometry.labelToArrow).toBeGreaterThanOrEqual(0);
            expect(geometry.labelRemainder).toBeGreaterThanOrEqual(-0.5);
            await quality.click();
        }
        await authoring.click();
        await expect(authoring).toHaveAttribute("aria-expanded", "false");

        const entries = nav.locator(":scope > .vq-nav-group, :scope > .vq-nav-item");
        await expect(
            entries.nth(2).getByRole("button", { name: zh ? "质量管理" : "Quality management" }),
        ).toBeVisible();
        await expect(entries.nth(3).getByRole("button", { name: "AI", exact: true })).toBeVisible();
        await expect(entries.nth(4).getByRole("button", { name: zh ? "系统管理" : "Administration" })).toBeVisible();
        await expect(entries.nth(3).getByRole("link")).toHaveText([generationLabel, historyLabel]);
        expect(await generate.evaluate((link) => link.scrollWidth <= link.clientWidth)).toBe(true);

        await generate.click();
        await expect(page).toHaveURL(/\/ai\/generation-analysis$/);
        await expect(authoring).toHaveAttribute("aria-expanded", "false");
        const breadcrumb = page.getByRole("navigation", { name: zh ? "面包屑导航" : "Breadcrumb", exact: true });
        await expect(breadcrumb.getByRole("listitem")).toHaveText([zh ? "首页" : "Home", "AI", generationLabel]);
        await expect(generate).toHaveAttribute("aria-current", "page");
        const prompt = page.locator(".vq-ai-request textarea").first();
        await prompt.fill("Retain this draft");
        await expect(page.getByRole("region", { name: historyLabel, exact: true })).toHaveCount(0);

        await history.click();
        await expect(history).toHaveAttribute("aria-current", "page");
        await expect(generate).not.toHaveAttribute("aria-current", "page");
        await page.mouse.move(1000, 80);
        for (const theme of ["light", "dark"]) {
            await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
            await expect(history).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
            await expect(generate).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
            await expect(ai).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
            const selected = await ai.evaluate((element) => getComputedStyle(element).color);
            await expect(history).toHaveCSS("color", selected);
        }
        await expect(breadcrumb.getByRole("listitem")).toHaveText([zh ? "首页" : "Home", "AI", historyLabel]);
        await expect(page.getByRole("region", { name: historyLabel, exact: true }).getByRole("table")).toBeVisible();
        await expect(prompt).toHaveCount(0);
        await page.goBack();
        await expect(generate).toHaveAttribute("aria-current", "page");
        await expect(prompt).toHaveValue("Retain this draft");
        await ai.click();
        await expect(ai).toHaveAttribute("aria-expanded", "false");
        await page.goto(`/ai/history?workspaceId=${workspace.id}`);
        await expect(ai).toHaveAttribute("aria-expanded", "true");
        await expect(history).toHaveAttribute("aria-current", "page");
        await page.goto(`/ai/settings?workspaceId=${workspace.id}#details`);
        await expect(
            page.getByRole("heading", { name: zh ? "页面不存在" : "Page not found", exact: true }),
        ).toBeVisible();
        await expect(page).toHaveURL(`/ai/settings?workspaceId=${workspace.id}#details`);
        await page.goto(`/ai/generation-analysis?workspaceId=${workspace.id}#details`);
        await expect(page).toHaveURL(`/ai/generation-analysis?workspaceId=${workspace.id}#details`);
        await expect(generate).toHaveAttribute("aria-current", "page");
        await expect(breadcrumb.getByRole("listitem")).toHaveText([zh ? "首页" : "Home", "AI", generationLabel]);
        await expect(page.getByRole("link", { name: zh ? "管理 AI 提供方" : "Manage AI providers" })).toHaveCount(0);
        await page.reload();
        await expect(generate).toHaveAttribute("aria-current", "page");
        await page.goto(`/workspaces?workspaceId=${workspace.id}&tab=ai-providers`);
        await expect(page.getByRole("tab", { name: zh ? "AI 提供方" : "AI providers" })).toHaveAttribute(
            "aria-selected",
            "true",
        );
        await page.goBack();
        if (!zh) {
            await page.getByRole("button", { name: "Toggle sidebar", exact: true }).click();
            await expect(page.locator(".vq-sidebar")).toHaveAttribute("data-collapsed", "true");
            await expect(page.locator('.vq-nav a[href="/ai/history"]')).toHaveAccessibleName("Call history");
        }
    });

    test(`the sidebar account dock includes the unread inbox and header ends with Agent (${language})`, async ({
        page,
    }) => {
        const zh = language === "zh";
        const height = 800;
        await page.setViewportSize({ width: 1280, height });
        await consoleFixture(page, language);
        let unread = 1;
        await page.route("**/api/v1/notifications?*", (route) =>
            route.fulfill({ json: { ...pageData(), unreadCount: unread, readThrough: "inbox-watermark" } }),
        );
        await page.route("**/api/v1/notifications/read-all", (route) => {
            expect(route.request().postDataJSON()).toEqual({ through: "inbox-watermark" });
            unread = 0;
            return route.fulfill({ json: { updated: 1 } });
        });
        await page.goto("/ai/generation-analysis");
        const banner = page.getByRole("banner");
        const agent = banner.getByRole("button", { name: zh ? "打开 Agent 窗口" : "Open Agent window", exact: true });
        const sidebar = page.getByRole("complementary").filter({ has: page.getByRole("link", { name: "VeriQ" }) });
        const account = sidebar.getByRole("button", { name: user.displayName, exact: true });
        const position = async () => {
            const headerBox = await banner.boundingBox();
            const agentBox = await agent.boundingBox();
            const accountBox = await account.boundingBox();
            if (!headerBox || !agentBox || !accountBox) throw new Error("Expected visible header and dock controls");
            expect(headerBox.x + headerBox.width - agentBox.x - agentBox.width).toBeLessThan(30);
            expect(height - accountBox.y - accountBox.height).toBeLessThan(24);
            return accountBox.y;
        };
        const beforeScroll = await position();
        await page.evaluate(() => window.scrollBy(0, 600));
        expect(await position()).toBeCloseTo(beforeScroll, 0);
        await expect(banner.getByRole("button", { name: user.displayName, exact: true })).toHaveCount(0);
        await expect(account.locator("svg")).toHaveCount(0);
        await expect(account.locator(".vq-notification-dot")).toHaveCSS("background-color", "rgb(217, 45, 32)");
        const dotBox = await account.locator(".vq-notification-dot").boundingBox();
        const triggerBox = await account.boundingBox();
        if (!dotBox || !triggerBox) throw new Error("Missing account unread indicator");
        const avatarBox = await account.locator(".vq-avatar").boundingBox();
        if (!avatarBox) throw new Error("Missing account avatar");
        expect(dotBox.x).toBeLessThan(avatarBox.x + avatarBox.width);
        expect(dotBox.x + dotBox.width).toBeGreaterThan(avatarBox.x + avatarBox.width);
        expect(dotBox.y).toBeLessThan(avatarBox.y);
        expect(dotBox.y + dotBox.height).toBeGreaterThan(avatarBox.y);
        expect(dotBox.x).toBeGreaterThanOrEqual(triggerBox.x);
        expect(dotBox.y).toBeGreaterThanOrEqual(triggerBox.y);
        expect(dotBox.x + dotBox.width).toBeLessThanOrEqual(triggerBox.x + triggerBox.width);
        expect(dotBox.y + dotBox.height).toBeLessThanOrEqual(triggerBox.y + triggerBox.height);
        const avatar = account.locator(".vq-avatar");
        const name = account.locator(".vq-user-name");
        const beforeHover = await avatar.boundingBox();
        const nameBeforeHover = await name.boundingBox();
        const accountRow = sidebar.locator(".vq-sidebar-account-row");
        const help = sidebar.getByRole("button", { name: zh ? "帮助" : "Help", exact: true });
        const lightSurface = "rgb(255, 255, 255)";
        const lightHover = "rgb(242, 244, 247)";
        const darkSurface = "oklch(0.21 0.034 264.665)";
        const darkHover = "rgb(38, 50, 68)";
        await account.focus();
        await expect(account).toBeFocused();
        await expect(accountRow).toHaveCSS("background-color", lightSurface);
        await expect(account).toHaveCSS("outline-style", "none");
        await account.blur();
        await account.hover();
        await expect(accountRow).toHaveCSS("background-color", lightHover);
        await help.hover();
        await expect(accountRow).toHaveCSS("background-color", lightHover);
        await expect(help).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        expect(await avatar.boundingBox()).toEqual(beforeHover);
        expect(await name.boundingBox()).toEqual(nameBeforeHover);
        await page.mouse.move(0, 0);
        await expect(accountRow).toHaveCSS("background-color", lightSurface);
        await account.click();
        const menu = page.getByRole("menu");
        await expect(menu).toBeVisible();
        await expect(accountRow).toHaveCSS("background-color", lightHover);
        await page.mouse.move(0, 0);
        const rowBox = await accountRow.boundingBox();
        const menuBox = await menu.boundingBox();
        if (!rowBox || !menuBox) throw new Error("Expected visible account row and menu");
        expect(menuBox.x).toBeCloseTo(rowBox.x, 0);
        expect(menuBox.width).toBeCloseTo(rowBox.width, 0);
        expect(await avatar.boundingBox()).toEqual(beforeHover);
        expect(await name.boundingBox()).toEqual(nameBeforeHover);
        const messages = menu.getByRole("menuitem", { name: zh ? "消息" : "Notifications", exact: true });
        await messages.hover();
        await expect(accountRow).toHaveCSS("background-color", lightHover);
        await expect(messages.locator(".vq-notification-dot")).toHaveCSS("background-color", "rgb(217, 45, 32)");
        await expect(menu.getByRole("menuitem", { name: zh ? "语言" : "Language" })).toBeVisible();
        await expect(menu.getByRole("menuitem", { name: zh ? "退出登录" : "Sign out" })).toBeVisible();
        await messages.press("Enter");
        await expect(page).toHaveURL(/\/notifications$/u);
        const label = zh ? "消息" : "Notifications";
        await expect(page.getByRole("table", { name: label, exact: true })).toBeVisible();
        await expect(page.getByRole("dialog", { name: label, exact: true })).toHaveCount(0);
        await page.getByRole("button", { name: zh ? "全部已读" : "Mark all as read", exact: true }).click();
        await page.getByRole("button", { name: zh ? "确定" : "OK", exact: true }).click();
        await expect(account.locator(".vq-notification-dot")).toHaveCount(0);
        await account.press("Enter");
        await expect(messages.locator(".vq-notification-dot")).toHaveCount(0);
        await page.getByRole("menuitem", { name: zh ? "主题" : "Theme", exact: true }).press("ArrowRight");
        await page.getByRole("menuitemradio", { name: zh ? "深色主题" : "Dark theme", exact: true }).press("Enter");
        await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
        await expect(account).toBeFocused();
        await expect(accountRow).toHaveCSS("background-color", darkSurface);
        await expect(account).toHaveCSS("outline-style", "none");
        await page.mouse.move(1000, 100);
        await expect(account).toBeFocused();
        await expect(accountRow).toHaveCSS("background-color", darkSurface);
        await account.hover();
        await expect(accountRow).toHaveCSS("background-color", darkHover);
        await account.click();
        await expect(menu).toBeVisible();
        await expect(accountRow).toHaveCSS("background-color", darkHover);
        await messages.hover();
        await expect(accountRow).toHaveCSS("background-color", darkHover);
        await page.mouse.move(0, 0);
        await expect(accountRow).toHaveCSS("background-color", darkHover);
        await expect(name).toHaveCSS("color", "rgb(208, 213, 221)");
        await account.click();
        await expect(menu).toBeHidden();
        await page.mouse.move(0, 0);
        await expect(accountRow).toHaveCSS("background-color", darkSurface);

        for (const theme of ["dark", "light"]) {
            const nextLanguage = theme === "dark" ? (zh ? "en" : "zh") : language;
            await account.click();
            await menu.getByRole("menuitem", { name: /^(Language|语言)/ }).hover();
            await page.getByRole("menuitemradio", { name: nextLanguage === "zh" ? "中文" : "English" }).click();
            await expect(page.locator("html")).toHaveAttribute("lang", nextLanguage === "zh" ? "zh-CN" : "en");
            await expect(account).toBeFocused();
            await page.mouse.move(0, 0);
            await expect(accountRow).toHaveCSS("background-color", theme === "dark" ? darkSurface : lightSurface);
            await expect(account).toHaveCSS("outline-style", "none");
            await expect(account).toHaveCSS("border-top-width", "0px");
            if (theme === "dark") {
                await account.click();
                await page.getByRole("menuitem", { name: /^(Theme|主题)$/u }).hover();
                await page.getByRole("menuitemradio", { name: /^(Light theme|浅色主题)$/u }).click();
                await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
            }
        }
    });
}

/**
 * After a selected shared member is disabled it can still be removed from the real device form; saving submits
 * only the remaining valid members and does not automatically add authorization.
 */
test("a device owner can remove a grant for an inactive member", async ({ page }) => {
    await consoleFixture(page);
    const inactive = "33333333-3333-4333-8333-333333333333";
    const current = "44444444-4444-4444-8444-444444444444";
    const id = "55555555-5555-4555-8555-555555555555";
    const base = `/api/v1/workspaces/${workspace.id}`;
    const member = {
        userId: current,
        role: "EDITOR",
        status: "ACTIVE",
        email: "current@example.com",
        displayName: "Current member",
        userDisabled: false,
    };
    let runtime: Runtime = {
        id,
        ownerId: user.id,
        ownerType: "USER",
        workspaceId: workspace.id,
        name: "Test device",
        location: "CONNECTED_LOCAL",
        trustStatus: "USER_REGISTERED",
        status: "OFFLINE",
        capabilities: { os: "linux", arch: "x64", engineVersion: "1.0.0", browsers: [] },
        capabilitiesSource: "DEVICE_REPORTED",
        sharedWithWorkspace: false,
        sharedWithUserIds: [inactive, current],
        allowCredentialDelivery: false,
        canManage: true,
    };
    await page.route(`**${base}/devices?*`, (route) =>
        route.fulfill({ json: pageData([{ ...runtime, runtimeId: id }]) }),
    );
    await page.route(`**${base}/members?*`, (route) => {
        const query = new URL(route.request().url()).searchParams;
        expect(query.get("active")).toBe("true");
        expect(query.get("userDisabled")).toBe("false");
        if (query.has("userIds")) {
            expect(query.get("userIds")).toBe(inactive);
            expect(query.get("size")).toBe("1");
            return route.fulfill({ json: pageData([]) });
        }
        return route.fulfill({ json: pageData([member]) });
    });
    await page.route(`**${base}/devices/${id}/grants`, (route) => {
        const data = route.request().postDataJSON();
        expect(data).toEqual({ workspaceId: workspace.id, userIds: [current], sharedWithWorkspace: false });
        runtime = { ...runtime, sharedWithUserIds: data.userIds };
        return route.fulfill({ json: { ...runtime, runtimeId: id } });
    });
    await page.goto(`/runtimes?workspaceId=${workspace.id}`);
    await page.getByRole("button", { name: "Device sharing" }).click();
    const form = page.getByRole("dialog", { name: "Device sharing" });
    await expect(form.getByRole("checkbox", { name: /Current member/ })).toBeChecked();
    const unavailable = form.getByRole("checkbox", { name: /Unavailable member/ });
    await expect(unavailable).toBeChecked({ timeout: 3000 });
    await unavailable.click();
    await expect(unavailable).toHaveCount(0);
    await form.getByRole("button", { name: "Save sharing" }).click();
    await expect(page.getByRole("dialog", { name: "Operation succeeded" })).toContainText("Sharing updated");
});

for (const language of ["en", "zh"]) {
    test(`password editing is modal and preserves input after rejection (${language})`, async ({ page }) => {
        await consoleFixture(page, language);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        await page.route("**/api/v1/account/password", async (route) => {
            await gate;
            await route.fulfill({
                status: 409,
                json: { error: { code: "PASSWORD_REJECTED", message: "Password rejected" } },
            });
        });
        await page.goto("/account");
        const trigger = page.getByRole("button", {
            name: language === "en" ? "Change password" : "修改密码",
            exact: true,
        });
        const table = page.getByRole("table");
        await expect(table).toBeVisible();
        const before = await table.boundingBox();
        await trigger.click();
        const form = page.getByRole("dialog", {
            name: language === "en" ? "Change password" : "修改密码",
            exact: true,
        });
        await expect(form).toBeVisible();
        await form.locator('input[name="currentPassword"]').fill("previous-secret");
        await form.locator('input[name="newPassword"]').fill("next-secret-1234");
        await form
            .getByRole("button", { name: language === "en" ? "Change password and sign out" : "修改密码并退出登录" })
            .click();
        const result = page.locator(".vq-operation-result");
        await expect(result).toHaveAttribute("data-result", "pending");
        release();
        await expect(result).toHaveAttribute("data-result", "failure");
        await result.getByRole("button", { name: language === "en" ? "OK" : "确定", exact: true }).click();
        await expect(form.locator('input[name="newPassword"]')).toHaveValue("next-secret-1234");
        await page.keyboard.press("Escape");
        await expect(trigger).toBeFocused();
        expect((await table.boundingBox())?.y).toBe(before?.y);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
}
test("provider directory opens creation in a modal and keeps rejected values", async ({ page }) => {
    await consoleFixture(page);
    await page.route("**/ai/providers", async (route) =>
        route.request().method() === "POST"
            ? route.fulfill({
                  status: 403,
                  json: { code: "AI_ENDPOINT_DENIED", message: "AI_ENDPOINT_DENIED" },
              })
            : route.fulfill({ json: pageData() }),
    );
    await page.goto("/workspaces?tab=ai-providers");
    await expect(page.getByRole("table", { name: "Provider", exact: true })).toBeVisible();
    await expect(page.getByLabel("Write-only API key")).toHaveCount(0);
    const trigger = page.getByRole("button", { name: "New provider", exact: true });
    await expect(trigger.locator("svg")).toHaveCSS("width", "16px");
    await expect(trigger.locator("svg")).toHaveCSS("height", "16px");
    await trigger.click();
    const form = page.getByRole("dialog", { name: "New provider", exact: true });
    await expect(form).toBeFocused();
    const providerName = form.getByRole("textbox", { name: "Name", exact: true });
    const titleBox = requirePresent(await form.getByRole("heading", { name: "New provider" }).boundingBox());
    expect(requirePresent(await providerName.boundingBox()).x).toBeCloseTo(titleBox.x, 0);
    await providerName.fill("Example model");
    await form.getByRole("textbox", { name: "Model", exact: true }).fill("example-model");
    await form.getByLabel("Write-only API key").fill("keep-on-failure");
    await form.getByRole("button", { name: "Save provider", exact: true }).click();
    const result = page.locator(".vq-operation-result");
    await expect(result).toHaveAttribute("data-result", "failure");
    await expect(result).toContainText("Check the model endpoint");
    await expect(result).not.toContainText("AI_ENDPOINT_DENIED");
    await page.clock.install({ time: new Date("2026-11-29T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-11-29T00:00:01Z"));
    await result.getByRole("button", { name: "OK", exact: true }).press("Enter");
    await expect(form.getByLabel("Write-only API key")).toHaveValue("keep-on-failure");
    await page.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    await page.clock.runFor(1);
    await expect(trigger).toBeFocused();
});

test("provider creation and editing validate field constraints before saving", async ({ page }) => {
    await consoleFixture(page);
    const providerId = "33333333-3333-4333-8333-333333333333";
    const writes: { method: string; data: Record<string, unknown> }[] = [];
    let provider: Record<string, unknown> | undefined;
    await page.route(new RegExp(`/ai/providers(?:/${providerId})?(?:\\?.*)?$`), (route) => {
        const request = route.request();
        if (request.method() === "GET") {
            const data = new URL(request.url()).pathname.endsWith(providerId)
                ? provider
                : pageData(provider ? [provider] : []);
            return route.fulfill({ json: data });
        }
        const data = request.postDataJSON() as Record<string, unknown>;
        writes.push({ method: request.method(), data });
        const { apiKey: _secret, ...configuration } = data;
        provider = {
            ...configuration,
            id: providerId,
            revision: writes.length,
            keyConfigured: true,
            budget: { estimatedUsedUsd: 0, availableUsd: 1 },
        };
        return route.fulfill({ json: provider });
    });
    await page.goto("/workspaces?tab=ai-providers");
    await page.getByRole("button", { name: "New provider", exact: true }).click();
    const name = page.getByRole("textbox", { name: "Name", exact: true });
    const model = page.getByRole("textbox", { name: "Model", exact: true });
    const endpoint = page.getByRole("textbox", { name: "Base URL", exact: true });
    const apiKey = page.getByLabel("Write-only API key");
    const monthly = page.getByRole("spinbutton", { name: "Monthly budget USD", exact: true });
    const tokens = page.getByRole("spinbutton", { name: "Maximum output tokens", exact: true });
    const save = page.getByRole("button", { name: "Save provider", exact: true });
    const normalBorder = await name.evaluate((input) => getComputedStyle(input).borderTopColor);
    await save.click();
    await expect(name).toBeFocused();
    for (const field of [name, model, apiKey]) await expect(field).toHaveAttribute("aria-invalid", "true");
    expect(writes).toHaveLength(0);
    await expect(name).toHaveCSS("border-top-color", "rgb(166, 45, 45)");
    const nameHint = page.getByText("Use a name that identifies this configuration in the provider list.", {
        exact: true,
    });
    await expect(nameHint).toHaveCSS("color", "rgb(166, 45, 45)");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("combobox", { name: "Adapter", exact: true })).toBeFocused();
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await page.keyboard.press("Shift+Tab");
    await expect(name).toBeFocused();
    await expect(name).not.toHaveAttribute("aria-invalid", "true");
    await expect(name).toHaveCSS("border-top-color", normalBorder);
    await expect(nameHint).not.toHaveCSS("color", "rgb(166, 45, 45)");
    for (const field of [model, apiKey]) await expect(field).toHaveAttribute("aria-invalid", "true");
    await name.fill("   ");
    await model.fill("model-id");
    await apiKey.fill("synthetic-provider-key");
    await endpoint.fill("https://example.test/v1?query=value");
    await monthly.fill("");
    await tokens.fill("32.5");
    await save.click();
    await expect(name).toBeFocused();
    for (const field of [name, endpoint, monthly, tokens]) await expect(field).toHaveAttribute("aria-invalid", "true");
    expect(writes).toHaveLength(0);
    await name.fill("Provider fixture");
    await expect(name).toBeFocused();
    await expect(name).not.toHaveAttribute("aria-invalid", "true");
    await expect(name).toHaveCSS("border-top-color", normalBorder);
    await expect(nameHint).not.toHaveCSS("color", "rgb(166, 45, 45)");
    for (const field of [endpoint, monthly, tokens]) await expect(field).toHaveAttribute("aria-invalid", "true");
    await endpoint.fill("http://127.0.0.1:14999/v1");
    await monthly.fill("0");
    await tokens.fill("32");
    await name.press("Enter");
    const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    await expect(result).toBeVisible();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
        method: "POST",
        data: { monthlyBudgetUsd: 0, maxOutputTokens: 32, apiKey: "synthetic-provider-key" },
    });
    await result.getByRole("button", { name: "OK", exact: true }).click();
    const edit = page.getByRole("dialog", { name: "Edit · Provider fixture", exact: true });
    await expect(edit).toBeVisible();
    await expect(apiKey).toHaveValue("");
    await endpoint.fill("ftp://example.test/v1");
    await tokens.fill("128001");
    await save.click();
    await expect(endpoint).toHaveAttribute("aria-invalid", "true");
    await expect(tokens).toHaveAttribute("aria-invalid", "true");
    await expect(apiKey).not.toHaveAttribute("aria-invalid", "true");
    expect(writes).toHaveLength(1);
    await endpoint.fill("https://example.test/v1");
    await tokens.fill("128000");
    await save.click();
    await expect(result).toBeVisible();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({ method: "PUT", data: { maxOutputTokens: 128000 } });
    expect(writes[1]?.data).not.toHaveProperty("apiKey");
});
/**
 * Focus restoration after form unmount may land after the user's next action; check the focus in the filter
 * submenu and search box separately, and verify the menu exits level by level.
 */
test("closing a provider form preserves focus in a newly opened filter submenu and search field", async ({ page }) => {
    await consoleFixture(page);
    await page.goto("/workspaces?tab=ai-providers");
    const panel = page.getByRole("tabpanel", { name: "AI providers", exact: true });
    const create = panel.getByRole("button", { name: "New provider", exact: true });
    const form = page.getByRole("dialog", { name: "New provider", exact: true });
    const filter = panel.getByRole("button", { name: "Filter", exact: true });
    await create.press("Enter");
    await expect(form).toBeFocused();
    await page.clock.install({ time: new Date("2026-11-29T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-11-29T00:00:01Z"));
    await page.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    await filter.press("Enter");
    const adapter = page.getByRole("menuitem", { name: "Adapter", exact: true });
    await adapter.press("ArrowRight");
    const all = page.getByRole("menuitemradio", { name: "All", exact: true });
    await expect(all).toBeFocused();
    await page.clock.runFor(1);
    await expect(all).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(adapter).toBeFocused();
    await page.keyboard.press("Escape");
    await page.clock.runFor(1);
    await expect(filter).toBeFocused();

    await create.press("Enter");
    await expect(form).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    const search = panel.getByRole("searchbox", { name: "Search providers", exact: true });
    await search.fill("example");
    await page.clock.runFor(1);
    await expect(search).toBeFocused();
});

test("administrator creation uses a centered modal and restores focus", async ({ page }) => {
    await consoleFixture(page);
    await page.goto("/admin/users");
    const trigger = page.getByRole("button", { name: "Create user", exact: true });
    await trigger.click();
    const form = page.getByRole("dialog", { name: "Create user", exact: true });
    await expect(form).toHaveClass(/vq-workspace-dialog/);
    const email = form.getByRole("textbox", { name: "Email", exact: true });
    const name = form.getByRole("textbox", { name: "Display name", exact: true });
    const password = form.getByLabel("Initial password (at least 12 characters)");
    await expect(form).toBeFocused();
    await email.fill("invalid");
    await name.fill("   ");
    await password.pressSequentially("short");
    await page.getByRole("button", { name: "Create user", exact: true }).last().click();
    for (const field of [email, name, password]) {
        await expect(field).toHaveAttribute("aria-invalid", "true");
        await expect(field).toHaveCSS("border-top-color", "rgb(166, 45, 45)");
    }
    const hint = form.getByText("Other members see this name.", { exact: true });
    await expect(hint).toHaveCSS("color", "rgb(166, 45, 45)");
    await expect(hint).toHaveCSS("font-size", "12px");
    await name.focus();
    await expect(name).not.toHaveAttribute("aria-invalid");
    await expect(hint).not.toHaveCSS("color", "rgb(166, 45, 45)");
    await expect(page.locator(".vq-operation-result")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
});

test("administrator users keep the initial row, pinned actions and backend filter reset", async ({ page }) => {
    await consoleFixture(page, "zh");
    const directory = { ...user, displayName: "用于验证固定边列和完整显示名称的管理员".repeat(5) };
    const searchLabel = "搜索邮箱或显示名称";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const requests: URLSearchParams[] = [];
    await page.route("**/api/v1/admin/users?*", async (route) => {
        const query = new URL(route.request().url()).searchParams;
        requests.push(query);
        await gate;
        const records = query.get("q") === "absent" ? [] : [directory];
        await route.fulfill({ json: { ...pageData(records), size: Number(query.get("size")) } });
    });
    await page.goto("/admin/users");
    const spinner = page.getByRole("main").getByRole("status", { name: "正在加载", exact: true });
    try {
        await expect(spinner.locator("svg")).toBeVisible();
        await expect(spinner).toHaveText("");
    } finally {
        release();
    }
    const table = page.getByRole("table", { name: "全部用户", exact: true });
    await expect(table.getByRole("columnheader")).toHaveCount(7);
    const row = table.getByRole("row").filter({ hasText: directory.displayName });
    await expect(row).toHaveCSS("height", "48px");
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(table.getByRole("columnheader").nth(3)).toHaveText("角色");
    await expect(row.getByRole("cell").nth(3)).toHaveText("系统管理员");
    await expect(table.getByRole("columnheader", { name: "启用状态", exact: true })).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "管理员权限", exact: true })).toBeVisible();
    await expect(row.getByRole("switch", { name: `${directory.displayName}的启用状态` })).toBeChecked();
    await expect(row.getByRole("switch", { name: `${directory.displayName}的管理员权限` })).toBeChecked();
    await expect(table.getByRole("columnheader").first()).toHaveCSS("position", "sticky");
    await expect(table.getByRole("columnheader").nth(1)).toHaveCSS("position", "sticky");
    await expect(table.getByRole("columnheader").last()).toHaveCSS("position", "sticky");
    await expect(row.getByRole("cell").last()).toHaveCSS("padding-right", "12px");
    await page.getByRole("combobox", { name: "每页用户数" }).click();
    await page.getByRole("option", { name: "5", exact: true }).click();
    await expect.poll(() => requests.at(-1)?.get("size")).toBe("5");
    const search = page.getByRole("searchbox", { name: searchLabel });
    const filter = page.getByRole("button", { name: "筛选", exact: true });
    await search.fill("owner");
    await filter.click();
    const status = page.getByRole("menuitem", { name: "账号状态", exact: true });
    await status.hover();
    await page.getByRole("menuitemradio", { name: "已启用", exact: true }).click();
    await expect.poll(() => requests.at(-1)?.get("q")).toBe("owner");
    expect(requests.at(-1)?.get("disabled")).toBe("false");
    await page.keyboard.press("Escape");
    await page.getByRole("menuitem", { name: "权限", exact: true }).hover();
    await page.getByRole("menuitemcheckbox", { name: "系统管理员", exact: true }).click();
    await expect.poll(() => requests.at(-1)?.get("permissions")).toBe("administrator");
    expect(requests.at(-1)?.get("disabled")).toBe("false");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(filter).toBeFocused();
    await page.getByRole("button", { name: "查看全部", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect.poll(() => requests.at(-1)?.get("q")).toBeNull();
    expect(Object.fromEntries(requests.at(-1) ?? [])).toEqual({ page: "1", size: "5" });
    await search.fill("absent");
    await search.press("Enter");
    await expect.poll(() => requests.at(-1)?.get("q")).toBe("absent");
    const empty = table.getByRole("cell", { name: "暂无数据", exact: true });
    await expect(empty).toHaveAttribute("colspan", "7");
    await expect(table.getByRole("row").nth(1)).toHaveCSS("height", "48px");
});

test("user directory displays an avatar and changes access only after server confirmation", async ({ page }) => {
    await consoleFixture(page);
    const target = {
        ...user,
        id: "77777777-7777-4777-8777-777777777777",
        email: "member@example.com",
        displayName: "Directory member",
        systemAdmin: false,
    };
    const changes: Record<string, boolean>[] = [];
    let rejectAdminChange = false;
    await page.route("**/api/v1/admin/users?*", (route) => route.fulfill({ json: pageData([user, target]) }));
    await page.route(`**/api/v1/admin/users/${target.id}`, (route) => {
        expect(route.request().method()).toBe("PATCH");
        const change = route.request().postDataJSON();
        changes.push(change);
        if (rejectAdminChange)
            return route.fulfill({
                status: 409,
                json: { code: "LAST_ADMIN", message: "Create another enabled system administrator first" },
            });
        Object.assign(target, change);
        return route.fulfill({ json: target });
    });
    await page.goto("/admin/users");
    await expect(page.getByRole("heading", { name: "Users" })).toHaveClass(/vq-visually-hidden/);
    await expect(page.getByRole("button", { name: "Create user", exact: true }).locator("svg")).toBeVisible();
    const directorySurface = page.getByRole("form", { name: "User list filters" });
    const assertSurface = async () => {
        await expect(directorySurface).toHaveCSS("padding", "0px");
        await expect(directorySurface).toHaveCSS("border-top-width", "0px");
        await expect(directorySurface).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    };
    await assertSurface();
    const self = page.getByRole("row").filter({ hasText: user.displayName });
    await expect(self.getByRole("switch", { name: "Enabled for Owner" })).toBeDisabled();
    await expect(self.getByRole("switch", { name: "Administrator permission for Owner" })).toBeDisabled();
    await expect(self.getByRole("button", { name: "Reset link", exact: true })).toBeDisabled();
    await expect(self.getByRole("button", { name: "Revoke sessions", exact: true })).toBeDisabled();
    const row = page.getByRole("row").filter({ hasText: target.displayName });
    const identity = row.getByRole("cell").nth(1);
    await expect(identity.locator(".vq-avatar")).toHaveCSS("border-radius", "50%");
    await expect(identity).not.toContainText(target.email);
    await identity.getByText(target.displayName, { exact: true }).hover();
    await expect(page.getByRole("tooltip")).toHaveText(`${target.displayName} · ${target.id}`);

    const enabled = row.getByRole("switch", { name: `Enabled for ${target.displayName}` });
    const admin = row.getByRole("switch", { name: `Administrator permission for ${target.displayName}` });
    const role = row.getByRole("cell").nth(3);
    await expect(enabled).toBeChecked();
    await expect(admin).not.toBeChecked();
    await expect(role).toHaveText("Standard user");
    for (const control of [enabled, admin, self.getByRole("switch").first()]) {
        const metrics = await control.evaluate((element) => {
            const { width, height } = element.getBoundingClientRect();
            const thumb = getComputedStyle(element, "::before");
            return {
                width,
                height,
                font: parseFloat(getComputedStyle(element).fontSize),
                thumbWidth: parseFloat(thumb.width),
                thumbHeight: parseFloat(thumb.height),
                left: parseFloat(thumb.insetInlineStart),
            };
        });
        expect(metrics.height).toBe(metrics.font);
        expect(metrics.width).toBeCloseTo(metrics.height * 2.2, 1);
        expect(metrics.thumbWidth).toBeCloseTo(metrics.height * 1.2, 1);
        expect(metrics.thumbHeight).toBeCloseTo(metrics.height * 0.8, 1);
        expect(metrics.left).toBeCloseTo(metrics.height * ((await control.isChecked()) ? 0.9 : 0.1), 1);
    }
    const assertSwitchColors = async () => {
        const color = (switchElement: Element) => getComputedStyle(switchElement).backgroundColor;
        const on = await enabled.evaluate(color);
        const off = await admin.evaluate(color);
        expect(on).not.toBe("rgba(0, 0, 0, 0)");
        expect(off).not.toBe("rgba(0, 0, 0, 0)");
        expect(on).not.toBe(off);
    };
    await assertSwitchColors();
    const result = page.locator(".vq-operation-result");
    const acknowledge = async (message: string) => {
        await expect(result).toContainText(message);
        await result.getByRole("button", { name: "OK" }).click();
    };
    const askForChange = async (control: typeof enabled, title: string) => {
        const button = await control.elementHandle();
        const previousState = await button.getAttribute("aria-checked");
        const writes = changes.length;
        await control.click();
        const dialog = page.getByRole("dialog", { name: title, exact: true });
        await expect(dialog).toContainText(target.displayName);
        expect(await button.getAttribute("aria-checked")).toBe(previousState);
        expect(changes).toHaveLength(writes);
        return dialog;
    };
    const confirm = async (control: typeof enabled, title: string) => {
        const dialog = await askForChange(control, title);
        await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
    };
    const cancel = async (control: typeof enabled, title: string) => {
        const dialog = await askForChange(control, title);
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(control).toBeFocused();
    };
    await cancel(enabled, "Disable user");
    await confirm(enabled, "Disable user");
    await acknowledge("User disabled");
    await expect(enabled).not.toBeChecked();
    await expect(row.getByRole("button", { name: "Reset link" })).toBeDisabled();
    await confirm(enabled, "Enable user");
    await acknowledge("User enabled");
    await expect(enabled).toBeChecked();
    await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
    await assertSurface();
    await assertSwitchColors();
    await cancel(admin, "Grant administrator permission");
    await confirm(admin, "Grant administrator permission");
    await acknowledge("System administrator permission granted");
    await expect(admin).toBeChecked();
    await expect(role).toHaveText("System administrator");
    rejectAdminChange = true;
    await confirm(admin, "Remove administrator permission");
    await acknowledge("Create another enabled system administrator first");
    await expect(admin).toBeChecked();
    await expect(role).toHaveText("System administrator");
    rejectAdminChange = false;
    await confirm(admin, "Remove administrator permission");
    await acknowledge("System administrator permission removed");
    await expect(admin).not.toBeChecked();
    await expect(role).toHaveText("Standard user");
    expect(changes).toEqual([
        { disabled: true },
        { disabled: false },
        { systemAdmin: true },
        { systemAdmin: false },
        { systemAdmin: false },
    ]);
});

test("an unnamed audit actor keeps its full identifier on keyboard selection and review", async ({ page }) => {
    await consoleFixture(page);
    await page.route("**/api/v1/admin/audit/options?*", (route) =>
        route.fulfill({ json: pageData([{ id: user.id, name: null }]) }),
    );
    await page.route("**/api/v1/admin/audit?*", (route) =>
        route.fulfill({ json: { ...pageData(), daily: [], trend: { unit: "day", points: [] } } }),
    );
    await page.goto("/admin/audit");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Filter audit records", exact: true });
    const actor = dialog.getByRole("combobox", { name: "Select audit actor" });
    await actor.click();
    await expect(dialog.getByRole("option")).toHaveText([user.id.slice(-12)]);
    await actor.press("ArrowDown");
    await expect(page.getByRole("tooltip")).toHaveText(user.id);
    await actor.press("Enter");
    await actor.press("Escape");
    const tag = dialog.locator("[data-vq-selection-tag]");
    await expect(tag).toHaveText(user.id.slice(-12));
    await actor.press("Shift+Tab");
    await expect(tag.getByRole("button")).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(tag.locator(":scope > span")).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveText(user.id);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(tag.locator(":scope > span")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("button", { name: "Filter", exact: true })).toBeFocused();
});

test("administrator audit keeps the table during loading and clears backend filters", async ({ page }) => {
    await consoleFixture(page);
    const audit = {
        id: "44444444-4444-4444-8444-444444444444",
        createdAt: "2026-01-01T00:00:00Z",
        action: "workspace.role_policy_updated",
        actorId: user.id,
        actorName: user.displayName,
        targetId: workspace.id,
        targetLabel: workspace.key,
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        source: "domain",
        outcome: "success",
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const requests: URLSearchParams[] = [];
    const optionRequests: URLSearchParams[] = [];
    await page.route("**/api/v1/admin/audit/options?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        optionRequests.push(params);
        const option =
            params.get("field") === "workspace"
                ? { id: workspace.id, name: workspace.name }
                : { id: user.id, name: user.displayName };
        const term = params.get("q")?.toLowerCase() ?? "";
        const matches = option.name.toLowerCase().includes(term) || option.id === term;
        return route.fulfill({ json: pageData(matches ? [option] : []) });
    });
    await page.route("**/api/v1/admin/audit?*", async (route) => {
        const query = new URL(route.request().url()).searchParams;
        requests.push(query);
        const unmatched = query.get("q") === "no match";
        if (unmatched) await gate;
        const records = unmatched ? [] : [audit];
        const counts = records.length ? (query.has("actorId") ? [0, 3, 6] : [8, 14, 2]) : [0, 0, 0];
        const daily = counts.map((count, index) => ({ date: `2026-01-0${index + 1}`, count }));
        const points = daily.map(({ date, count }) => ({ at: date + "T00:00:00Z", count }));
        await route.fulfill({
            json: { ...pageData(records), size: Number(query.get("size")), daily, trend: { unit: "day", points } },
        });
    });
    await page.goto("/admin/audit");
    const table = page.getByRole("table", { name: "Operation audit", exact: true });
    await expect(page.getByRole("heading", { name: "Operation audit", level: 1 })).toHaveCSS(
        "clip",
        "rect(0px, 0px, 0px, 0px)",
    );
    await expect(table.getByRole("columnheader")).toHaveText([
        "#",
        "Workspace",
        "Operation",
        "Actor",
        "Target",
        "Source",
        "Outcome",
        "Time",
    ]);
    const outcomeHeader = table.getByRole("columnheader", { name: "Outcome", exact: true });
    await expect(outcomeHeader).toHaveCSS("text-align", "center");
    await expect(table.getByRole("cell", { name: "Succeeded" })).toHaveCSS("text-align", "center");
    const chart = page.getByRole("region", { name: "Audit activity", exact: true });
    const area = chart.locator(".recharts-area-area");
    await expect(area).toBeVisible();
    const row = table.getByRole("row").nth(1);
    for (const [index, name, code] of [
        [1, workspace.name, workspace.id],
        [3, user.displayName, user.id],
        [4, workspace.key, workspace.id],
    ] as const) {
        const cell = row.getByRole("cell").nth(index);
        await expect(cell).toHaveText(name);
        await cell.getByText(name, { exact: true }).hover();
        await expect(page.getByRole("tooltip")).toHaveText(code);
    }
    await row.getByRole("cell").first().hover();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    const download = page.getByRole("button", { name: "Download", exact: true });
    const [file] = await Promise.all([page.waitForEvent("download"), download.click()]);
    const sheet = await tableDownload(page, file);
    const cells = sheet.flat().join("\n");
    expect(sheet[0]).toEqual(["Workspace", "Operation", "Actor", "Target", "Source", "Outcome", "Time"]);
    expect(cells).toContain(workspace.name);
    expect(cells).toContain(user.displayName);
    for (const id of [audit.id, user.id, workspace.id]) expect(cells).not.toContain(id);
    await page.setViewportSize({ width: 1280, height: 800 });
    const moved = await table.evaluate((element) => {
        const [first, second, middle] = element.querySelectorAll("th");
        const last = element.querySelector("th:last-child");
        const scroll = element.parentElement;
        if (!scroll || !first || !second || !middle || !last) throw new Error("Expected the complete audit table");
        scroll.style.maxInlineSize = "32rem";
        scroll.scrollLeft = 0;
        const cells = [first, second, middle, last];
        const start = cells.map((item) => item.getBoundingClientRect().left);
        scroll.scrollLeft = scroll.scrollWidth;
        const end = cells.map((item) => item.getBoundingClientRect().left);
        scroll.style.removeProperty("max-inline-size");
        scroll.scrollLeft = 0;
        return end.map((value, index) => Math.round(value - start[index]));
    });
    expect(moved[0]).toBe(0);
    expect(moved[1]).toBe(0);
    expect(moved[2]).toBeLessThan(0);
    expect(moved[3]).toBeLessThan(0);

    await expect(chart.locator(".recharts-responsive-container")).toHaveCSS("height", "250px");
    await expect(page.getByText("Daily counts", { exact: true })).toHaveCount(0);
    const [chartBox, tableBox] = await Promise.all([chart.boundingBox(), table.boundingBox()]);
    if (!chartBox || !tableBox) throw new Error("Expected visible chart and audit table");
    expect(chartBox.y + chartBox.height).toBeLessThan(tableBox.y);
    const initialArea = await area.getAttribute("d");
    if (!initialArea) throw new Error("Expected a gradient area for the initial results");
    const filter = page.getByRole("button", { name: "Filter", exact: true });
    await filter.click();
    const dialog = page.getByRole("dialog", { name: "Filter audit records", exact: true });
    await expect(dialog).toBeVisible();
    const workspaceFilter = dialog.getByRole("combobox", { name: "Select Workspace", exact: true });
    const actor = dialog.getByRole("combobox", { name: "Select audit actor", exact: true });
    const source = dialog.getByRole("combobox", { name: "Source", exact: true });
    const outcome = dialog.getByRole("combobox", { name: "Outcome", exact: true });
    const startCalendar = dialog.getByRole("button", { name: /^Select start date/u });
    const endCalendar = dialog.getByRole("button", { name: /^Select end date/u });
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
    const apply = dialog.getByRole("button", { name: "Apply filters", exact: true });
    const dates = dialog.locator(".vq-audit-date-control");
    const selectors = dialog.locator(".vq-workspace-picker");
    const [workspaceBox, actorBox, startBox, endBox, calendarBox, sourceBox, outcomeBox, cancelBox, applyBox] =
        await Promise.all(
            [
                selectors.nth(0),
                selectors.nth(1),
                dates.first(),
                dates.last(),
                endCalendar,
                selectors.nth(2),
                selectors.nth(3),
                cancel,
                apply,
            ].map((control) => control.boundingBox()),
        );
    if (
        !workspaceBox ||
        !actorBox ||
        !startBox ||
        !endBox ||
        !calendarBox ||
        !sourceBox ||
        !outcomeBox ||
        !cancelBox ||
        !applyBox
    ) {
        throw new Error("Expected the complete audit filter layout");
    }
    expect(actorBox.y).toBeCloseTo(workspaceBox.y, 0);
    expect(startBox.y).toBeGreaterThanOrEqual(workspaceBox.y + workspaceBox.height);
    expect(endBox.y).toBeCloseTo(startBox.y, 0);
    expect(calendarBox.y + calendarBox.height / 2).toBeCloseTo(startBox.y + startBox.height / 2, 0);
    expect(outcomeBox.y).toBeCloseTo(sourceBox.y, 0);
    expect(sourceBox.y).toBeGreaterThanOrEqual(startBox.y + startBox.height);
    expect(cancelBox.y).toBeCloseTo(applyBox.y, 0);
    expect(applyBox.y).toBeGreaterThanOrEqual(sourceBox.y + sourceBox.height);
    expect(startBox.x).toBeCloseTo(workspaceBox.x, 0);
    expect(sourceBox.x).toBeCloseTo(workspaceBox.x, 0);
    expect(endBox.x).toBeCloseTo(actorBox.x, 0);
    expect(outcomeBox.x).toBeCloseTo(actorBox.x, 0);
    expect(endBox.x + endBox.width).toBeCloseTo(actorBox.x + actorBox.width, 0);
    expect(outcomeBox.x + outcomeBox.width).toBeCloseTo(actorBox.x + actorBox.width, 0);
    expect(calendarBox.x + calendarBox.width).toBeLessThanOrEqual(endBox.x + endBox.width);
    expect(applyBox.x + applyBox.width).toBeCloseTo(outcomeBox.x + outcomeBox.width, 0);
    for (const box of [workspaceBox, actorBox, sourceBox, outcomeBox]) expect(box.width).toBeGreaterThan(230);
    expect(startBox.width).toBeGreaterThan(210);
    expect(endBox.width).toBeCloseTo(startBox.width, 0);
    await source.click();
    await expect(dialog.getByRole("option")).toHaveText(["Business operation", "Browser interface", "Desktop local"]);
    await dialog.getByRole("option", { name: "Desktop local", exact: true }).click();
    await dialog.getByRole("option", { name: "Business operation", exact: true }).click();
    const selectedSources = dialog.getByRole("list", { name: "Source", exact: true });
    await expect(selectedSources).toContainText("Desktop local");
    await workspaceFilter.fill("Example");
    await dialog.getByRole("option", { name: workspace.name, exact: true }).click();
    await expect(selectedSources).not.toContainText("Desktop local");
    await expect(selectedSources).toContainText("Business operation");
    await actor.fill(user.displayName);
    await dialog.getByRole("option", { name: user.displayName, exact: true }).click();
    expect(optionRequests.some((params) => params.get("q") === "Example")).toBe(true);
    expect(
        optionRequests.some(
            (params) => params.get("q") === user.displayName && params.get("workspaceId") === workspace.id,
        ),
    ).toBe(true);
    await source.click();
    await expect(dialog.getByRole("option")).toHaveText(["Business operation", "Browser interface"]);
    await outcome.click();
    await page.getByRole("option", { name: "Succeeded", exact: true }).click();
    await expect(startCalendar.locator("svg")).toBeVisible();
    await expect(endCalendar.locator("svg")).toBeVisible();
    const datePopup = page.locator(".vq-audit-calendar");
    const today = datePopup.locator("[data-today]");
    const monthDays = datePopup.locator(".react-aria-CalendarCell:not([data-outside-month])");
    await startCalendar.click();
    await expect(datePopup.getByRole("dialog")).toHaveAccessibleName(/Select start date/);
    await expect(today).toHaveCSS("height", "24px");
    await today.click();
    await expect(datePopup).toHaveCount(0);
    await endCalendar.click();
    await expect(datePopup.getByRole("dialog")).toHaveAccessibleName(/Select end date/);
    await today.click();
    const requestCount = requests.length;
    const normalBorder = await dates.first().evaluate((field) => getComputedStyle(field).borderTopColor);
    const errorBorder = "rgb(166, 45, 45)";
    await apply.click();
    await expect(dialog).toBeVisible();
    await expect(dates.first()).toHaveCSS("border-top-color", errorBorder);
    await expect(dates.last()).toHaveCSS("border-top-color", errorBorder);
    const dateError = dialog.getByRole("alert");
    await expect(dateError).toHaveText(["Start date must be before the end date"]);
    expect(requests).toHaveLength(requestCount);

    await endCalendar.click();
    await expect(dateError).toHaveCount(0);
    await expect(dates.last()).toHaveCSS("border-top-color", normalBorder);
    await datePopup.getByRole("button", { name: "Previous month" }).click();
    await monthDays.last().click();
    await apply.click();
    await expect(dateError).toHaveText(["Start date must be before the end date"]);
    await expect(dates.first()).toHaveCSS("border-top-color", errorBorder);
    await expect(dates.last()).toHaveCSS("border-top-color", errorBorder);
    expect(requests).toHaveLength(requestCount);

    await endCalendar.click();
    await datePopup.getByRole("button", { name: "Next month" }).click();
    await datePopup.getByRole("button", { name: "Next month" }).click();
    await monthDays.first().click();
    await expect(dateError).toHaveCount(0);
    const clearDates = dialog.getByRole("button", { name: "Clear dates", exact: true });
    await expect(clearDates).toBeVisible();
    const [clearDatesBox, applyWithDatesBox] = await Promise.all([clearDates.boundingBox(), apply.boundingBox()]);
    if (!clearDatesBox || !applyWithDatesBox) throw new Error("Expected the audit filter action row");
    expect(clearDatesBox.y).toBeCloseTo(applyWithDatesBox.y, 0);
    expect((await dates.first().boundingBox())?.width).toBeCloseTo(startBox.width, 0);
    expect(requests.at(-1)?.has("source")).toBe(false);
    await expect(area).toHaveAttribute("d", initialArea);
    await apply.click();
    await expect(dialog).toHaveCount(0);
    await expect(filter).toBeFocused();
    await expect.poll(() => requests.at(-1)?.get("actorId")).toBe(user.id);
    expect(requests.at(-1)?.get("workspaceId")).toBe(workspace.id);
    expect(requests.at(-1)?.get("source")).toBe("domain");
    expect(requests.at(-1)?.get("outcome")).toBe("success");
    expect(requests.at(-1)?.has("fromAt")).toBe(true);
    expect(requests.at(-1)?.has("toAt")).toBe(true);
    await expect(area).not.toHaveAttribute("d", initialArea);
    const filteredArea = await area.getAttribute("d");
    if (!filteredArea) throw new Error("Expected a gradient area for the filtered results");
    await filter.click();
    await expect(dialog.getByRole("list", { name: "Actor", exact: true })).toContainText(user.displayName);
    await source.click();
    await page.getByRole("option", { name: "Browser interface", exact: true }).click();
    await cancel.click();
    await expect(dialog).toHaveCount(0);
    expect(requests.at(-1)?.get("source")).toBe("domain");
    const search = page.getByRole("searchbox", { name: "Search audit operations" });
    await search.fill("no match");
    const loading = table.getByRole("row").nth(1);
    const spinner = loading.getByRole("status", { name: "Loading VeriQ…" });
    try {
        await expect(download).toBeDisabled();
        await expect(table.getByRole("columnheader", { name: "Operation", exact: true })).toBeVisible();
        await expect(spinner.locator("svg")).toBeVisible();
        await expect(spinner).toHaveText("");
        await expect(loading).toHaveCSS("height", "48px");
    } finally {
        release();
    }
    await expect(table.getByRole("cell", { name: "No data" })).toBeVisible();
    await expect(download).toBeDisabled();
    await expect(outcomeHeader).toHaveCSS("text-align", "center");
    await expect(chart).toBeVisible();
    await expect(area).toBeAttached();
    await expect(area).not.toHaveAttribute("d", filteredArea);
    expect(requests.at(-1)?.get("q")).toBe("no match");
    expect(requests.at(-1)?.get("actorId")).toBe(user.id);
    await expect(table.getByRole("row").nth(1)).toHaveCSS("height", "48px");
    await page.locator(".vq-data-table-toolbar").getByRole("button", { name: "All", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(table.getByRole("cell", { name: "Succeeded" })).toBeVisible();
    expect(Object.fromEntries(requests.at(-1) ?? [])).toEqual({ page: "1", size: "10", period: "ALL" });
    await expect(area).toHaveAttribute("d", initialArea);
    await page.getByRole("complementary").getByRole("button", { name: user.displayName, exact: true }).click();
    await page.getByRole("menuitem", { name: "Language", exact: true }).hover();
    await page.getByRole("menuitemradio", { name: "中文", exact: true }).click();
    const localized = page.getByRole("table", { name: "操作审计", exact: true });
    await expect(localized.getByRole("columnheader")).toHaveText([
        "#",
        "工作区",
        "操作",
        "操作人",
        "目标",
        "来源",
        "结果",
        "时间",
    ]);
    await expect(localized.getByRole("cell", { name: "成功" })).toBeVisible();
    await expect(
        page.locator(".vq-data-table-toolbar").getByRole("button", { name: "查看全部", exact: true }),
    ).toBeVisible();

    await page.route(`**/api/v1/workspaces/${workspace.id}/audit?*`, (route) =>
        route.fulfill({
            json: { ...pageData([{ ...audit, targetId: "legacy-reference", targetLabel: null }]), daily: [] },
        }),
    );
    await page.goto(`/reports/audit?workspaceId=${workspace.id}`);
    const scoped = page.getByRole("table", { name: "Operation audit", exact: true });
    const scopedRow = scoped.getByRole("row").nth(1);
    await expect(scopedRow.getByRole("cell").nth(1)).toHaveText(workspace.name);
    await expect(scopedRow.getByRole("cell").nth(4)).toHaveText("legacy-reference");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const fixedWorkspace = page
        .getByRole("dialog", { name: "Filter audit records" })
        .getByRole("combobox", { name: "Select Workspace", exact: true });
    await expect(fixedWorkspace).toBeDisabled();
    await expect(fixedWorkspace).toHaveValue(workspace.name);
});
test("viewer sees provider directory without write controls", async ({ page }) => {
    await consoleFixture(page, "en", "VIEWER");
    await page.goto("/workspaces?tab=ai-providers");
    await expect(page.getByRole("table", { name: "Provider", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "New provider", exact: true })).toHaveCount(0);
    await expect(page.getByText("Provider configuration is read-only.", { exact: true })).toBeVisible();
});

test("native sign-in constraints highlight the existing hints without submitting", async ({ page }) => {
    await consoleFixture(page);
    await page.route("**/api/v1/me", (route) => route.fulfill({ status: 401, json: { code: "UNAUTHORIZED" } }));
    let attempts = 0;
    await page.route("**/api/v1/login", (route) => {
        attempts++;
        return route.fulfill({ status: 401, json: { code: "UNAUTHORIZED" } });
    });
    await page.goto("/login");
    const email = page.getByRole("textbox", { name: "Email", exact: true });
    const password = page.getByLabel("Password");
    const submit = page.getByRole("button", { name: "Sign in", exact: true });
    const hint = page.getByText("Enter the email address used to sign in to VeriQ.", { exact: true });
    await email.focus();
    const focusColor = await email.evaluate((input) => getComputedStyle(input).borderTopColor);
    await submit.click();
    await expect(email).toBeFocused();
    await expect(email).toHaveAttribute("aria-invalid", "true");
    await expect(password).toHaveAttribute("aria-invalid", "true");
    await expect(email).toHaveCSS("border-top-color", "rgb(166, 45, 45)");
    await expect(hint).toHaveCSS("color", "rgb(166, 45, 45)");
    // Leave through the preceding language control so the password error remains untouched.
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByRole("button", { name: "English", exact: true })).toBeFocused();
    await expect(email).toHaveAttribute("aria-invalid", "true");
    await page.keyboard.press("Tab");
    await expect(email).toBeFocused();
    await expect(email).not.toHaveAttribute("aria-invalid", "true");
    await expect(email).toHaveCSS("border-top-color", focusColor);
    await expect(hint).not.toHaveCSS("color", "rgb(166, 45, 45)");
    await expect(password).toHaveAttribute("aria-invalid", "true");
    await email.fill("invalid-email");
    await password.fill("synthetic-password");
    await submit.click();
    await expect(email).toBeFocused();
    await expect(email).toHaveAttribute("aria-invalid", "true");
    await expect(email).toHaveAccessibleDescription("Enter the email address used to sign in to VeriQ.");
    expect(attempts).toBe(0);
    await email.fill("owner@example.com");
    await expect(email).toBeFocused();
    await expect(email).not.toHaveAttribute("aria-invalid", "true");
    await expect(email).toHaveCSS("border-top-color", focusColor);
    await expect(hint).not.toHaveCSS("color", "rgb(166, 45, 45)");
    await submit.click();
    await expect.poll(() => attempts).toBe(1);
});

test("catalog creation marks custom format errors in the original hints", async ({ page }) => {
    await consoleFixture(page);
    await page.goto(`/resources/element-catalogs?workspaceId=${workspace.id}`);
    await page.getByRole("button", { name: "New element catalog", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New element catalog", exact: true });
    const key = dialog.getByRole("textbox", { name: "Key", exact: true });
    const name = dialog.getByRole("textbox", { name: "Name", exact: true });
    const hints = dialog.locator(".vq-field-hint");
    await expect(key).toBeVisible();
    const originalHints = await hints.allTextContents();
    await key.fill("not a resource key");
    await name.fill("   ");
    await dialog.getByRole("button", { name: "Create resource", exact: true }).click();
    await expect(key).toHaveAttribute("aria-invalid", "true");
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await expect(hints).toHaveText(originalHints);
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await key.focus();
    await expect(key).not.toHaveAttribute("aria-invalid", "true");
    await expect(name).toHaveAttribute("aria-invalid", "true");
});

for (const locale of ["en", "zh"]) {
    test(`every visible adapter and credential control has localized guidance below it (${locale})`, async ({
        page,
    }) => {
        const en = locale === "en";
        await consoleFixture(page, locale);
        await page.goto(`/workspaces?tab=auth-credentials&workspaceId=${workspace.id}`);
        const form = page.locator(".vq-identity-form:visible");
        const choices = form.getByRole("combobox");
        const choose = async (index: number, name: string) => {
            await choices.nth(index).click();
            const option = page.getByRole("option", { name, exact: true });
            await expect(option).toHaveCSS("font-weight", "400");
            await option.click();
        };
        const checkControls = async (expected: number) => {
            const inputs = form.locator("input:not([type=hidden]):visible, textarea:visible, [role=combobox]:visible");
            await expect(inputs).toHaveCount(expected);
            const missing = await inputs.evaluateAll(
                (nodes, english) =>
                    nodes.flatMap((node) => {
                        const hint = node.closest(".vq-field")?.querySelector<HTMLElement>(".vq-field-hint");
                        const text = hint?.innerText.trim();
                        const ids = node.getAttribute("aria-describedby")?.split(/\s+/);
                        if (
                            hint &&
                            text &&
                            ids?.includes(hint.id) &&
                            hint.offsetHeight &&
                            (english ? /[a-z]/i.test(text) && !text.endsWith(" hint") : /[一-龥]/.test(text)) &&
                            hint.getBoundingClientRect().top >= node.getBoundingClientRect().bottom - 1 &&
                            getComputedStyle(node).fontWeight === "400"
                        )
                            return [];
                        return [node.getAttribute("name") || node.id];
                    }),
                en,
            );
            expect(missing).toEqual([]);
            await expect(page.locator(".vq-data-table-toolbar .vq-field-hint")).toHaveCount(0);
        };
        await checkControls(3);
        await choose(0, "HTTP_SESSION");
        await checkControls(4);
        await choose(0, "BROWSER_SSO");
        await checkControls(19);
        await choose(1, en ? "Script submission" : "脚本提交");
        await choose(2, en ? "Element ID" : "元素 ID");
        await choose(3, en ? "Placeholder" : "占位符");
        await choose(4, en ? "Visible text" : "可见文本");
        await choose(5, en ? "Field label" : "字段标签");
        await checkControls(19);
        await page.getByRole("tab", { name: en ? "Credential versions" : "凭证固定版本", exact: true }).click();
        await checkControls(5);
        await choose(1, "HTTP_SESSION");
        await checkControls(6);
        await choose(0, en ? "New version" : "新版本");
        await checkControls(6);
    });

    test(`credential fields show localized inline validation (${locale})`, async ({ page }) => {
        const en = locale === "en";
        await consoleFixture(page, locale);
        const posts: unknown[] = [];
        await page.route(`**/workspaces/${workspace.id}/credentials`, async (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            posts.push(route.request().postDataJSON());
            return route.fulfill({ json: { versionId: "33333333-3333-4333-8333-333333333333" } });
        });
        await page.goto(`/workspaces?tab=auth-credentials&workspaceId=${workspace.id}`);
        await page.getByRole("tab", { name: en ? "Credential versions" : "凭证固定版本", exact: true }).click();
        const ref = page.getByRole("textbox", { name: en ? "Secret ref" : "引用 Key", exact: true });
        const identities = page.getByRole("textbox", { name: en ? "Allowed identities" : "允许身份", exact: true });
        const token = page.getByLabel(en ? "Bearer token" : "Bearer 令牌");
        const save = page.getByRole("button", { name: en ? "Save credential version" : "保存凭证新版本", exact: true });
        const hints = page.locator("form").filter({ has: save }).locator(".vq-field-hint");
        await expect(hints.first()).toBeVisible();
        const originalHints = await hints.allTextContents();
        const errorColor = "rgb(166, 45, 45)";
        await token.focus();
        const focusColor = await token.evaluate((input) => getComputedStyle(input).borderTopColor);
        await save.click();
        for (const field of [ref, identities, token]) {
            await expect(field).toHaveAttribute("aria-invalid", "true");
            await expect(field).toHaveCSS("border-top-color", errorColor);
        }
        await expect(ref).toHaveAccessibleDescription(en ? /^Start with an ASCII letter/ : /^以英文字母/);
        await expect(identities).toHaveAccessibleDescription(en ? /^Separate identity IDs/ : /^多个身份 ID/);
        await expect(token).toHaveAccessibleDescription(
            en ? /^Enter your actual test token/ : /^填写实际使用的测试令牌/,
        );
        await expect(hints).toHaveText(originalHints);
        const tokenHint = page.getByText(en ? /Enter your actual test token/ : /填写实际使用的测试令牌/);
        await expect(tokenHint).toHaveCSS("color", errorColor);
        await token.focus();
        await expect(token).not.toHaveAttribute("aria-invalid", "true");
        await expect(token).toHaveCSS("border-top-color", focusColor);
        await expect(tokenHint).not.toHaveCSS("color", errorColor);
        await expect(identities).toHaveAttribute("aria-invalid", "true");
        await token.fill("synthetic-test-token");
        await ref.fill("9invalid key");
        await identities.fill(", ,");
        await save.click();
        for (const field of [ref, identities]) {
            await expect(field).toHaveAttribute("aria-invalid", "true");
            await expect(field).toHaveCSS("border-top-color", errorColor);
        }
        await expect(hints).toHaveText(originalHints);
        expect(posts).toHaveLength(0);
        await expect(token).toHaveValue("synthetic-test-token");

        const kind = page.getByRole("combobox", { name: en ? "Credential type" : "凭证类型", exact: true });
        await kind.click();
        await page.getByRole("option", { name: "HTTP_SESSION", exact: true }).click();
        const username = page.getByRole("textbox", { name: en ? "Username" : "用户名", exact: true });
        const password = page.getByLabel(en ? "Password" : "密码");
        await ref.fill("browser_credential");
        await identities.fill(" reader, , auditor ");
        await save.click();
        await expect(username).toHaveAttribute("aria-invalid", "true");
        await expect(password).toHaveAttribute("aria-invalid", "true");
        await expect(username).toHaveAccessibleDescription(en ? /^Enter the username/ : /^填写实际测试账号的用户名/);
        await expect(password).toHaveAccessibleDescription(en ? /^Enter the password/ : /^填写实际测试账号的密码/);
        expect(posts).toHaveLength(0);
        await username.fill("demo-user");
        await password.fill("synthetic-test-password");
        await save.click();
        await expect(page.getByRole("dialog", { name: en ? "Operation succeeded" : "操作成功" })).toBeVisible();
        expect(posts).toEqual([
            {
                secretRef: "browser_credential",
                allowedIdentityIds: ["reader", "auditor"],
                value: { username: "demo-user", password: "synthetic-test-password" },
            },
        ]);
        await expect(password).toHaveValue("");
    });
}

test("notification filters submit backend conditions and see all clears the query", async ({ page }) => {
    await consoleFixture(page);
    const queries: URL[] = [];
    await page.route("**/api/v1/notifications?*", async (route) => {
        queries.push(new URL(route.request().url()));
        await route.fulfill({ json: { ...pageData(), unreadCount: 0, readThrough: "2026-01-01T00:00:00Z" } });
    });
    await page.goto("/notifications");
    await expect(page.getByRole("table", { name: "Notifications", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("menuitem", { name: "Filter notifications", exact: true }).hover();
    await page.getByRole("menuitemradio", { name: "Unread notifications", exact: true }).click();
    await expect
        .poll(() =>
            queries.some((url) => url.searchParams.get("unread") === "true" && url.searchParams.get("page") === "1"),
        )
        .toBe(true);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect.poll(() => queries.at(-1)?.searchParams.has("unread")).toBe(false);
    await expect(page.getByText("No data", { exact: true })).toBeVisible();
});
test("AI history uses localized business values and All refreshes the list", async ({ page }) => {
    await consoleFixture(page, "zh");
    const generation = {
        id: "generation",
        purpose: "CASE_DRAFT",
        status: "SUCCEEDED",
        createdAt: "2026-01-01T00:00:00Z",
        costState: "UNKNOWN",
    };
    await page.route("**/ai/generations?*", async (route) => {
        const params = new URL(route.request().url()).searchParams;
        return route.fulfill({ json: pageData(params.has("q") ? [] : [generation]) });
    });
    await page.route("**/ai/generations/generation", async (route) =>
        route.fulfill({ json: { ...generation, diagnostics: [{ message: "example" }] } }),
    );
    await page.goto("/ai/history");
    const history = page.getByRole("region", { name: "调用历史", exact: true });
    await expect(history.getByRole("heading", { name: "调用历史", exact: true })).toHaveCount(0);
    await expect(history.getByRole("button", { name: "刷新", exact: true })).toHaveCount(0);
    const table = history.getByRole("table", { name: "调用历史", exact: true });
    await expect(table.getByRole("cell", { name: "用例草稿", exact: true })).toBeVisible();
    await expect(table.getByRole("cell", { name: "已完成", exact: true })).toBeVisible();
    const row = await table
        .getByRole("row")
        .nth(1)
        .evaluate((element) => ({
            actual: element.getBoundingClientRect().height,
            standard: Number.parseFloat(getComputedStyle(element).getPropertyValue("--vq-table-row-height")),
        }));
    expect(row.actual).toBeCloseTo(row.standard, 0);
    const view = table.getByRole("button", { name: "查看", exact: true });
    await expect(view.locator("svg")).toBeVisible();
    await view.click();
    const details = page.getByRole("dialog", { name: "建议输出 · 已完成" });
    const diagnostics = details.getByRole("heading", { name: "诊断", exact: true });
    await expect(diagnostics).toBeVisible();
    await expect(diagnostics.locator("..").locator(".view-lines")).toContainText("example");
    await expect(details.getByRole("heading", { level: 4 })).toHaveText(["诊断"]);
    await page.setViewportSize({ width: 1280, height: 800 });
    const dialogLayout = await details.locator(".vq-sheet-body").evaluate((element) => {
        const style = getComputedStyle(element);
        return { left: style.paddingLeft, right: style.paddingRight, gutter: style.scrollbarGutter };
    });
    expect(dialogLayout.left).toBe(dialogLayout.right);
    expect(dialogLayout.gutter).toBe("stable both-edges");
    await page.keyboard.press("Escape");
    await expect(view).toBeFocused();

    const search = history.getByRole("searchbox");
    await search.fill("absent");
    await expect(table.getByRole("cell", { name: "已完成", exact: true })).toHaveCount(0);
    for (const status of ["FAILED", "REVIEWED"]) {
        generation.status = status;
        const fresh = page.waitForResponse((response) => {
            const { pathname, searchParams } = new URL(response.url());
            return pathname.endsWith("/ai/generations") && searchParams.get("page") === "1" && !searchParams.has("q");
        });
        await history.getByRole("button", { name: "查看全部", exact: true }).click();
        expect((await fresh).status()).toBe(200);
        await expect(search).toHaveValue("");
        await expect(
            table.getByRole("cell", { name: status === "FAILED" ? "失败" : "已审核", exact: true }),
        ).toBeVisible();
    }
});

for (const [language, theme] of [
    ["en", "light"],
    ["zh", "dark"],
] as const) {
    const title =
        "AI generation and analysis groups the request and context " +
        `at the supported Web width (${language}, ${theme})`;
    test(title, async ({ page }) => {
        const zh = language === "zh";
        await page.setViewportSize({ width: 1280, height: 800 });
        await consoleFixture(page, language);
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        const providerId = "33333333-3333-4333-8333-333333333333";
        const catalogVersion = "44444444-4444-4444-8444-444444444444";
        const extraCatalogVersion = "99999999-9999-4999-8999-999999999999";
        const existingCase = "55555555-5555-4555-8555-555555555555";
        await page.route("**/ai/providers?*", (route) =>
            route.fulfill({ json: pageData([{ id: providerId, name: "Model", enabled: true }]) }),
        );
        const datasetVersion = "66666666-6666-4666-8666-666666666666";
        const runId = "77777777-7777-4777-8777-777777777777";
        const caseRow = { id: existingCase, key: "case-b", name: "Case B", kind: "CASE", status: "PUBLISHED" };
        const run = { id: runId, outcome: "FAILED", state: "FINISHED", createdAt: "2026-12-06T00:00:00Z" };
        const caseSearches: string[] = [];
        const runSearches: string[] = [];
        const versionSearches: string[] = [];
        const requirement = "Local requirement\nExercise the search path\nExpect one result";
        await page.route("**/resource-version-options?*", (route) => {
            const params = new URL(route.request().url()).searchParams;
            expect(params.get("excludeArchived")).toBe("true");
            expect(params.get("size")).toBe("20");
            const kind = params.get("kind");
            expect(["ELEMENT_CATALOG", "DATASET", "FIXTURE", "FLOW", "ASSERTION"]).toContain(kind);
            versionSearches.push(params.get("q") ?? "");
            const page = Number(params.get("page"));
            const rows =
                kind === "ELEMENT_CATALOG" && page === 1
                    ? [
                          { id: catalogVersion, resourceName: "Search catalog", kind, versionNo: 2 },
                          { id: extraCatalogVersion, resourceName: "Search extra", kind, versionNo: 7 },
                      ]
                    : kind === "DATASET" && page === 2
                      ? [{ id: datasetVersion, resourceName: "Search data", kind, versionNo: 3 }]
                      : [];
            return route.fulfill({ json: { ...pageData(rows), totalPages: kind === "DATASET" ? 2 : 1 } });
        });
        await page.route("**/resources?*", (route) => {
            const params = new URL(route.request().url()).searchParams;
            expect(params.get("kind")).toBe("CASE");
            expect(params.get("excludeStatus")).toBe("ARCHIVED");
            caseSearches.push(params.get("q") ?? "");
            return route.fulfill({ json: pageData(params.get("q") === "case-b" ? [caseRow] : []) });
        });
        await page.route(`**/resources/${existingCase}`, (route) => route.fulfill({ json: caseRow }));
        await page.route("**/runs?*", (route) => {
            const params = new URL(route.request().url()).searchParams;
            expect(params.get("sort")).toBe("createdAt:desc");
            expect(params.has("order")).toBe(false);
            const term = params.get("q") ?? "";
            runSearches.push(term);
            return route.fulfill({ json: pageData(!term || term === runId ? [run] : []) });
        });
        await page.route(`**/runs/${runId}`, (route) => route.fulfill({ json: run }));
        let previewBody: unknown;
        await page.route("**/ai/context", (route) => {
            previewBody = route.request().postDataJSON();
            return route.fulfill({
                json: {
                    contextHash: "synthetic",
                    context: {
                        requirement,
                        examples: Array.from({ length: 60 }, (_, index) => `Example ${index}`),
                    },
                    provenance: [{ versionId: datasetVersion, kind: "DATASET" }],
                    inputTokenBound: 200,
                    reservedUsd: 0.0003,
                },
            });
        });
        await page.route("**/ai/generations", (route) =>
            route.fulfill({
                status: 201,
                json: {
                    id: "44444444-4444-4444-8444-444444444445",
                    purpose: "CASE_DRAFT",
                    status: "SUCCEEDED",
                    resourceId: existingCase,
                    revision: 2,
                    original: { document: { title: "Current case" } },
                    output: { document: { title: "Proposed case" } },
                },
            }),
        );
        await page.goto("/ai/generation-analysis");
        const basics = page.getByRole("group", { name: zh ? "本次请求" : "Request basics" });
        const references = page.getByRole("group", { name: zh ? "参考资料" : "Reference material" });
        const provider = basics.getByRole("combobox", { name: "Provider" });
        const purpose = basics.getByRole("combobox", { name: zh ? "用途" : "Purpose" });
        const prompt = basics.getByRole("textbox", {
            name: zh ? "需求 / 预期结果依据" : "Requirement / expected-result basis",
        });
        const preview = page.getByRole("button", {
            name: zh ? "预览所选上下文与预算" : "Review selected context and estimate",
        });
        const resourceLink = page.getByRole("link", { name: zh ? "管理 AI 提供方" : "Manage AI providers" });
        await expect(resourceLink).toHaveCount(0);
        await expect(provider).toContainText("Model");
        await expect(purpose).toBeVisible();
        await expect(provider).toHaveCSS("height", "36px");
        await expect(provider).toHaveCSS("font-size", "12px");
        expect((await prompt.boundingBox())?.height).toBeGreaterThanOrEqual(96);
        await expect(prompt).toHaveAttribute("rows", "5");
        await expect(prompt).toHaveCSS("resize", "vertical");
        await expect(prompt).toHaveCSS("padding-inline", "12px");
        await expect(provider).toHaveCSS("padding-inline", "12px");
        await expect(basics.getByText(zh ? "本次请求" : "Request basics", { exact: true })).toBeVisible();
        await expect(references.getByText(zh ? "参考资料" : "Reference material", { exact: true })).toBeVisible();
        await expect(
            references.getByText(zh ? /只发送经审核的非敏感材料/ : /Only send reviewed nonsecret material/),
        ).toHaveCount(0);
        for (const container of [basics, references]) {
            await expect(container).toHaveCSS("border-top-width", "1px");
            await expect(container).toHaveCSS("border-radius", "12px");
            await expect(container).toHaveCSS("padding-left", "16px");
        }
        const [providerBounds, purposeBounds, promptBounds, previewBounds] = await Promise.all(
            [provider, purpose, prompt, preview].map((locator) =>
                locator.evaluate((element) => {
                    const { top, right, width } = element.getBoundingClientRect();
                    return { top, right, width };
                }),
            ),
        );
        expect(providerBounds.top).toBeCloseTo(purposeBounds.top, 0);
        expect(providerBounds.width).toBeCloseTo(purposeBounds.width, 0);
        expect(promptBounds.right).toBeCloseTo(purposeBounds.right, 0);
        // The prompt is inset by the field group's padding and border.
        expect(previewBounds.right).toBeCloseTo(promptBounds.right + 17, 0);
        await expect(page.getByText(zh ? "单次 AI 请求" : "Single AI request", { exact: true })).toHaveCount(0);
        await expect(references.getByRole("combobox")).toHaveCount(3);
        await expect(references.getByRole("textbox")).toHaveCount(2);
        await expect(page.getByRole("searchbox", { name: "Provider", exact: true })).toHaveCount(0);
        const versions = references.getByRole("combobox", { name: zh ? "参考版本" : "Reference versions" });
        const candidate = references.getByRole("combobox", { name: zh ? "现有用例" : "Existing case" });
        const runPicker = references.getByRole("combobox", { name: zh ? "运行报告" : "Run report" });
        const pickerFrame = versions.locator("xpath=ancestor::*[@data-vq-multiple][1]");
        for (const frame of [pickerFrame, candidate.locator(".."), runPicker.locator("..")])
            await expect(frame).toHaveCSS("height", "36px");
        await searchAiReference(versions, "Search", /v2 Search catalog/);
        const versionList = page.getByRole("listbox", { name: zh ? "参考版本" : "Reference versions" });
        const selectedVersions = pickerFrame.getByRole("list", {
            name: zh ? "已选参考版本" : "Selected reference versions",
        });
        const catalog = versionList.getByRole("option", { name: /v2 Search catalog/ });
        await expect(catalog.locator(":scope > span")).toHaveText([
            zh ? "元素目录" : "Element catalog",
            "v2",
            "Search catalog",
        ]);
        await expect(selectedVersions.getByRole("listitem")).toHaveCount(1);
        await expect(versionList).toHaveAttribute("aria-multiselectable", "true");
        await expect(catalog).toHaveAttribute("aria-selected", "true");
        await catalog.click();
        await expect(selectedVersions).toHaveCount(0);
        await catalog.click();
        await expect(selectedVersions.getByRole("listitem")).toHaveCount(1);
        await expect(versions).toHaveValue("Search");
        await page.getByRole("button", { name: zh ? "加载更多" : "Load more", exact: true }).click();
        const dataset = versionList.getByRole("option", { name: /v3 Search data/ });
        await expect(dataset).toBeVisible();
        for (const index of [0, 1, 2]) {
            const column = await Promise.all(
                [catalog, dataset].map((option) => option.locator(":scope > span").nth(index).boundingBox()),
            );
            expect(column[0]?.x).toBeCloseTo(column[1]?.x ?? 0, 0);
        }
        await page.getByRole("button", { name: zh ? "减少加载" : "Load less", exact: true }).click();
        await expect(dataset).toHaveCount(0);
        await page.getByRole("button", { name: zh ? "加载更多" : "Load more", exact: true }).click();
        await dataset.click();
        const overflow = pickerFrame.getByRole("button", {
            name: zh ? "已选参考版本 (+1)" : "Selected reference versions (+1)",
        });
        await expect(pickerFrame).toHaveCSS("height", "36px");
        await expect(overflow).toHaveText("+1");
        await expect(selectedVersions.getByRole("listitem")).toHaveCount(1);
        await expect(versions).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await expect(versions).toHaveCSS("height", "34px");
        await page.setViewportSize({ width: 1920, height: 900 });
        await expect(overflow).toHaveText("+1");
        await expect(selectedVersions.getByRole("listitem")).toHaveCount(1);
        const extra = versionList.getByRole("option", { name: /v7 Search extra/ });
        await extra.click();
        const widerOverflow = pickerFrame.getByRole("button", {
            name: zh ? /^已选参考版本 \(\+\d+\)$/ : /^Selected reference versions \(\+\d+\)$/,
        });
        await expect(widerOverflow).toBeVisible();
        const [counterBounds, searchBounds] = await Promise.all([widerOverflow.boundingBox(), versions.boundingBox()]);
        expect(
            requirePresent(searchBounds).x - requirePresent(counterBounds).x - requirePresent(counterBounds).width,
        ).toBeLessThanOrEqual(5);
        await extra.click();
        await expect(overflow).toHaveText("+1");
        await page.setViewportSize({ width: 1280, height: 800 });
        await overflow.click();
        const picked = page.getByRole("listbox", { name: zh ? "已选参考版本" : "Selected reference versions" });
        await expect(picked.getByRole("option", { selected: true })).toHaveCount(2);
        await picked.getByRole("option", { name: /v3 Search data/ }).click();
        await expect(overflow).toHaveCount(0);
        await expect(picked.getByRole("option")).toHaveCount(1);
        await versions.fill("Search");
        await dataset.click();
        await selectedVersions.getByRole("button", { name: /^(移除|Remove).*v2 Search catalog/ }).click();
        await expect(selectedVersions.getByRole("listitem")).toHaveCount(1);
        await expect(pickerFrame).toHaveCSS("height", "36px");
        await expect(catalog).toHaveAttribute("aria-selected", "false");
        await versions.press("Escape");
        await expect(versionList).toHaveCount(0);
        await expect(selectedVersions.getByRole("listitem").locator(".vq-option-summary")).toHaveText(
            /^Search data.* · V3$/,
        );
        await pickerFrame.click({ position: { x: 3, y: 3 } });
        await expect(versionList).toBeVisible();
        await expect(versions).toBeFocused();
        await versions.press("Escape");
        await searchAiReference(candidate, "case-b", /Case B · case-b/);
        await expect(candidate).toHaveValue("Case B · case-b");
        await expect(candidate.locator("..").locator(".vq-option-summary")).toHaveText(
            zh ? "Case B（case-b）" : "Case B (case-b)",
        );
        await runPicker.click();
        const runOption = page.getByRole("option", { name: new RegExp(runId) });
        await expect(runOption).toBeVisible();
        expect(runSearches).toContain("");
        await runPicker.fill(runId);
        await expect.poll(() => runSearches.includes(runId)).toBe(true);
        await runOption.click();
        await expect(runPicker).toHaveValue(new RegExp(runId.slice(-12) + "$"));
        expect(versionSearches).toContain("Search");
        expect(caseSearches).toContain("case-b");
        const openapi = references.getByRole("textbox", { name: zh ? "提供的 OpenAPI JSON" : "Supplied OpenAPI JSON" });
        const data = references.getByRole("textbox", {
            name: zh ? "提供的非敏感测试数据 JSON" : "Supplied nonsecret test data JSON",
        });
        for (const editor of [openapi, data]) {
            const monaco = editor.locator(
                "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' monaco-editor ')]",
            );
            await expect(monaco).toHaveClass(theme === "dark" ? /\bvs-dark\b/ : /\bvs(?:\s|$)/);
            await expect(monaco.locator(".view-lines")).toHaveCSS("font-size", "12px");
            await expect(monaco.locator(".view-lines")).toHaveCSS("font-family", /monospace/i);
        }
        await editSource(openapi, '{"paths":{}}');
        await editSource(data, '{"scenario":"sample"}');
        await expect(references.locator(".view-lines").nth(0)).toHaveText('{"paths":{}}');
        await expect(references.locator(".view-lines").nth(1)).toHaveText('{"scenario":"sample"}');
        expect(previewBody).toBeUndefined();
        await prompt.fill(requirement);
        await preview.click();
        const result = page.getByRole("dialog", { name: zh ? "操作成功" : "Operation succeeded" });
        await expect(result).toBeVisible();
        expect(previewBody).toMatchObject({
            providerId,
            prompt: requirement,
            versionIds: [datasetVersion],
            resourceId: existingCase,
            runId,
            openapi: { paths: {} },
            data: { scenario: "sample" },
        });
        await result.getByRole("button", { name: zh ? "确定" : "OK", exact: true }).click();
        const review = page.getByRole("region", { name: zh ? "实际脱敏上下文" : "Exact sanitized context" });
        await expect(review.getByText(zh ? /配置价格仅为估算/ : /Configured prices are estimates/)).toHaveCount(0);
        const sourcePanes = review.locator(".vq-monaco");
        await expect(sourcePanes).toHaveCount(2);
        const [contextSource, provenanceSource] = [sourcePanes.nth(0), sourcePanes.nth(1)];
        const inputPanes = references.locator(".vq-monaco");
        for (const pane of [inputPanes.nth(0), inputPanes.nth(1), contextSource, provenanceSource])
            await expect(pane).toHaveCSS("height", "176px");
        for (const pane of [contextSource, provenanceSource]) {
            await expect(pane.locator(".monaco-editor")).toHaveClass(theme === "dark" ? /\bvs-dark\b/ : /\bvs(?:\s|$)/);
            const lines = pane.locator(".view-lines");
            await expect(lines).toHaveCSS("font-size", "12px");
            await expect(lines).toHaveCSS("font-family", /monospace/i);
            await expect(lines.locator("span[class^='mtk']").first()).toBeVisible();
        }
        await expect(contextSource.locator(".view-lines")).toContainText("Local requirement");
        await expect(provenanceSource.locator(".view-lines")).toContainText(datasetVersion);
        const versionSource = review.getByRole("textbox", { name: zh ? "资源和运行来源" : "Resource and run sources" });
        await versionSource.focus();
        await page.keyboard.insertText("SHOULD_NOT_EDIT");
        await expect(provenanceSource.locator(".view-lines")).not.toContainText("SHOULD_NOT_EDIT");
        const previewSource = review.getByRole("textbox", { name: zh ? "发给模型的数据" : "Data sent to the model" });
        await previewSource.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
        await expect(contextSource.locator(".view-lines")).toContainText("Example 59");
        await expect(review).toContainText("0.0003");
        const generate = review.getByRole("button", {
            name: zh ? "使用已审核上下文生成" : "Generate with reviewed context",
        });
        const generateBounds = requirePresent(await generate.boundingBox());
        expect(generateBounds.width).toBeCloseTo(previewBounds.width, 0);
        await expectAiActionSize(generate);
        expect(generateBounds.width).toBeLessThan(promptBounds.width);
        await generate.click();
        const completed = page.getByRole("dialog", { name: zh ? "建议输出 · 已完成" : "Proposed output · Completed" });
        await expect(completed).toHaveClass(/\bvq-sheet\b/);
        await expect(completed).toHaveCSS("width", "425px");
        await expect(result).toHaveCount(0);
        const generated = completed.locator(".vq-monaco");
        await expect(generated).toHaveCount(2);
        for (const [index, title] of ["Current case", "Proposed case"].entries()) {
            const pane = generated.nth(index);
            await expect.poll(() => pane.evaluate((node) => node.clientHeight)).toBeGreaterThan(200);
            await expect(pane.locator(".monaco-editor")).toHaveClass(theme === "dark" ? /\bvs-dark\b/ : /\bvs(?:\s|$)/);
            const lines = pane.locator(".view-lines");
            await expect(lines).toContainText(title);
            await expect(lines).toHaveCSS("font-size", "12px");
            await expect(lines.locator("span[class^='mtk']").first()).toBeVisible();
        }
        const heights = await generated.evaluateAll((panes) => panes.map((pane) => pane.clientHeight));
        await page.setViewportSize({ width: 1280, height: 1080 });
        for (const [index, height] of heights.entries()) {
            await expect
                .poll(() => generated.nth(index).evaluate((node) => node.clientHeight))
                .toBeGreaterThan(height + 100);
        }
        await page.setViewportSize({ width: 1280, height: 800 });
        const proposal = completed.getByRole("textbox", { name: zh ? "建议输出" : "Proposed output" });
        await proposal.focus();
        await page.keyboard.insertText("SHOULD_NOT_EDIT");
        await expect(generated.nth(1).locator(".view-lines")).not.toContainText("SHOULD_NOT_EDIT");
        await expect(completed.getByRole("button", { name: zh ? "接受为草稿" : "Accept as DRAFT" })).toBeEnabled();
        await completed.getByRole("button", { name: zh ? "关闭" : "Close", exact: true }).click();
        const reopen = page.getByRole("button", { name: zh ? "查看生成结果" : "View generation result" });
        await expect(reopen).toBeFocused();
        await expect(generate).toHaveCount(0);
        expect((await reopen.boundingBox())?.width).toBeCloseTo(generateBounds.width, 0);
        await reopen.click();
        await expect(completed).toBeVisible();
        await completed.getByRole("button", { name: zh ? "关闭" : "Close", exact: true }).click();
        await candidate.click();
        await page.getByRole("option", { name: zh ? "清除选择" : "Clear selection", exact: true }).click();
        await expect(candidate).toHaveValue("");
        await expect(review).toHaveCount(0);
        await expect(reopen).toHaveCount(0);
    });
}

test("AI context preview validates references and JSON before sending", async ({ page }) => {
    await consoleFixture(page);
    const providerId = "33333333-3333-4333-8333-333333333333";
    await page.route("**/ai/providers?*", (route) =>
        route.fulfill({ json: pageData([{ id: providerId, name: "Model", enabled: true }]) }),
    );
    const previews: unknown[] = [];
    await page.route("**/ai/context", (route) => {
        previews.push(route.request().postDataJSON());
        return route.fulfill({
            json: { contextHash: "synthetic", context: {}, provenance: {}, inputTokenBound: 10, reservedUsd: 0 },
        });
    });
    await page.goto("/ai/generation-analysis");
    const prompt = page.getByRole("textbox", { name: "Requirement / expected-result basis", exact: true });
    const openapi = page.getByRole("textbox", { name: "Supplied OpenAPI JSON", exact: true });
    const run = page.getByRole("combobox", { name: "Run report", exact: true });
    const openapiField = page.locator(".vq-monaco-field").filter({ has: openapi });
    const preview = page.getByRole("button", { name: "Review selected context and estimate", exact: true });
    await preview.click();
    await expect(prompt).toHaveAttribute("aria-invalid", "true");
    await prompt.fill("Check the synthetic result");
    await page.getByRole("combobox", { name: "Purpose" }).click();
    await page.getByRole("option", { name: "Failure analysis", exact: true }).click();
    await expect(run).toHaveAttribute("aria-required", "true");
    await editSource(openapi, "[]");
    await preview.click();
    await expect(openapiField).toHaveAttribute("aria-invalid", "true");
    await expect(run).toHaveAttribute("aria-invalid", "true");
    expect(previews).toHaveLength(0);
    await run.click();
    await expect(run).toHaveAttribute("aria-expanded", "true");
    await expect(run).toHaveAttribute("aria-invalid", "true");
    await run.press("Escape");
    await expect(run).toHaveAttribute("aria-expanded", "false");
    await expect(run).toHaveAttribute("aria-invalid", "true");
    await editSource(openapi, "{}");
    await expect(openapiField.locator(".view-lines")).toHaveText("{}");
    await expect(openapiField).not.toHaveAttribute("aria-invalid", "true");
    await preview.click();
    await expect(run).toHaveAttribute("aria-invalid", "true");
    expect(previews).toHaveLength(0);
    await page.getByRole("combobox", { name: "Purpose" }).click();
    await page.getByRole("option", { name: "Case draft", exact: true }).click();
    await expect(run).not.toHaveAttribute("aria-invalid", "true");
    await expect(run).not.toHaveAttribute("aria-required", "true");
    await preview.click();
    await expect.poll(() => previews.length).toBe(1);
    expect(previews[0]).toMatchObject({ openapi: {}, versionIds: [], providerId });
    const previewFeedback = page.getByRole("dialog", { name: "Operation succeeded" });
    await previewFeedback.getByRole("button", { name: "OK", exact: true }).click();
    await page.route("**/ai/generations", (route) =>
        route.fulfill({
            json: {
                id: "incomplete-generation",
                status: "FAILED",
                purpose: "CASE_DRAFT",
                errorCode: "AI_INCOMPLETE_OUTPUT",
            },
        }),
    );
    await page.getByRole("button", { name: "Generate with reviewed context" }).click();
    const failed = page.getByRole("dialog", { name: "Proposed output · Failed" });
    await expect(failed).toHaveClass(/\bvq-sheet\b/);
    await expect(failed.getByRole("alert")).toHaveText(
        "The model returned an incomplete result. " +
            "Reduce the requested output or check the provider’s output token limit",
    );
    await expect(failed.getByRole("button", { name: "Accept as DRAFT" })).toHaveCount(0);
    await expect(page.locator(".vq-operation-result")).toHaveCount(0);
    await failed.getByRole("button", { name: "Close", exact: true }).click();
    await expect(prompt).toHaveValue("Check the synthetic result");
    await preview.click();
    await previewFeedback.getByRole("button", { name: "OK", exact: true }).click();
    await page.route("**/ai/generations", (route) =>
        route.fulfill({
            status: 409,
            json: { code: "AI_CONTEXT_CHANGED", message: "Review the refreshed context" },
        }),
    );
    await page.getByRole("button", { name: "Generate with reviewed context" }).click();
    await expect(failed.getByRole("alert")).toHaveText("Review the refreshed context");
});

test("AI history gives the full review space to suggestions without an original draft", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await consoleFixture(page, "zh");
    const generation = {
        id: "boundary-review",
        purpose: "BOUNDARY_SUGGESTION",
        status: "SUCCEEDED",
        createdAt: "2026-12-06T00:00:00Z",
        costUsd: 0,
        original: null,
        output: {
            basis: "每 300 积分可兑换一张券",
            suggestions: Array.from({ length: 80 }, (_, index) => `验证 ${260 + index} 积分兑换一张券的结果`),
        },
    };
    await page.route("**/ai/generations?*", (route) => route.fulfill({ json: pageData([generation]) }));
    await page.route("**/ai/generations/boundary-review", (route) => route.fulfill({ json: generation }));
    await page.goto("/ai/history");
    await page.getByRole("table", { name: "调用历史" }).getByRole("button", { name: "查看" }).click();
    const drawer = page.getByRole("dialog", { name: "建议输出 · 已完成" });
    await expect(drawer.getByRole("heading", { level: 4 })).toHaveText(["建议输出"]);
    const pane = drawer.locator(".vq-monaco");
    await expect(pane).toHaveCount(1);
    await expect(pane.locator(".view-lines")).toContainText("每 300 积分");
    const reject = drawer.getByRole("button", { name: "拒绝" });
    await expect(reject).toBeInViewport({ ratio: 1 });
    const height = await pane.evaluate((node) => node.clientHeight);
    expect(height).toBeGreaterThan(450);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await expect.poll(() => pane.evaluate((node) => node.clientHeight)).toBeGreaterThan(height + 200);
    await expect(reject).toBeInViewport({ ratio: 1 });
});

for (const [language, theme] of [
    ["en", "light"],
    ["zh", "dark"],
] as const) {
    test(`AI history opens its review in a resizable right drawer (${language}, ${theme})`, async ({ page }) => {
        const zh = language === "zh";
        const errorCode = zh ? "DEMO_REVIEW_DIAGNOSTICS" : "DEMO_SEARCH_CASE_REVIEW";
        await page.setViewportSize({ width: 1280, height: 800 });
        await consoleFixture(page, language);
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        const generation = {
            id: "drawer-generation",
            purpose: "CASE_DRAFT",
            status: "SUCCEEDED",
            createdAt: "2026-12-06T00:00:00Z",
            costUsd: 0,
            errorCode,
            diagnostics: [{ message: "Synthetic review message" }],
            original: { document: { title: "Previous draft" } },
            output: { document: { title: "Drawer case" } },
        };
        const incomplete = {
            id: "incomplete-generation",
            purpose: "CASE_DRAFT",
            status: "FAILED",
            createdAt: generation.createdAt,
            costUsd: 0,
            errorCode: "AI_INCOMPLETE_OUTPUT",
        };
        await page.route("**/ai/generations?*", (route) => route.fulfill({ json: pageData([generation, incomplete]) }));
        await page.route("**/ai/generations/usage?*", (route) =>
            route.fulfill({ json: { period: "ALL", points: [] } }),
        );
        await page.route("**/ai/generations/drawer-generation", (route) => route.fulfill({ json: generation }));
        await page.route("**/ai/generations/incomplete-generation", (route) => route.fulfill({ json: incomplete }));
        await page.goto("/ai/history");
        const history = page.getByRole("table", { name: zh ? "调用历史" : "Call history" });
        const trigger = history
            .getByRole("row")
            .filter({ has: page.getByText(zh ? "已完成" : "Completed", { exact: true }) })
            .getByRole("button", { name: zh ? "查看" : "View" });
        const drawer = page.getByRole("dialog", { name: zh ? "建议输出 · 已完成" : "Proposed output · Completed" });
        const content = page.locator(".vq-sheet-layout-body");
        await trigger.click();
        await expect(drawer).toHaveClass(/\bvq-sheet\b/);
        await expect(drawer).toHaveCSS("width", "425px");
        await expect(drawer).toHaveCSS("right", "0px");
        await expect(content).toHaveCSS("margin-inline-end", "0px");
        const diagnosticNotice = drawer.locator(".vq-ai-diagnostic-note");
        await expect(drawer.getByRole("alert")).toHaveCount(0);
        await expect(diagnosticNotice).toHaveText(
            zh ? "本地演示记录，用于预览草稿审核" : "Local demo for previewing search case review",
        );
        await diagnosticNotice.locator("span").hover();
        await expect(page.getByRole("tooltip").filter({ hasText: errorCode })).toBeVisible();
        await page.mouse.move(100, 100);
        const headings = drawer.getByRole("heading", { level: 4 });
        await expect(headings).toHaveText(
            zh ? ["诊断", "原草稿", "建议输出"] : ["Diagnostics", "Original candidate", "Proposed output"],
        );
        const sources = drawer.locator(".vq-monaco-compact");
        await expect(sources).toHaveCount(3);
        for (const [index, content] of ["Synthetic review message", "Previous draft", "Drawer case"].entries()) {
            const editor = sources.nth(index).locator(".monaco-editor");
            await expect(editor).toHaveClass(theme === "dark" ? /\bvs-dark\b/ : /\bvs(?:\s|$)/);
            const code = editor.locator(".view-lines");
            await expect(code).toContainText(content);
            const lines = code.locator(".view-line");
            expect(await lines.count()).toBeGreaterThan(1);
            await expect(lines.nth(1)).toHaveCSS("font-size", "12px");
            await expect
                .poll(() =>
                    code
                        .locator(".view-line span[class^='mtk']")
                        .evaluateAll((tokens) => new Set(tokens.map((token) => getComputedStyle(token).color)).size),
                )
                .toBeGreaterThan(1);
            const headingBottom = await headings
                .nth(index)
                .evaluate((heading) => heading.getBoundingClientRect().bottom);
            expect(
                await sources.nth(index).evaluate((source) => source.getBoundingClientRect().top),
            ).toBeGreaterThanOrEqual(headingBottom);
        }
        const actions = drawer.locator(".vq-ai-review .vq-ai-actions");
        await expect(actions.getByRole("button")).toHaveText(
            zh ? ["接受为草稿", "拒绝"] : ["Accept as DRAFT", "Reject"],
        );
        const actionRight = await actions.evaluate((row) => row.getBoundingClientRect().right);
        const rejectRight = await actions
            .getByRole("button")
            .last()
            .evaluate((button) => button.getBoundingClientRect().right);
        expect(rejectRight).toBeCloseTo(actionRight, 0);
        await expect(drawer.locator(".vq-ai-review")).toHaveCSS("border-top-width", "0px");

        await page.setViewportSize({ width: 1920, height: 900 });
        await expect(content).toHaveAttribute("data-vq-sheet-reserved", "");
        await expect(drawer).toHaveCSS("width", "425px");
        await expect(drawer).toHaveCSS("top", "0px");
        const bannerHeight = await page.locator(".vq-header").evaluate((banner) => getComputedStyle(banner).height);
        await expect(drawer.locator(".vq-sheet-header")).toHaveCSS("height", bannerHeight);
        await expect
            .poll(() => content.evaluate((main) => parseFloat(getComputedStyle(main).marginInlineEnd)))
            .toBeGreaterThan(0);
        const key = drawer.getByRole("textbox", { name: zh ? "新资源 Key" : "New resource key" });
        const name = drawer.getByRole("textbox", { name: zh ? "新资源名称" : "New resource name" });
        await key.fill("drawer-case");
        await resizeDrawer(drawer, "wide");
        await expect(drawer).toHaveCSS("width", "640px");
        const originalBottom = await sources.nth(1).evaluate((source) => source.getBoundingClientRect().bottom);
        expect(await headings.nth(2).evaluate((heading) => heading.getBoundingClientRect().top)).toBeGreaterThan(
            originalBottom,
        );
        const keyBottom = await key.evaluate((input) => input.getBoundingClientRect().bottom);
        expect(await name.evaluate((input) => input.getBoundingClientRect().top)).toBeGreaterThan(keyBottom);
        await resizeDrawer(drawer, "narrow");
        await expect(drawer).toHaveCSS("width", "425px");
        await expect(key).toHaveValue("DRAWER-CASE");
        await expect(drawer.locator(".vq-sheet-resizer")).toBeAttached();
        await drawer.getByRole("button", { name: zh ? "关闭" : "Close", exact: true }).click();
        await expect(drawer).toHaveCount(0);
        await expect(content).not.toHaveAttribute("data-vq-sheet-reserved");
        await expect(trigger).toBeFocused();
        await history
            .getByRole("row")
            .filter({ has: page.getByText(zh ? "失败" : "Failed", { exact: true }) })
            .getByRole("button", { name: zh ? "查看" : "View" })
            .click();
        const failedDrawer = page.getByRole("dialog", { name: zh ? "建议输出 · 失败" : "Proposed output · Failed" });
        const failure = failedDrawer.getByRole("alert");
        await expect(failure).toHaveText(
            zh
                ? "模型未返回完整结果，请缩小生成范围或检查 Provider 的输出 Token 上限"
                : "The model returned an incomplete result. " +
                      "Reduce the requested output or check the provider’s output token limit",
        );
        await expect(failure).not.toContainText("AI_INCOMPLETE_OUTPUT");
    });
}

for (const existing of [true, false]) {
    test(`AI draft acceptance opens the standard case detail (${existing ? "existing" : "new"})`, async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await consoleFixture(page);
        const id = "22222222-2222-4222-8222-222222222222";
        const resourcePath = `/resources/cases/${id}?workspaceId=${workspace.id}`;
        const document = {
            schemaVersion: "1.0",
            caseKey: "ai-reviewed-case",
            kind: "READ",
            roleKey: "reader",
            steps: [{ id: "open", action: "goto", path: "/" }],
        };
        const output = { kind: "CASE", document: { ...document, title: "AI-reviewed title" } };
        const generation = {
            id: "case-review",
            purpose: "CASE_DRAFT",
            status: "SUCCEEDED",
            createdAt: "2026-12-06T00:00:00Z",
            ...(existing ? { resourceId: id, revision: 1 } : {}),
            output,
        };
        const reviewed = {
            ...generation,
            status: "REVIEWED",
            resourceState: "DRAFT",
            resourceId: id,
            revision: existing ? 2 : 1,
        };
        let saved = false;
        let rejectReview = true;
        await page.route(`**/resources/${id}`, (route) =>
            route.fulfill({
                json: {
                    id,
                    workspaceId: workspace.id,
                    kind: "CASE",
                    key: document.caseKey.toUpperCase(),
                    name: "AI case",
                    status: "DRAFT",
                },
            }),
        );
        await page.route(`**/resources/${id}/draft`, (route) =>
            route.fulfill({
                json: {
                    resourceId: id,
                    revision: saved ? reviewed.revision : 1,
                    content: saved ? output : { kind: "CASE", document: { ...document, title: "Original title" } },
                },
            }),
        );
        await page.route("**/ai/generations?*", (route) =>
            route.fulfill({ json: pageData([saved ? reviewed : generation]) }),
        );
        await page.route("**/ai/generations/usage?*", (route) =>
            route.fulfill({ json: { period: "ALL", points: [] } }),
        );
        await page.route("**/ai/generations/case-review", (route) =>
            route.fulfill({ json: saved ? reviewed : generation }),
        );
        await page.route("**/ai/generations/case-review/review", async (route) => {
            expect(route.request().postDataJSON()).toEqual({
                decision: "ACCEPT_DRAFT",
                ...(existing ? { revision: 1 } : { key: document.caseKey.toUpperCase(), name: "AI case" }),
            });
            if (rejectReview) {
                rejectReview = false;
                return route.fulfill({
                    status: 409,
                    json: { code: "STALE_REVISION", detail: "Draft revision changed" },
                });
            }
            saved = true;
            return route.fulfill({ json: reviewed });
        });
        const title = page.getByRole("textbox", { name: "Title", exact: true });
        const trigger = page.getByRole("table", { name: "Call history" }).getByRole("button", { name: "View" });
        if (existing) {
            await page.goto(resourcePath);
            await expect(title).toHaveValue("Original title");
            await openAiSection(page, "history");
            await trigger.click();
        } else {
            const provider = { id: "33333333-3333-4333-8333-333333333333", name: "Model", enabled: true };
            await page.route("**/ai/providers?*", (route) => route.fulfill({ json: pageData([provider]) }));
            await page.route("**/ai/context", (route) =>
                route.fulfill({
                    json: {
                        contextHash: "reviewed",
                        context: {},
                        provenance: [],
                        inputTokenBound: 10,
                        reservedUsd: 0,
                    },
                }),
            );
            await page.route("**/ai/generations", (route) => route.fulfill({ json: generation }));
            await page.goto("/ai/generation-analysis");
            await page.getByRole("textbox", { name: "Requirement / expected-result basis" }).fill("Draft a test case");
            await page.getByRole("button", { name: "Review selected context and estimate" }).click();
            await page.getByRole("dialog", { name: "Operation succeeded" }).getByRole("button", { name: "OK" }).click();
            await page.getByRole("button", { name: "Generate with reviewed context" }).click();
            await expect(page.getByRole("dialog", { name: "Proposed output · Completed" })).toBeVisible();
        }
        const accept = page.getByRole("button", { name: "Accept as DRAFT" });
        if (!existing) {
            await page.getByRole("textbox", { name: "New resource key" }).fill(document.caseKey);
            await page.getByRole("textbox", { name: "New resource name" }).fill("AI case");
        }
        await accept.click();
        const failure = page.getByRole("dialog", { name: "Operation failed" });
        await expect(failure).toBeVisible();
        await failure.getByRole("button", { name: "OK", exact: true }).click();
        await expect(page).toHaveURL(existing ? /\/ai\/history$/ : /\/ai\/generation-analysis$/);
        await expect(accept).toBeVisible();

        await accept.click();
        await expect(page).toHaveURL(resourcePath);
        const success = page.getByRole("dialog", { name: "Operation succeeded" });
        await expect(success).toContainText("Generation review saved");
        await success.getByRole("button", { name: "OK", exact: true }).click();
        await expect(page.getByRole("heading", { name: "AI case", level: 1 })).toBeVisible();
        await expect(title).toHaveValue("AI-reviewed title");
        await page.goBack();
        if (!existing) await openAiSection(page, "history");
        await trigger.click();
        await page.getByRole("button", { name: "Open case details" }).click();
        await expect(page).toHaveURL(resourcePath);
        await expect(title).toHaveValue("AI-reviewed title");
    });
}

test("AI usage and history share period controls while pagination changes only the history", async ({ page }) => {
    await consoleFixture(page);
    const actorId = "33333333-3333-4333-8333-333333333333";
    const taskId = "55555555-5555-4555-8555-555555555555";
    const ordinary = {
        id: "generation",
        actorId,
        actorName: "History caller",
        purpose: "CASE_DRAFT",
        status: "SUCCEEDED",
        createdAt: "2026-12-05T10:00:00Z",
        costUsd: 0.028,
        inputTokens: 180,
        outputTokens: 70,
    };
    const reads: URLSearchParams[] = [];
    const usageReads: URLSearchParams[] = [];
    await page.route("**/ai/generations?*", async (route) => {
        const params = new URL(route.request().url()).searchParams;
        reads.push(params);
        const first = params.get("page") === "1";
        const task = { ...ordinary, id: "task-generation", taskId, purpose: "FAILURE_ANALYSIS" };
        const items = params.get("period") === "24H" ? [task] : first ? [ordinary, task] : [ordinary];
        return route.fulfill({ json: { ...pageData(items), total: 30, totalPages: 2 } });
    });
    await page.route("**/ai/generations/usage?*", async (route) => {
        const params = new URL(route.request().url()).searchParams;
        usageReads.push(params);
        return route.fulfill({
            json: {
                period: params.get("period"),
                points: [
                    { at: "2026-12-05T09:00:00Z", costUsd: 0.051, inputTokens: 160, outputTokens: 42 },
                    { at: "2026-12-05T10:00:00Z", costUsd: 0.028, inputTokens: 180, outputTokens: 70 },
                ],
            },
        });
    });
    await page.goto("/ai/history");
    const usage = page.getByRole("region", { name: "AI usage", exact: true });
    const periods = usage.getByRole("group", { name: "Time range" });
    await expect(periods.getByRole("button")).toHaveText(["All", "12 months", "30 days", "7 days", "24 hours"]);
    await expect(usage.getByRole("heading")).toHaveCount(0);
    await expect(usage.locator(".vq-analytics-plot")).toHaveCSS("height", "250px");
    const curves = usage.locator(".recharts-area-curve");
    await expect(curves).toHaveCount(3);
    await expect(curves.nth(1)).toHaveCSS("stroke", "rgb(8, 159, 201)");
    await expect(curves.nth(2)).toHaveCSS("stroke-width", "1.5px");
    const table = page.getByRole("table", { name: "Call history", exact: true });
    await expect(table.getByRole("columnheader", { name: "Caller" })).toBeVisible();
    for (const [label, id] of [
        ["History caller", actorId],
        ["Report analysis task", taskId],
    ]) {
        await table.getByText(label, { exact: true }).hover();
        await expect(page.getByRole("tooltip")).toHaveText(id);
    }
    const pager = page.getByRole("navigation", { name: "Call history pagination", exact: true });
    await pager.getByRole("button", { name: "Next", exact: true }).click();
    await expect.poll(() => reads.at(-1)?.get("page")).toBe("2");
    expect(usageReads).toHaveLength(1);

    for (const [label, filter] of [
        ["12 months", "12M"],
        ["30 days", "30D"],
        ["7 days", "7D"],
        ["24 hours", "24H"],
    ]) {
        const button = periods.getByRole("button", { name: label, exact: true });
        await button.click();
        await expect(button).toHaveAttribute("aria-pressed", "true");
        await expect.poll(() => reads.at(-1)?.get("period")).toBe(filter);
        await expect.poll(() => usageReads.at(-1)?.get("period")).toBe(filter);
        expect(reads.at(-1)?.get("page")).toBe("1");
        expect(usageReads.at(-1)?.has("page")).toBe(false);
        expect(usageReads.at(-1)?.has("size")).toBe(false);
        if (filter === "24H") await expect(usage).toContainText("24 hourly intervals including the current hour");
    }
    await expect(table.getByText("History caller", { exact: true })).toHaveCount(0);
    await page.locator(".vq-data-table").getByRole("button", { name: "All", exact: true }).click();
    await expect(periods.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => reads.at(-1)?.get("period")).toBe("ALL");
    await expect.poll(() => usageReads.at(-1)?.get("period")).toBe("ALL");
    await expect(table.getByText("History caller", { exact: true })).toBeVisible();
});

test("execution plan role and variable validation stays in the form", async ({ page }) => {
    await consoleFixture(page);
    const suite = { id: "33333333-3333-4333-8333-333333333333", name: "Synthetic suite" };
    const environment = { id: "44444444-4444-4444-8444-444444444444", name: "Synthetic environment" };
    const versionId = "55555555-5555-4555-8555-555555555555";
    const runtimeId = "66666666-6666-4666-8666-666666666666";
    await page.route("**/resources?*", (route) => {
        const kind = new URL(route.request().url()).searchParams.get("kind");
        return route.fulfill({ json: pageData([kind === "SUITE" ? suite : environment]) });
    });
    await page.route("**/resource-version-options?*", (route) =>
        route.fulfill({ json: pageData([{ id: versionId, versionNo: 1 }]) }),
    );
    await page.route("**/devices?*", (route) =>
        route.fulfill({
            json: pageData([{ runtimeId, name: "Synthetic device", trustStatus: "MANAGED" }]),
        }),
    );
    const writes: unknown[] = [];
    await page.route("**/execution-plans", (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        writes.push(route.request().postDataJSON());
        return route.fulfill({ json: {} });
    });
    await page.goto("/execution-plans");
    await page.getByRole("button", { name: "Create plan", exact: true }).click();
    const plan = page.getByRole("dialog", { name: "Create plan", exact: true });
    await plan.getByRole("textbox", { name: "Plan name", exact: true }).fill("Synthetic plan");
    const save = plan.getByRole("button", { name: "Save plan", exact: true });
    await save.click();
    await expect(plan.getByRole("combobox", { name: "Suite version", exact: true })).toHaveAttribute(
        "aria-invalid",
        "true",
    );
    expect(writes).toHaveLength(0);
    for (const [label, resource] of [
        ["Suite", suite],
        ["Environment", environment],
    ] as const) {
        await plan.getByRole("combobox", { name: label, exact: true }).click();
        await page.getByRole("option", { name: resource.name, exact: true }).click();
        await plan.getByRole("combobox", { name: `${label} version`, exact: true }).click();
        await page.getByRole("option", { name: "v1", exact: true }).click();
    }
    const device = plan.getByRole("checkbox", { name: /Synthetic device/ });
    await save.click();
    const devices = plan.getByRole("group", { name: "Runtimes", exact: true });
    await expect(devices).toHaveAttribute("aria-invalid", "true");
    expect(writes).toHaveLength(0);
    await device.focus();
    await expect(devices).not.toHaveAttribute("aria-invalid", "true");
    await device.check();
    const roles = plan.getByRole("textbox", { name: "Plan roles", exact: true });
    const variables = plan.getByRole("textbox", { name: "Plan variables", exact: true });
    await roles.fill("reader, reader");
    await editSource(variables, "[]");
    await save.click();
    await expect(roles).toHaveAttribute("aria-invalid", "true");
    await expect(plan.locator("#plan-variables")).toHaveAttribute("aria-invalid", "true");
    expect(writes).toHaveLength(0);
    await roles.fill("reader");
    await editSource(variables, '{"feature":true}');
    await expect(plan.locator("#plan-variables")).not.toHaveAttribute("aria-invalid", "true");
    await save.click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ roleKeys: ["reader"], variables: { feature: true } });
});

test("execution plan toolbar sends archive status to the server and pins the action column", async ({ page }) => {
    await consoleFixture(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    const received: URLSearchParams[] = [];
    const plan = { id: "plan", name: "Synthetic plan", overlapPolicy: "QUEUE", revision: 1, archived: false };
    let releaseArchive!: () => void;
    const archiveResponse = new Promise<void>((resolve) => {
        releaseArchive = resolve;
    });
    await page.route("**/execution-plans?*", async (route) => {
        const query = new URL(route.request().url()).searchParams;
        received.push(query);
        if (query.has("archived")) await archiveResponse;
        return route.fulfill({ json: pageData(query.has("archived") ? [] : [plan]) });
    });
    await page.goto("/execution-plans");
    const sidebar = page.getByRole("button", { name: "Toggle sidebar", exact: true });
    await sidebar.click();
    await expect(sidebar).toHaveAttribute("aria-expanded", "false");
    const panel = page.getByRole("tabpanel", { name: "Plan list", exact: true });
    const table = panel.getByRole("table", { name: "Plan list", exact: true });
    await expect(table.getByRole("button", { name: "Edit", exact: true }).locator("svg")).toBeVisible();
    const pins = await table.evaluate((element) => {
        const scroller = element.parentElement;
        if (!scroller) throw new Error("The plan table must have a horizontal scroll container");
        const cells = Array.from(element.querySelectorAll("thead th"));
        scroller.style.maxInlineSize = "32rem";
        const positions = () => cells.map((cell) => cell.getBoundingClientRect().left);
        scroller.scrollLeft = 0;
        const before = positions();
        scroller.scrollLeft = Math.floor((scroller.scrollWidth - scroller.clientWidth) / 2);
        const after = positions();
        const scroll = scroller.scrollLeft;
        scroller.style.removeProperty("max-inline-size");
        scroller.scrollLeft = 0;
        return {
            left: before[0] - after[0],
            second: before[1] - after[1],
            middle: before[2] - after[2],
            right: before[before.length - 1] - after[after.length - 1],
            scroll,
        };
    });
    expect(pins).toMatchObject({ left: 0, second: 0, middle: pins.scroll, right: 0 });
    expect(pins.scroll).toBeGreaterThanOrEqual(30);
    const rowHeight = await table
        .getByRole("row")
        .nth(1)
        .evaluate((row) => row.getBoundingClientRect().height);

    const search = panel.getByRole("searchbox", { name: "Search execution plans", exact: true });
    await search.fill("Synthetic");
    await panel.getByRole("button", { name: "Filter", exact: true }).press("Enter");
    await page.getByRole("menuitem", { name: "Status", exact: true }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "Archived", exact: true }).press("Enter");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    const spinner = table.getByRole("status", { name: "Loading plans…" });
    const loading = table.getByRole("cell").filter({ has: page.getByRole("status", { name: "Loading plans…" }) });
    await expect(spinner.locator("svg")).toBeVisible();
    await expect(spinner).toHaveText("");
    await expect(table.getByRole("columnheader", { name: "Actions", exact: true })).toBeVisible();
    expect((await loading.boundingBox())?.height).toBeCloseTo(rowHeight, 0);
    releaseArchive();
    const empty = table.getByRole("cell", { name: "No data", exact: true });
    await expect(empty).toBeVisible();
    expect((await empty.boundingBox())?.height).toBeCloseTo(rowHeight, 0);
    expect(received.some((query) => query.get("archived") === "true" && query.get("q") === "Synthetic")).toBe(true);
    await panel.getByRole("button", { name: "All", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(table.getByRole("rowheader", { name: plan.name })).toBeVisible();
});

for (const language of ["en", "zh"]) {
    const title =
        "Agent CI management stays attached to its reply " + `and uses scoped accounts and token tabs (${language})`;
    test(title, async ({ page }) => {
        await consoleFixture(page, language);
        const zh = language === "zh";
        const name = zh ? "管理 CI 服务账号和计划令牌" : "Manage CI service accounts and plan tokens";
        const session = { id: "33333333-3333-4333-8333-333333333333", title: "Synthetic CI", archived: false };
        const turnId = "44444444-4444-4444-8444-444444444444";
        const account = { id: "55555555-5555-4555-8555-555555555555", name: "Sample CI", disabled: false };
        const plan = { id: "66666666-6666-4666-8666-666666666666", name: "Sample plan" };
        const api = `/api/v1/workspaces/${workspace.id}`;
        const sessionPath = `${api}/agent/sessions/${session.id}`;
        const card = { type: "OPEN_WORKSPACE_FORM", workspaceId: workspace.id, capability: "CI_PLAN_TOKENS" };
        let authorizations = 0;
        const filters: (string | null)[] = [];
        await page.route(`**${api}/agent/settings`, (route) => route.fulfill({ json: { providerStatus: "READY" } }));
        await page.route(`**${api}/agent/sessions?*`, (route) =>
            route.fulfill({
                json: pageData(new URL(route.request().url()).searchParams.get("archived") === "true" ? [] : [session]),
            }),
        );
        await page.route(`**${sessionPath}`, (route) => route.fulfill({ json: session }));
        await page.route(`**${sessionPath}/turns?*`, (route) =>
            route.fulfill({
                json: pageData([
                    {
                        id: turnId,
                        createdAt: workspace.createdAt,
                        text: "CI setup",
                        reply: "Review the CI configuration.",
                        status: "COMPLETED",
                        workspaceForm: card,
                    },
                ]),
            }),
        );
        await page.route(`**${sessionPath}/turns/${turnId}/workspace-form`, (route) => {
            authorizations++;
            return route.fulfill({ json: card });
        });
        await page.route(`**${api}/execution-plans?*`, (route) => route.fulfill({ json: pageData([plan]) }));
        await page.route(`**${api}/service-accounts?*`, (route) => route.fulfill({ json: pageData([account]) }));
        const tokenPath = `${api}/service-accounts/${account.id}/tokens`;
        await page.route(`**${tokenPath}?*`, (route) => {
            filters.push(new URL(route.request().url()).searchParams.get("purpose"));
            return route.fulfill({ json: pageData() });
        });
        await page.route(`**${tokenPath}`, async (route) => {
            expect(await route.request().headerValue("X-VeriQ-Agent-Form")).toBe(turnId);
            expect(route.request().postDataJSON()).toMatchObject({ purpose: "EXECUTION", planIds: [plan.id] });
            return route.fulfill({ status: 201, json: { id: turnId, token: "synthetic-one-time-token" } });
        });

        await page.setViewportSize({ width: 1280, height: 800 });
        const path = `/account?workspaceId=${workspace.id}`;
        await page.goto(path);
        await page.getByRole("button", { name: zh ? "打开 Agent 窗口" : "Open Agent window", exact: true }).click();
        await page.getByRole("button", { name: zh ? "会话历史" : "Session history", exact: true }).click();
        await page.getByRole("button", { name: session.title, exact: true }).click();
        const input = page.locator(".vq-agent-composer textarea");
        await input.fill("Retained draft");
        const reply = page.locator(".vq-agent-reply-content").filter({ hasText: "Review the CI configuration." });
        const action = reply.getByRole("button", { name, exact: true });
        await action.press("Enter");
        const drawer = page.getByRole("main");
        const accounts = drawer.getByRole("tabpanel", { name: zh ? "服务账号" : "Service accounts", exact: true });
        await expect(accounts.getByRole("rowheader", { name: account.name, exact: true })).toBeVisible();
        expect(authorizations).toBe(1);
        await expect(page).toHaveURL(`/execution-plans?workspaceId=${workspace.id}&fromAgentForm=1&tab=accounts`);
        const createName = zh ? "创建账号" : "Create account";
        await page.setViewportSize({ width: 1920, height: 960 });
        await accounts.getByRole("button", { name: createName, exact: true }).click();
        await expect(page.getByRole("dialog", { name: createName, exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(drawer).toBeVisible();

        await accounts.getByRole("button", { name: zh ? "管理计划令牌" : "Manage plan tokens" }).click();
        const tokens = drawer.getByRole("tabpanel", { name: zh ? "计划令牌" : "Plan tokens", exact: true });
        const picker = tokens.getByRole("combobox", { name: zh ? "服务账号" : "Service account", exact: true });
        await expect(picker).toHaveValue(`${account.name} ${zh ? "已启用" : "Enabled"}`);
        await expect(picker).toBeFocused();
        await picker.press("Enter");
        const menu = page.getByRole("listbox", { name: zh ? "服务账号" : "Service account", exact: true });
        await expect(menu.locator(".vq-option-header > span")).toHaveText([
            zh ? "账号名称" : "Account name",
            zh ? "状态" : "Status",
            "",
        ]);
        await expect(menu.getByRole("option").locator('[data-tone="success"]')).toHaveText(zh ? "已启用" : "Enabled");
        await picker.press("Escape");
        const issueName = zh ? "签发令牌" : "Issue token";
        await tokens.getByRole("button", { name: issueName, exact: true }).click();
        const issue = page.getByRole("dialog", { name: issueName, exact: true });
        await expect(issue.getByRole("combobox", { name: zh ? "操作" : "Operations", exact: true })).toBeVisible();
        await expect(issue.getByRole("combobox", { name: zh ? "令牌用途" : "Token purpose", exact: true })).toHaveCount(
            0,
        );
        if (!zh) {
            await issue.getByRole("checkbox", { name: plan.name }).check();
            await issue.getByRole("button", { name: issueName, exact: true }).click();
            await page.getByRole("button", { name: "OK", exact: true }).click();
            const delivery = page.getByRole("dialog", { name: "One-time token", exact: true });
            await expect(delivery.getByRole("textbox")).toHaveValue("synthetic-one-time-token");
            await delivery.getByRole("button", { name: "Dismiss token", exact: true }).click();
            await expect(drawer.getByText("synthetic-one-time-token", { exact: true })).toHaveCount(0);
        } else {
            await page.keyboard.press("Escape");
        }
        expect(filters.length).toBeGreaterThan(0);
        expect(filters.every((filter) => filter === "EXECUTION")).toBe(true);
        await expect(input).toHaveValue("Retained draft");
        await action.press("Enter");
        await expect(accounts).toBeVisible();
        expect(authorizations).toBe(2);
    });
}

test("service token scope has inline validation and purpose stays a server filter", async ({ page }) => {
    await consoleFixture(page);
    const account = { id: "33333333-3333-4333-8333-333333333333", name: "Synthetic CI", disabled: false };
    const plan = { id: "44444444-4444-4444-8444-444444444444", name: "Synthetic plan" };
    await page.route("**/service-accounts?*", (route) => route.fulfill({ json: pageData([account]) }));
    await page.route("**/execution-plans?*", (route) => route.fulfill({ json: pageData([plan]) }));
    const tokenFilters: Array<string | null> = [];
    await page.route("**/tokens?*", (route) => {
        tokenFilters.push(new URL(route.request().url()).searchParams.get("purpose"));
        return route.fulfill({ json: pageData() });
    });
    let writes = 0;
    await page.route("**/tokens", (route) => {
        if (route.request().method() === "POST") writes++;
        return route.fulfill({ json: {} });
    });

    await page.goto("/execution-plans");
    await page.getByRole("tab", { name: "Service accounts", exact: true }).click();
    const accounts = page.getByRole("table", { name: "Service accounts", exact: true });
    await expect(accounts.getByText(account.name)).toBeVisible();
    await expectCompactColumns(page, accounts, [
        "Active tokens",
        "Owned registered devices",
        "Created at",
        "Last token issued at",
        "Status",
    ]);
    await page.getByRole("button", { name: "Manage service tokens", exact: true }).click();
    const tokens = page.getByRole("tabpanel", { name: "Service tokens", exact: true });
    await tokens.getByRole("button", { name: "Issue token", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Issue token", exact: true });
    await dialog.getByRole("button", { name: "Issue token", exact: true }).click();
    const plans = dialog.getByRole("group", { name: "Allowed plans", exact: true });
    await expect(plans).toHaveAttribute("aria-invalid", "true");
    await plans.getByRole("checkbox", { name: plan.name }).focus();
    await expectNumberedChoices(plans.getByRole("table"), ["1"]);
    await expect(plans).not.toHaveAttribute("aria-invalid", "true");
    expect(writes).toBe(0);
    await page.keyboard.press("Escape");

    await tokens.getByRole("button", { name: "Filter", exact: true }).press("Enter");
    await page.getByRole("menuitem", { name: "Token purpose", exact: true }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name: "Maintenance", exact: true }).press("Enter");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(tokens.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    expect(tokenFilters).toContain("MAINTENANCE");
    await tokens.getByRole("button", { name: "All", exact: true }).click();
    await expect(tokens.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
});

test("workspace skills load once and toggle default versions in the same row", async ({ page }) => {
    await consoleFixture(page, "zh");
    const skills = Array.from({ length: 101 }, (_, index) => ({
        versionId: `33333333-3333-4333-8333-${String(index).padStart(12, "0")}`,
        name: `Checklist ${index}`,
        code: `CHECK_${index}`,
        revision: 1,
        scripted: false,
        enabled: true,
        permitted: true,
        hasGrant: true,
        shared: true,
        uses: 0,
    }));
    const requests: URLSearchParams[] = [];
    await page.route("**/workspaces/*/skills?*", (route) => {
        requests.push(new URL(route.request().url()).searchParams);
        return route.fulfill({ json: { ...pageData(skills), size: skills.length } });
    });
    await page.goto("/workspaces?tab=agent-settings");
    const table = page.getByRole("table", { name: "工作区技能" });
    await expect(table.locator("tbody tr")).toHaveCount(101);
    const widths = await table
        .locator("thead th")
        .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
    expect(widths[0]).toBe(50);
    expect(Math.min(...widths.slice(1))).toBeGreaterThanOrEqual(100);
    const section = table.locator("xpath=ancestor::section[1]");
    await expect(section.locator(".vq-data-table-size, .vq-data-table-footer")).toHaveCount(0);
    await expect(table.getByRole("columnheader", { name: "选中状态" })).toBeVisible();
    const row = table.getByRole("row").filter({ hasText: "Checklist 100" });
    const select = row.getByRole("button", { name: "选择", exact: true });
    const remove = row.getByRole("button", { name: "移除", exact: true });
    await expect(row.getByText("未选中", { exact: true })).toBeVisible();
    await select.click();
    await expect(row.getByText("已选中", { exact: true })).toBeVisible();
    await expect(remove.locator("svg.lucide-circle-minus")).toBeVisible();
    await expect(section.getByText(skills[100].versionId)).toHaveCount(0);
    await expect(remove).toHaveClass(/vq-btn-danger/);
    const [red, green, blue] = await remove
        .locator("svg")
        .evaluate((icon) => getComputedStyle(icon).color.match(/\d+/g)!.map(Number));
    expect(red).toBeGreaterThan(Math.max(green, blue));
    await remove.click();
    await expect(row.getByText("未选中", { exact: true })).toBeVisible();
    await expect(select.locator("svg.lucide-circle-plus")).toBeVisible();
    expect(requests).toHaveLength(1);
    expect(requests[0].get("manage")).toBe("true");
    expect(requests[0].get("all")).toBe("true");
    expect(requests[0].has("page") || requests[0].has("size")).toBe(false);
});

test("skill file preview renders markdown and switches between attachments and read-only source", async ({ page }) => {
    await consoleFixture(page, "zh");
    const versionId = "33333333-3333-4333-8333-333333333333";
    const skill = {
        versionId,
        name: "Preview",
        code: "PREVIEW",
        revision: 1,
        enabled: true,
        permitted: true,
        shared: true,
        uses: 0,
    };
    const main = "# 操作说明\n\n**检查**\n\n<img src='https://invalid.example/sample' onerror='alert(1)'>";
    const script = "print('preview')";
    const text = "文".repeat(8192);
    const image = "assets/demo.png";
    const svg = "assets/icon.SVG";
    const external: string[] = [];
    await page.route("https://invalid.example/svg-resource", (route) => {
        external.push(route.request().url());
        return route.abort();
    });
    const notes = "docs/附录.md";
    const source = "scripts/check.py";
    const csv = "data/results.csv";
    const rows = '\uFEFF编号,名称,备注,数量\r\n001,"优惠券,会员","第一行\n""第二行""",0\r\n002,,=1+2,3\r\n';
    const large = "data/large.csv";
    const largeRows = "code,name\n" + "A,Large sample\n".repeat(5500);
    const empty = "data/empty.CSV";
    const broken = "data/broken.csv";
    const wide = "data/wide.csv";
    const contents: Record<string, string> = {
        "SKILL.md": main,
        [svg]:
            '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24">' +
            '<rect width="24" height="24"/>' +
            '<image href="https://invalid.example/svg-resource" width="16" height="16"/></svg>',
        [notes]: text + "\n\n## 末尾",
        [source]: script,
        [csv]: rows,
        [empty]: "code,name\n",
        [broken]: 'code,name\n001,"invalid',
        [wide]: "code,notes\n" + ("012," + "W".repeat(120) + "\n").repeat(32),
        [large]: largeRows,
    };
    const fetched: string[] = [];
    let single = false;
    await page.route("**/workspaces/*/skills?*", (route) => route.fulfill({ json: pageData([skill]) }));
    await page.route("**/workspaces/*/skills/" + versionId + "**", (route) => {
        const file = new URL(route.request().url()).searchParams.get("file");
        if (file) {
            fetched.push(file);
            const base64 =
                file === image
                    ? "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
                    : Buffer.from(contents[file]).toString("base64");
            return route.fulfill({ json: { base64 } });
        }
        const paths = single ? ["SKILL.md"] : [image, ...Object.keys(contents)];
        const files = Object.fromEntries(
            paths.filter((path) => path !== image).map((path) => [path, contents[path].substring(0, 8192)]),
        );
        return route.fulfill({
            json: {
                files,
                manifest: {
                    files: paths.map((path) => ({
                        path,
                        script: path === source,
                        size: Buffer.byteLength(contents[path] ?? ""),
                    })),
                },
            },
        });
    });
    await page.goto("/workspaces?tab=agent-settings");
    const view = page.getByRole("table", { name: "工作区技能" }).getByRole("button", { name: "查看", exact: true });
    await view.click();
    const dialog = page.getByRole("dialog", { name: "Preview" });
    const checkPreview = async () => {
        await expect(dialog.getByRole("note")).toHaveCount(0);
        await expect(dialog.getByRole("button", { name: "附件预览" })).toHaveCount(0);
        const heading = requirePresent(await dialog.locator(".vq-card-heading").boundingBox());
        const body = requirePresent(await dialog.locator(".vq-skill-preview").boundingBox());
        expect(body.y - heading.y - heading.height).toBeCloseTo(20, 0);
    };
    await expect(dialog.getByRole("heading", { name: "操作说明" })).toBeVisible();
    await checkPreview();
    await expect(dialog.locator(".vq-agent-md strong")).toHaveText("检查");
    await expect(dialog.locator("img")).toHaveCount(0);
    const box = await dialog.boundingBox();
    const open = (name: string) => dialog.getByRole("button", { name, exact: true }).click();
    await open(source);
    const editor = dialog.locator(".monaco-editor");
    await expect(editor.locator(".view-lines")).toContainText("preview", { timeout: 20000 });
    await checkPreview();
    await editor.locator(".view-line").first().click();
    await page.keyboard.type("edited");
    await expect(editor.locator(".view-lines")).toHaveText(script);
    await page.keyboard.press("Tab");
    await expect(editor.locator(":focus")).toHaveCount(0);
    await expect(dialog.getByText("隔离运行")).toHaveCount(0);
    expect(await dialog.boundingBox()).toEqual(box);
    expect(fetched).toEqual([]);
    await open(image);
    await expect(dialog.getByRole("img", { name: image })).toHaveJSProperty("naturalWidth", 1);
    await open(svg);
    const icon = dialog.getByRole("img", { name: svg });
    await expect(icon).toHaveAttribute("src", /^data:image\/svg\+xml;base64,/);
    await expect(icon).toHaveJSProperty("naturalWidth", 24);
    await expect(dialog.locator("section svg, section object, section iframe")).toHaveCount(0);
    expect(external).toEqual([]);
    await open(notes);
    await expect(dialog.getByRole("heading", { name: "末尾" })).toBeVisible();
    await open(csv);
    const table = dialog.getByRole("table", { name: csv });
    const viewport = dialog.locator(".vq-skill-csv");
    await expect(viewport).toHaveCSS("border-width", "1px");
    await expect(table).toHaveCSS("border-width", "0px");
    await expect(table.getByRole("columnheader").first()).toHaveCSS("border-top-width", "0px");
    await expect(table.getByRole("columnheader")).toHaveText(["#", "编号", "名称", "备注", "数量"]);
    await expect(table.getByRole("row")).toHaveCount(3);
    expect(await table.getByRole("row").nth(1).getByRole("cell").allTextContents()).toEqual([
        "1",
        "001",
        "优惠券,会员",
        '第一行\n"第二行"',
        "0",
    ]);
    await expect(table.getByRole("row").nth(2).getByRole("cell")).toHaveText(["2", "002", "", "=1+2", "3"]);
    await open(empty);
    await expect(dialog.getByRole("table", { name: empty })).toContainText("暂无数据");
    await open(broken);
    await expect(dialog.getByRole("alert")).toContainText("CSV 格式有误");
    await expect(dialog.locator("pre")).toHaveText(contents[broken]);
    await open(wide);
    const header = dialog.getByRole("columnheader", { name: "code", exact: true });
    const origin = requirePresent(await header.boundingBox());
    await viewport.evaluate((el) => el.scrollTo(150, 200));
    expect(await viewport.evaluate((el) => [el.scrollLeft, el.scrollTop])).toEqual([150, 200]);
    expect(await header.boundingBox()).toEqual(origin);
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(fetched).toEqual([image, svg, notes]);
    await open(large);
    await expect(dialog.locator("iframe")).toHaveAttribute("sandbox", "allow-scripts");
    const frame = dialog.frameLocator("iframe");
    await expect(frame.locator("body")).toContainText("Large sample", { timeout: 15000 });
    expect(fetched).toEqual([image, svg, notes, large]);
    await open(csv);
    await expect(table).toBeVisible();
    expect(await dialog.boundingBox()).toEqual(box);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    single = true;
    await view.click();
    await expect(dialog.getByRole("heading", { name: "操作说明" })).toBeVisible();
    await expect(dialog.getByRole("navigation")).toHaveCount(0);
    await checkPreview();
    const singleBox = await dialog.evaluate((element) => {
        const body = element.querySelector(".vq-skill-preview > section")!;
        const { width, height } = element.getBoundingClientRect();
        return {
            width,
            height,
            overflow: body.scrollHeight - body.clientHeight,
        };
    });
    expect(singleBox.width).toBeLessThan(800);
    expect(singleBox.height).toBeLessThan(480);
    expect(singleBox.width / singleBox.height).toBeCloseTo(5 / 3, 2);
    expect(singleBox.overflow).toBe(0);
});

test("Agent model settings keep the same feedback dialog and rejected selection", async ({ page }) => {
    await consoleFixture(page);
    const model = { id: "33333333-3333-4333-8333-333333333333", name: "Example model", model: "model", enabled: true };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route("**/agent/settings", async (route) => {
        if (route.request().method() === "PUT") {
            await gate;
            return route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Synthetic conflict" } });
        }
        return route.fulfill({
            json: { defaultProviderId: null, agentProviderId: null, providerStatus: "UNCONFIGURED" },
        });
    });
    await page.route("**/ai/providers?*", async (route) => route.fulfill({ json: pageData([model]) }));
    await page.goto("/workspaces?tab=agent-settings");
    const settings = page.getByRole("tabpanel", { name: "Agent settings" });
    await expect(settings.getByRole("textbox", { name: "Agent name" })).toHaveCount(0);
    const controls = settings.locator(".vq-ai-request-group").nth(1).locator("textarea, input[type=checkbox]");
    await expect(controls).toHaveCount(7);
    for (const control of await controls.all()) {
        await expect(control).toHaveAccessibleDescription(/\S+/);
    }
    const provider = settings.getByRole("combobox", { name: "Workspace default provider", exact: true });
    await expect(provider).toHaveAccessibleDescription(/\S+/);
    await expect(provider).toHaveCSS("font-weight", "400");
    await provider.click();
    await page.getByRole("option", { name: "Example model model", exact: true }).click();
    await settings.getByRole("button", { name: "Save model settings", exact: true }).click();
    const result = page.locator(".vq-operation-result");
    await expect(result).toHaveAttribute("data-result", "pending");
    await page.keyboard.press("Escape");
    await expect(result).toHaveAttribute("data-result", "pending");
    release();
    await expect(result).toHaveAttribute("data-result", "failure");
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(settings.getByRole("combobox", { name: "Workspace default provider", exact: true })).toHaveValue(
        "Example model model",
    );
    await expect(settings).toBeVisible();
});
test("workspace creation waits for a confirmed result and retains a rejected draft", async ({ page }) => {
    await consoleFixture(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route("**/api/v1/workspaces", async (route) => {
        if (route.request().method() === "GET") return route.fallback();
        await gate;
        return route.fulfill({ status: 409, json: { code: "CONFLICT", message: "Workspace rejected" } });
    });
    await page.goto("/account");
    const trigger = page.getByRole("button", { name: "Add workspace", exact: true });
    await trigger.click();
    const form = page.getByRole("dialog", { name: "Add workspace", exact: true });
    await expect(form).toBeFocused();
    await form.getByRole("textbox", { name: "Key", exact: true }).fill("preserved_workspace");
    await form.getByRole("textbox", { name: "Name", exact: true }).fill("Preserved workspace");
    await form.getByRole("button", { name: "Create Workspace", exact: true }).click();
    const result = page.locator(".vq-operation-result");
    await expect(result).toHaveAttribute("data-result", "pending");
    const original = await result.elementHandle();
    await page.keyboard.press("Escape");
    await expect(result).toHaveAttribute("data-result", "pending");
    release();
    await expect(result).toHaveAttribute("data-result", "failure");
    expect(await result.evaluate((node, previous) => node === previous, original)).toBe(true);
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(form.getByRole("textbox", { name: "Key", exact: true })).toHaveValue("preserved_workspace");
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
});
test("administrator user creation completes in the original waiting dialog", async ({ page }) => {
    await consoleFixture(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route("**/api/v1/admin/users", async (route) => {
        await gate;
        return route.fulfill({ status: 201, json: { ...user, id: "new-user" } });
    });
    await page.goto("/admin/users");
    const trigger = page.getByRole("button", { name: "Create user", exact: true });
    await trigger.click();
    const form = page.getByRole("dialog", { name: "Create user", exact: true });
    await form.getByRole("textbox", { name: "Email", exact: true }).fill("new@example.com");
    await form.getByRole("textbox", { name: "Display name", exact: true }).fill("Example user");
    await form.getByLabel("Initial password (at least 12 characters)").fill("new-secret-1234");
    await form.getByRole("button", { name: "Create user", exact: true }).click();
    const result = page.locator(".vq-operation-result");
    await expect(result).toHaveAttribute("data-result", "pending");
    const original = await result.elementHandle();
    release();
    await expect(result).toHaveAttribute("data-result", "success");
    expect(await result.evaluate((node, previous) => node === previous, original)).toBe(true);
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(trigger).toBeFocused();
});
for (const succeeds of [true, false]) {
    test(`report evidence download keeps one waiting and result dialog (${succeeds ? "success" : "failure"})`, async ({
        page,
    }) => {
        await consoleFixture(page, "en", "OWNER");
        const runId = "44444444-4444-4444-8444-444444444444";
        const run = { id: runId, state: "FINISHED", source: "MANUAL", outcome: "PASSED" };
        const header = {
            run,
            statistics: { caseCount: 1, firstPassCount: 1, retryPassCount: 0, infrastructureErrorCount: 0 },
            gateAtExecution: { passed: true },
            gateNow: { passed: true },
        };
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        await page.route("**/api/v1/workspaces/*/**", async (route) => {
            const path = new URL(route.request().url()).pathname;
            if (path.endsWith("/report/header")) return route.fulfill({ json: header });
            if (path.endsWith("/events/stream"))
                return route.fulfill({
                    contentType: "text/event-stream",
                    body: "event: header\ndata: " + JSON.stringify(header) + "\n\n",
                });
            if (path.endsWith("/report/cases"))
                return route.fulfill({
                    json: pageData([
                        {
                            id: "case",
                            state: "FINISHED",
                            outcome: "PASSED",
                            attempts: [
                                {
                                    id: "attempt",
                                    attemptNo: 1,
                                    phase: "FINISHED",
                                    outcome: "PASSED",
                                    facts: {},
                                    compensations: [],
                                },
                            ],
                        },
                    ]),
                });
            if (path.endsWith("/display"))
                return route.fulfill({
                    json: { environment: {}, display: { title: "Example case", caseKey: "case", steps: [] } },
                });
            if (path.endsWith("/history"))
                return route.fulfill({ json: { items: [], nextSequence: 0, hasMore: false } });
            if (path.endsWith("/artifacts"))
                return route.fulfill({
                    json: pageData([
                        {
                            id: "artifact",
                            attemptId: "attempt",
                            caseExecutionId: "case",
                            attemptNo: 1,
                            kind: "LOG",
                            state: "AVAILABLE",
                            sizeBytes: 24,
                        },
                    ]),
                });
            if (path.endsWith("/artifacts/artifact")) {
                await gate;
                return succeeds
                    ? route.fulfill({ body: "synthetic evidence", contentType: "application/octet-stream" })
                    : route.fulfill({ status: 500, json: { message: "Synthetic evidence rejection" } });
            }
            return route.fallback();
        });
        await page.goto(`/reports?workspaceId=${workspace.id}&runId=${runId}`);
        await page.getByRole("tab", { name: "File evidence" }).click();
        const trigger = page.getByRole("button", { name: /^Download Log/ });
        await trigger.click();
        const result = page.locator(".vq-operation-result");
        await expect(result).toHaveAttribute("data-result", "pending");
        const original = await result.elementHandle();
        const download = succeeds ? page.waitForEvent("download") : undefined;
        release();
        await expect(result).toHaveAttribute("data-result", succeeds ? "success" : "failure");
        expect(await result.evaluate((node, previous) => node === previous, original)).toBe(true);
        if (download) expect((await download).suggestedFilename()).toBe("evidence-artifact.log");
        await result.getByRole("button", { name: "OK", exact: true }).click();
        await expect(trigger).toBeFocused();
    });
}
for (const language of ["en", "zh"] as const) {
    test(`inviting a member keeps one feedback dialog before handing over the private link (${language})`, async ({
        page,
    }) => {
        const zh = language === "zh";
        await consoleFixture(page, language);
        await installClipboardFixture(page);
        const url = "https://example.invalid/invite#token=private-fixture-" + "a".repeat(150);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        await page.route("**/workspaces/*/invitations", async (route) => {
            await gate;
            return route.fulfill({
                status: 201,
                json: { invitationUrl: url, delivery: "SKIPPED" },
            });
        });
        await page.goto("/workspaces?tab=members");
        await page.getByRole("tab", { name: zh ? "邀请" : "Invitations", exact: true }).click();
        const trigger = page.getByRole("button", { name: zh ? "邀请成员" : "Invite a member", exact: true });
        await trigger.click();
        const form = page.getByRole("dialog", { name: zh ? "邀请成员" : "Invite a member", exact: true });
        await form.getByRole("textbox", { name: zh ? "邮箱" : "Email", exact: true }).fill("member@example.com");
        await form.getByRole("button", { name: zh ? "创建邀请" : "Create invitation", exact: true }).click();
        const result = page.locator(".vq-operation-result");
        await expect(result).toHaveAttribute("data-result", "pending");
        const original = await result.elementHandle();
        release();
        await expect(result).toHaveAttribute("data-result", "success");
        expect(await result.evaluate((node, previous) => node === previous, original)).toBe(true);
        await expect(result).not.toContainText("private-fixture");
        await result.getByRole("button", { name: zh ? "确定" : "OK", exact: true }).click();
        const link = page.getByRole("dialog", { name: zh ? "邀请链接" : "Invitation link", exact: true });
        await expect(link).toBeVisible();
        await expect(form).toHaveCount(0);
        const group = link.locator(".vq-one-time-token");
        const input = group.getByRole("textbox", { name: zh ? "邀请链接" : "Invitation link" });
        const copy = group.getByRole("button", { name: zh ? "复制" : "Copy", exact: true });
        await expect(input).toHaveValue(url);
        await expect(input).not.toBeEditable();
        await expect(link.getByRole("button")).toHaveCount(2);
        await expect(group).toHaveCSS("height", "36px");
        await expect(group).toBeInViewport();
        await expect(copy).toBeInViewport();
        expect(await link.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        await input.focus();
        expect(
            await input.evaluate(
                (el: HTMLInputElement) => el.selectionStart === 0 && el.selectionEnd === el.value.length,
            ),
        ).toBe(true);
        await copy.click();
        await expect(link.getByRole("alert")).toContainText(zh ? "手动复制" : "manually");
        await copy.press("Enter");
        await expect(page.locator("body")).toHaveAttribute("data-copied-fixture", url);
        await expect(link.getByRole("alert")).toHaveCount(0);
        await expect(group.getByRole("button", { name: zh ? "已复制" : "Copied" })).toBeVisible();
        await expect(copy).toBeVisible();
        if (zh) await link.getByRole("button", { name: "关闭", exact: true }).click();
        else await page.keyboard.press("Escape");
        await expect(trigger).toBeFocused();
    });
}
test("AI provider options align status independently of the selected name", async ({ page }) => {
    await consoleFixture(page);
    const providers = [
        { id: "33333333-3333-4333-8333-333333333333", name: "Example · QA", model: "model", enabled: true },
        { id: "55555555-5555-4555-8555-555555555555", name: "Inactive provider", model: "model", enabled: false },
    ];
    await page.route("**/ai/providers?*", (route) => route.fulfill({ json: pageData(providers) }));
    await page.goto("/ai/generation-analysis");
    const picker = page.getByRole("combobox", { name: "Provider", exact: true });
    await picker.click();
    const first = page.getByRole("option", { name: "Example · QA Enabled", exact: true });
    const second = page.getByRole("option", { name: "Inactive provider Disabled", exact: true });
    const enabled = first.getByText("Enabled", { exact: true });
    const disabled = second.getByText("Disabled", { exact: true });
    await expect(enabled).toBeVisible();
    await expect(disabled).toBeVisible();
    await expect(page.getByRole("listbox")).toHaveCSS("padding-inline", "6px");
    await expect(first).toHaveCSS("padding-inline", "6px");
    expect(await enabled.evaluate((cell) => cell.getBoundingClientRect().left)).toBe(
        await disabled.evaluate((cell) => cell.getBoundingClientRect().left),
    );
    await second.click();
    await expect(picker.locator(".vq-option-summary")).toHaveText("Inactive provider · Disabled");
});

test("AI accepted generation remains pending until its confirmed terminal state", async ({ page }) => {
    await consoleFixture(page);
    const model = { id: "33333333-3333-4333-8333-333333333333", name: "Example model", model: "model", enabled: true };
    const generation = {
        id: "generation",
        purpose: "CASE_DRAFT",
        status: "RUNNING",
        output: {},
        original: {},
        createdAt: "2026-01-01T00:00:00Z",
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route("**/ai/providers?*", async (route) => route.fulfill({ json: pageData([model]) }));
    await page.route("**/ai/context", async (route) =>
        route.fulfill({
            json: { context: {}, provenance: {}, inputTokenBound: 10, reservedUsd: 0.1, contextHash: "context" },
        }),
    );
    await page.route("**/ai/generations", async (route) => route.fulfill({ json: generation }));
    await page.route("**/ai/generations/generation", async (route) => {
        await gate;
        return route.fulfill({ json: { ...generation, status: "SUCCEEDED" } });
    });
    await page.goto("/ai/generation-analysis");
    await page
        .getByRole("textbox", { name: "Requirement / expected-result basis", exact: true })
        .fill("Review an example case");
    await page.getByRole("button", { name: "Review selected context and estimate", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Operation succeeded", exact: true })
        .getByRole("button", { name: "OK", exact: true })
        .click();
    await page.getByRole("button", { name: "Generate with reviewed context", exact: true }).click();
    const result = page.getByRole("dialog", { name: /^Proposed output · / });
    const pending = result.getByRole("status", { name: "Running" });
    const spinner = pending.locator("svg");
    await expect(spinner).toBeVisible();
    await expect(pending).toHaveText("");
    const expectCenteredSpinner = async () => {
        const [indicator, body] = await Promise.all([spinner.boundingBox(), pending.boundingBox()]);
        if (!indicator || !body) throw new Error("Missing generation progress indicator");
        expect(indicator.x + indicator.width / 2).toBeCloseTo(body.x + body.width / 2, 0);
        expect(indicator.y + indicator.height / 2).toBeCloseTo(body.y + body.height / 2, 0);
    };
    await expectCenteredSpinner();
    await resizeDrawer(result, "wide");
    await expectCenteredSpinner();
    await resizeDrawer(result, "narrow");
    const original = await result.elementHandle();
    release();
    await expect(result).toHaveAccessibleName("Proposed output · Completed");
    expect(await result.evaluate((node, previous) => node === previous, original)).toBe(true);
    const panes = result.locator(".vq-monaco");
    const key = result.getByRole("textbox", { name: "New resource key" });
    const name = result.getByRole("textbox", { name: "New resource name" });
    const actions = result.locator(".vq-ai-actions");
    await expect(actions.getByRole("button")).toHaveText(["Accept as DRAFT", "Reject"]);
    const rows = await Promise.all([panes.nth(0), panes.nth(1), key, name, actions].map((row) => row.boundingBox()));
    for (const [index, row] of rows.entries()) {
        expect(requirePresent(row).x).toBeCloseTo(requirePresent(rows[0]).x, 0);
        expect(requirePresent(row).width).toBeCloseTo(requirePresent(rows[0]).width, 0);
        if (index > 0)
            expect(requirePresent(row).y).toBeGreaterThanOrEqual(
                requirePresent(rows[index - 1]).y + requirePresent(rows[index - 1]).height,
            );
    }
    const reject = requirePresent(await actions.getByRole("button", { name: "Reject" }).boundingBox());
    const accept = requirePresent(await actions.getByRole("button", { name: "Accept as DRAFT" }).boundingBox());
    expect(accept.width).toBeGreaterThan(reject.width);
    expect(reject.x + reject.width).toBeCloseTo(requirePresent(rows[4]).x + requirePresent(rows[4]).width, 0);
});
test("AI unresolved progress is dismissed when its workspace view leaves", async ({ page }) => {
    await consoleFixture(page);
    // Only shorten the observation window for the generation state, verifying that a pending hint remains after
    // polling ends, then collapse the hint through the real leave-workspace flow.
    await page.addInitScript(() => {
        const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
        AbortSignal.timeout = (milliseconds) => nativeTimeout(milliseconds === 40_000 ? 20 : milliseconds);
    });
    const model = { id: "33333333-3333-4333-8333-333333333333", name: "Example model", model: "model", enabled: true };
    let historyReads = 0;
    await page.route("**/ai/providers?*", async (route) => route.fulfill({ json: pageData([model]) }));
    await page.route("**/ai/context", async (route) =>
        route.fulfill({
            json: { context: {}, provenance: {}, inputTokenBound: 10, reservedUsd: 0.1, contextHash: "context" },
        }),
    );
    await page.route("**/ai/generations?*", async (route) => {
        historyReads++;
        return route.fulfill({ json: pageData() });
    });
    await page.route("**/ai/generations", async (route) =>
        route.fulfill({
            json: { id: "generation", purpose: "CASE_DRAFT", status: "RUNNING", createdAt: "2026-01-01T00:00:00Z" },
        }),
    );
    await page.goto("/account");
    await openAiSection(page, "generation-analysis");
    await page
        .getByRole("textbox", { name: "Requirement / expected-result basis", exact: true })
        .fill("Review an example case");
    await page.getByRole("button", { name: "Review selected context and estimate", exact: true }).click();
    await page
        .getByRole("dialog", { name: "Operation succeeded", exact: true })
        .getByRole("button", { name: "OK", exact: true })
        .click();
    await page.getByRole("button", { name: "Generate with reviewed context", exact: true }).click();
    await expect.poll(() => historyReads).toBeGreaterThanOrEqual(2);
    const result = page.getByRole("dialog", { name: "Proposed output · Running" });
    await expect(result.getByRole("status")).toHaveText(
        "Refresh history to inspect or cancel the durable reservation.",
    );
    await expect(result.getByRole("status", { name: "Running" })).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(/\/account$/);
    await expect(result).toHaveCount(0);
});

test("plan triggers retry an ambiguous receipt after another plan and reload", async ({ page }) => {
    await consoleFixture(page, "en", "EXECUTOR");
    const plans = ["alpha", "beta"].map((name) => ({
        id: crypto.randomUUID(),
        name,
        overlapPolicy: "QUEUE",
        revision: 1,
        archived: false,
    }));
    await page.route("**/execution-plans?*", (route) => route.fulfill({ json: pageData(plans) }));
    await page.route("**/execution-plans/*/step-files", (route) => {
        const id = new URL(route.request().url()).pathname.split("/").at(-2);
        return route.fulfill({
            json: { revision: requirePresent(plans.find((plan) => plan.id === id)).revision, files: {} },
        });
    });
    const keys: string[] = [];
    const runs = new Map<string, string>();
    await page.route("**/execution-plans/*/trigger", (route) => {
        const key = route.request().headers()["idempotency-key"];
        expect(key).toBeTruthy();
        keys.push(key);
        if (!runs.has(key)) runs.set(key, crypto.randomUUID());
        if (keys.length === 1) return route.abort();
        return route.fulfill({ json: { runId: runs.get(key), decision: "ENQUEUED" } });
    });
    await page.route("**/api/v1/workspaces/*/runs/*", (route) =>
        route.fulfill({ json: { state: "FINISHED", source: "MANUAL" } }),
    );
    await page.goto("/execution-plans");
    const action = (name: string, button = "Trigger") =>
        page.getByRole("row").filter({ hasText: name }).getByRole("button", { name: button, exact: true });
    await action("alpha").click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(page.getByRole("button", { name: "Create plan", exact: true })).toHaveCount(0);
    await action("beta").click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Trigger status" })).toBeVisible();
    plans[0].revision++;
    await page.reload();
    await action("alpha", "Retry this trigger").click();
    await expect(page.getByText(/This plan has changed/)).toBeVisible();
    await page.getByRole("button", { name: "Confirm", exact: true }).click();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Trigger status" })).toContainText(requirePresent(runs.get(keys[0])));
    expect(keys[2]).toBe(keys[0]);
    expect(runs.size).toBe(2);
    await page.keyboard.press("Escape");
    await action("alpha").click();
    await expect.poll(() => runs.size).toBe(3);
});

test("plan choices keep selections when loading additional eligible devices", async ({ page }) => {
    await consoleFixture(page);
    const reads: URLSearchParams[] = [];
    const pageOne = crypto.randomUUID(),
        pageLast = crypto.randomUUID();
    await page.route("**/devices?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        reads.push(params);
        const number = Number(params.get("page"));
        const row =
            number === 1
                ? { runtimeId: pageOne, name: "First", trustStatus: "MANAGED" }
                : { runtimeId: pageLast, name: "Last", trustStatus: "USER_REGISTERED" };
        return route.fulfill({
            json: {
                page: number,
                size: Number(params.get("size")),
                total: params.get("ids") ? 1 : 101,
                totalPages: params.get("ids") ? 1 : 2,
                items: [row],
            },
        });
    });
    await page.goto("/execution-plans");
    await page.getByRole("button", { name: "Create plan", exact: true }).click();
    const plan = page.getByRole("dialog", { name: "Create plan" });
    const devices = plan.getByRole("region", { name: "Runtimes" });
    await expect(devices).toBeVisible();
    expect(await devices.evaluate((area) => area.clientWidth)).toBeGreaterThan(250);
    await plan.getByRole("checkbox", { name: "Select execution device First" }).check();
    expect(reads).toHaveLength(1);
    await expect(plan.getByRole("button", { name: "Last page", exact: true })).toHaveCount(0);
    await expect(plan.getByRole("searchbox")).toHaveCount(0);
    await expect(plan.getByRole("combobox", { name: "Browsers", exact: true })).toHaveAccessibleDescription(/Chromium/);
    await plan.getByRole("button", { name: "Load more", exact: true }).click();
    await plan.getByRole("checkbox", { name: "Select execution device Last" }).check();
    await expectNumberedChoices(plan.getByRole("table", { name: "Runtimes" }), ["1", "2"]);
    const trust = devices.locator("tbody .vq-state");
    await expect(trust).toHaveText(["Managed", "User registered"]);
    await expect(trust.first()).toHaveAttribute("data-tone", "success");
    await expect(trust.last()).toHaveAttribute("data-tone", "neutral");
    await expect(plan.getByRole("checkbox", { name: "Select execution device First" })).toBeChecked();
    await expect(plan.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
    expect(reads.filter((p) => !p.has("ids")).map((p) => p.get("page"))).toEqual(["1", "2"]);
    expect(reads.every((p) => p.get("purpose") === "PLAN")).toBe(true);
    expect(reads.filter((p) => p.has("ids")).map((p) => p.get("ids"))).toEqual([]);
    await plan.getByRole("checkbox", { name: "Select execution device First" }).click();
    await expect(plan.getByRole("checkbox", { name: "Select execution device Last" })).toBeChecked();
});

test("token history resolves visible plans in bounded batches across accounts' tokens", async ({ page }) => {
    await consoleFixture(page);
    const account = { id: crypto.randomUUID(), name: "QA", disabled: false };
    const ids: string[] = Array.from({ length: 102 }, () => crypto.randomUUID()).sort();
    const tokens = [ids.slice(0, 100), ids.slice(99)].map((planIds) => ({
        id: crypto.randomUUID(),
        purpose: "EXECUTION",
        operations: [],
        planIds,
        expiresAt: "2099-02-01T00:00:00Z",
        consumed: false,
        revoked: false,
    }));
    const batches: string[][] = [];
    await page.route("**/service-accounts?*", (route) => route.fulfill({ json: pageData([account]) }));
    await page.route("**/tokens?*", (route) => route.fulfill({ json: pageData(tokens) }));
    await page.route("**/execution-plans?*", (route) => {
        const params = new URL(route.request().url()).searchParams;
        const batch = params.get("ids")?.split(",");
        if (!batch) return route.fulfill({ json: pageData() });
        expect(params.has("purpose")).toBe(false);
        expect(Number(params.get("size"))).toBe(batch.length);
        batches.push(batch);
        return route.fulfill({
            json: pageData(
                batch
                    .filter((id) => id !== ids[1])
                    .map((id) => ({ id, name: "History " + ids.indexOf(id), archived: true })),
            ),
        });
    });
    await page.goto("/execution-plans");
    await page.getByRole("tab", { name: "Service accounts", exact: true }).click();
    await page.getByRole("button", { name: "Manage service tokens", exact: true }).click();
    await expect(page.getByText("History 101", { exact: true })).toBeVisible();
    await expect(page.getByText("History 1", { exact: true })).toHaveCount(0);
    expect(batches.map((batch) => batch.length)).toEqual([50, 50, 2]);
    expect(batches.flat()).toEqual(ids);
});

for (const theme of ["light", "dark"]) {
    test(`workspace dialog buttons retain focus, form behavior and retry keys (${theme})`, async ({ page }) => {
        await consoleFixture(page);
        await page.addInitScript((theme) => localStorage.setItem("veriq.theme", theme), theme);
        const keys: string[] = [];
        await page.route("**/api/v1/workspaces", (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            keys.push(route.request().postDataJSON().requestId);
            return route.abort();
        });
        await page.goto("/account");
        const trigger = page.getByRole("button", { name: "Add workspace", exact: true });
        await expect(trigger).toHaveAttribute("type", "button");
        await trigger.press("Enter");
        const form = page.getByRole("dialog", { name: "Add workspace", exact: true });
        const submit = form.getByRole("button", { name: "Create Workspace", exact: true });
        await expect(submit).toHaveAttribute("type", "submit");
        await expect(submit).not.toHaveAttribute("data-vq-icon-only");
        await form.getByRole("textbox", { name: "Key", exact: true }).fill("demo");
        for (const name of ["First", "First", "Second"]) {
            await form.getByRole("textbox", { name: "Name", exact: true }).fill(name);
            await submit.press("Enter");
            await page.getByRole("button", { name: "OK", exact: true }).click();
        }
        expect(keys).toHaveLength(3);
        expect(keys[0]).toBeTruthy();
        expect(keys[0]).toBe(keys[1]);
        expect(keys[0]).not.toBe(keys[2]);
        await page.keyboard.press("Escape");
        await expect(trigger).toBeFocused();
    });
}

for (const [language, errorCode, expected] of [
    ["zh", "AI_PROVIDER_TIMEOUT", "等待模型响应超时"],
    ["en", "AI_OUTPUT_INVALID", "The model output failed validation"],
    ["zh", "AI_PROVIDER_ERROR", "未记录具体失败原因"],
] as const) {
    test(`generation failure explains ${errorCode} without resubmitting`, async ({ page }) => {
        await consoleFixture(page, language);
        const zh = language === "zh";
        const model = { id: crypto.randomUUID(), name: "Example model", enabled: true };
        let calls = 0;
        await page.route("**/ai/providers?*", (route) => route.fulfill({ json: pageData([model]) }));
        await page.route("**/ai/context", (route) =>
            route.fulfill({
                json: { context: {}, provenance: [], inputTokenBound: 10, reservedUsd: 0.1, contextHash: "context" },
            }),
        );
        await page.route("**/ai/generations", (route) => {
            calls++;
            return route.fulfill({
                status: 201,
                json: { id: crypto.randomUUID(), purpose: "CASE_DRAFT", status: "FAILED", errorCode },
            });
        });
        await page.goto("/ai/generation-analysis");
        await page.locator('.vq-ai-request textarea[id$="-prompt"]').fill("Open the home page");
        await page.locator('.vq-ai-request button[type="submit"]').click();
        await page
            .getByRole("dialog")
            .getByRole("button", { name: zh ? "确定" : "OK", exact: true })
            .click();
        await page.locator(".vq-ai-context-preview .vq-ai-generation-actions button").click();
        await expect(page.getByRole("dialog").getByRole("alert")).toContainText(expected);
        await expect(page.locator(".vq-ai-review")).toHaveCount(0);
        expect(calls).toBe(1);
    });
}

test("a failed skill list refresh after import retries the read without uploading again", async ({ page }) => {
    await consoleFixture(page, "en");
    const skill = {
        skillId: "66666666-6666-4666-8666-666666666666",
        versionId: "77777777-7777-4777-8777-777777777777",
        code: "CHECK",
        enabled: true,
        permitted: true,
        mine: true,
        isLatest: true,
        revision: 3,
        uses: 0,
    };
    const uploads: unknown[] = [];
    let failRead = false;
    let failures = 0;
    await page.route("**/account/skills?*", (route) => {
        if (failRead) {
            failures++;
            return route.fulfill({
                status: 503,
                json: { code: "UNAVAILABLE", message: "Cannot read list", requestId: "read-after-import" },
            });
        }
        return route.fulfill({ json: pageData([{ ...skill, name: uploads.length ? "Recovered" : "Review" }]) });
    });
    await page.route("**/account/skills", (route) => {
        uploads.push(route.request().postDataJSON());
        failRead = true;
        return route.fulfill({ json: { imported: 2 } });
    });
    await page.goto("/account");
    await page.getByRole("tab", { name: "My skills" }).click();
    const table = page.getByRole("table", { name: "My skills" });
    await expect(table).toContainText("Review");
    await page.getByRole("button", { name: "Upload skill" }).click();
    const dialog = page.getByRole("dialog", { name: "Upload skill" });
    await dialog.locator("[name=name]").fill("Bundle");
    await dialog.locator("[name=code]").fill("BUNDLE");
    await dialog.locator("input[type=file]").setInputFiles({
        name: "bundle.zip",
        mimeType: "application/zip",
        buffer: Buffer.from("sample"),
    });
    await dialog.getByRole("button", { name: "Upload", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("Imported 2 private document skills");
    await page.getByRole("button", { name: "OK" }).click();
    const alert = table.getByRole("alert");
    const retry = table.getByRole("button", { name: /Retry/ });
    await expect(table).not.toContainText("Review");
    await expect(alert).toContainText("Retry without uploading again");
    await expect(alert).toContainText("UNAVAILABLE");
    const first = failures;
    await retry.click();
    await expect.poll(() => failures).toBeGreaterThan(first);
    await expect(alert).toContainText("Retry without uploading again");
    await expect(retry).toBeEnabled();
    failRead = false;
    await retry.press("Enter");
    await expect(table).toContainText("Recovered");
    await expect(alert).toHaveCount(0);
    await expect(page.getByRole("searchbox", { name: "Search by name or code" })).toBeFocused();
    expect(uploads).toEqual([expect.objectContaining({ code: "BUNDLE", revision: 0, format: "ZIP" })]);
});

for (const language of ["zh", "en"]) {
    test(`user avatars preserve the first grapheme and the empty-name fallback (${language})`, async ({ page }) => {
        await consoleFixture(page, language);
        const names = [" 王芳", "Alex", " 𠮷丽", "👩🏽‍💻 Dev", "E\u0301ric", "   "];
        const users = names.map((displayName, index) => ({
            ...user,
            id: `33333333-3333-4333-8333-33333333333${index}`,
            email: `avatar-${index}@example.test`,
            displayName,
        }));
        await page.route("**/api/v1/admin/users?*", (route) => route.fulfill({ json: pageData(users) }));
        await page.goto("/admin/users");
        const table = page.getByRole("table", { name: language === "zh" ? "全部用户" : "All users" });
        const avatars = table.locator(".vq-avatar");
        await expect(avatars).toHaveText(["王", "A", "𠮷", "👩🏽‍💻", "E\u0301", "?"]);
        await expect(table.locator(".vq-admin-user-name")).toHaveText(names);
        await expect(table.locator('.vq-avatar[aria-hidden="true"]')).toHaveCount(names.length);
    });
}
