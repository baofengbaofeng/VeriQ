import { identityFixture } from "../support/control-session";
/**
 * Non-dataset resources verify unified creation, details, tabs, and return position through actual page
 * routes, with transport using only the independent HTTP fixture.
 */
import { inspectGeometry } from "../polish/geometry";
import { inspectMenus } from "../polish/drill-down";
import { expect, test } from "../../support/interactive-test";
import { additionalResourceKinds, resourcePages } from "../../../../apps/web/src/features/resources/resource-routes";
import { serveFormPages } from "../support/form-pages";
import { expectTabContentGap } from "../support/console-controls";

const draftFieldLabels = {
    FIXTURE: ["Prepare path", "准备 POST 路径"],
    ASSERTION: ["Target", "元素 Key"],
    ENVIRONMENT: ["Frontend URL", "前端 URL"],
    FLOW: ["Step ID", "步骤 ID"],
    CASE: ["Case key", "用例 Key"],
    SUITE: ["Case", "用例"],
} as const;

for (const language of ["en", "zh"] as const) {
    for (const kind of additionalResourceKinds) {
        test(`${kind} shares creation and detail structure in ${language}`, async ({ page }) => {
            test.setTimeout(60000);
            await page.setViewportSize(
                language === "zh" ? { width: 1280, height: 800 } : { width: 1920, height: 1080 },
            );
            await page.addInitScript((value) => {
                localStorage.setItem("veriq.language", value);
                localStorage.setItem("veriq.theme", value === "zh" ? "dark" : "light");
            }, language);
            async function review(state: string) {
                await page.evaluate(() => document.fonts.ready);
                expect.soft(await page.evaluate(inspectGeometry), state).toEqual([]);
                if (process.env.VERIQ_CAPTURE_VARIANTS)
                    await page.screenshot({
                        path: test.info().outputPath(kind + "-" + language + "-" + state + ".png"),
                    });
            }
            const ws = "00000000-0000-4000-8000-000000000001";
            const id = "00000000-0000-4000-8000-000000000002";
            const workspace = { id: ws, key: "console", name: "Console workspace", role: "OWNER", archived: false };
            const user = { id: "owner", email: "owner@example.test", displayName: "Owner", systemAdmin: false };
            const base = `/api/v1/workspaces/${ws}`;
            const path = resourcePages[kind].path;
            let resource: Record<string, unknown> | undefined;
            let draft: unknown;
            let reject = true;
            let writes = 0;
            let draftWrites = 0;
            const errors: string[] = [];
            page.on("pageerror", (error) => errors.push(error.message));
            await page.context().route("**/api/v1/**", (route) => route.abort());
            await page.route("**/api/v1/**", async (route) => {
                const req = route.request(),
                    url = new URL(req.url()),
                    current = url.pathname;
                const reply = (data: unknown) => route.fulfill({ json: data });
                const empty = { items: [], page: 1, size: 25, total: 0, totalPages: 0 };
                if (current === "/api/v1/setup") return reply({ initialized: true });
                if (current === "/api/v1/me") return reply(identityFixture(user));
                if (current === "/api/v1/workspaces")
                    return reply({
                        ...empty,
                        items: [{ ...workspace, workspaceId: workspace.id }],
                        total: 1,
                        totalPages: 1,
                    });
                if (current === base) return reply({ ...workspace, workspaceId: workspace.id });
                if (current === base + "/resources") {
                    if (req.method() === "POST") {
                        writes++;
                        expect(req.postDataJSON().kind).toBe(kind);
                        if (reject)
                            return route.fulfill({
                                status: 409,
                                json: { code: "CONFLICT", message: "Key already exists" },
                            });
                        const data = req.postDataJSON();
                        resource = {
                            id,
                            workspaceId: ws,
                            key: data.key,
                            name: data.name,
                            kind,
                            status: "DRAFT",
                            latestVersionId: null,
                        };
                        if (kind === "ENVIRONMENT") {
                            const roles = data.content.document.roles;
                            roles.push({ ...roles[0], roleKey: "secondary" });
                        }
                        draft = { resourceId: id, revision: 1, documentHash: "a".repeat(64), content: data.content };
                        return reply(resource);
                    }
                    expect(url.searchParams.get("page")).toBe("1");
                    expect(url.searchParams.get("size")).toBe("10");
                    return reply({
                        ...empty,
                        items: resource ? [resource] : [],
                        total: resource ? 1 : 0,
                        totalPages: resource ? 1 : 0,
                    });
                }
                if (current === `${base}/resources/${id}`) return reply(resource);
                if (current === `${base}/resources/${id}/draft`) {
                    if (req.method() === "PUT") draftWrites++;
                    return reply(draft);
                }
                if (current.endsWith("/resource-version-options/00000000-0000-4000-8000-000000000000"))
                    return route.fulfill({ status: 404, json: { code: "VERSION_NOT_FOUND", message: "No version" } });
                if (
                    current.endsWith("/table-queries") &&
                    req.method() === "POST" &&
                    req.postDataJSON().kind === "EDITOR_CHOICES"
                )
                    return reply({ id: "choices", revision: 1, expiresAt: "2099-01-01T00:00:00Z" });
                if (current.endsWith("/table-queries/choices"))
                    return reply({ ...empty, id: "choices", revision: 2, expiresAt: "2099-01-01T00:00:00Z" });
                if (current.includes("/table-queries")) return route.fallback();
                if (current.includes("resource-version-options/") && !current.endsWith("resource-version-options"))
                    return route.fulfill({ status: 404, json: { code: "VERSION_NOT_FOUND", message: "No version" } });
                if (current === "/api/v1/notifications") return reply({ items: [], unreadCount: 0 });
                return reply(empty);
            });
            await serveFormPages(page);
            await page.goto(path);
            const main = page.getByRole("main");
            const name = language === "en" ? "Name" : "名称";
            await expect(main.getByRole("textbox", { name, exact: true })).toHaveCount(0);
            const search = main.getByRole("searchbox").first();
            await expect(search).toBeVisible();
            await expect(main.locator(".vq-page-heading button[aria-haspopup=dialog] svg")).toBeVisible();
            await expect(main.getByRole("columnheader").first()).toHaveCSS(
                "color",
                language === "zh" ? "rgb(152, 162, 179)" : "rgb(102, 112, 133)",
            );
            await review("list");
            await inspectMenus(page, async (name, open) => {
                await open();
                await review(name);
            });
            await search.fill("narrow");
            await main.locator(".vq-page-heading button[aria-haspopup=dialog]").click();
            const creation = page.getByRole("dialog");
            await expect(creation).toBeFocused();
            await review("create");
            await creation.getByRole("textbox", { name, exact: true }).fill(`narrow ${kind}`);
            await creation
                .getByRole("textbox", { name: language === "en" ? "Key" : "标识", exact: true })
                .fill(`console_${kind.toLowerCase()}`);
            const create = creation.getByRole("button", {
                name: language === "en" ? "Create resource" : "创建资源",
                exact: true,
            });
            await create.click();
            await expect(page.getByRole("dialog").last()).toContainText("CONFLICT");
            await review("conflict");
            await page.getByRole("dialog").last().getByRole("button").last().click();
            await expect(creation.getByRole("textbox", { name, exact: true })).toHaveValue(`narrow ${kind}`);
            reject = false;
            await create.click();
            await expect(page.getByRole("dialog").last()).toContainText(
                language === "en" ? "Resource created" : "资源已创建",
            );
            await page.getByRole("dialog").last().getByRole("button").last().click();
            await expect(page).toHaveURL(`${path}/${id}?workspaceId=${ws}`);
            const tabs = main.getByRole("tablist", { name: language === "en" ? "Resource editor" : "资源编辑器" });
            await expect(tabs.getByRole("tab")).toHaveCount(4);
            const checkTabSpacing = async () => {
                const trail = await main.locator(".vq-breadcrumb").boundingBox();
                const row = await tabs.boundingBox();
                if (!trail || !row) throw new Error("Missing resource navigation");
                expect(row.y - trail.y - trail.height).toBeCloseTo(12, 1);
                await expectTabContentGap(
                    tabs,
                    main.locator(".vq-dataset-panels > [role=tabpanel]:visible > :visible").first(),
                );
            };
            await checkTabSpacing();
            await review("form");
            const nested = kind === "ASSERTION" || kind === "FLOW" || kind === "SUITE";
            const addCase = language === "en" ? "Add case" : "新增用例";
            if (kind === "SUITE") await main.getByRole("button", { name: addCase, exact: true }).click();
            if (kind === "ASSERTION") await main.getByRole("button", { name: /^(Edit|编辑) assertion_/ }).click();
            if (kind === "FLOW")
                await main
                    .getByRole("button", { name: language === "en" ? "Edit step open" : "编辑步骤 open", exact: true })
                    .click();
            const scope = nested ? page.getByRole("dialog") : main;
            const field = scope.getByRole(kind === "SUITE" ? "combobox" : "textbox", {
                name: draftFieldLabels[kind][language === "en" ? 0 : 1],
                exact: true,
            });
            const zh = language === "zh";
            if (kind === "ASSERTION") {
                await expect(
                    scope.getByRole("textbox", { name: zh ? "预期依据" : "Expected source", exact: true }),
                ).toHaveValue(zh ? "人工审核" : "Human review");
                const labels = zh
                    ? ["断言 ID", "断言类型", "严重性", "超时 ms", "运算符", "预期值方式"]
                    : ["Assertion ID", "Assertion type", "Severity", "Timeout", "Operator", "Expected value mode"];
                for (const [index, name] of labels.entries())
                    await expect(
                        scope.getByRole(index === 0 ? "textbox" : index === 3 ? "spinbutton" : "combobox", {
                            name,
                            exact: true,
                        }),
                    ).toHaveAccessibleDescription(/\S/);
            }
            if (kind === "FIXTURE") {
                for (const section of zh ? ["输入 Schema", "输出 Schema"] : ["Input schema", "Output schema"]) {
                    const add = scope.getByRole("table", { name: section, exact: true }).locator("tfoot");
                    for (const role of ["textbox", "checkbox", "combobox"] as const)
                        await expect(add.getByRole(role)).toHaveAccessibleDescription(/\S/);
                    await add.getByRole("combobox").click();
                    await page.getByRole("option", { name: "JSON", exact: true }).click();
                    const json = add.locator("[data-resource-inline-json]");
                    await expect(json).toHaveAccessibleDescription(/JSON/);
                    await json.fill("{");
                    await expect(json).toHaveAttribute("aria-invalid", "true");
                    await json.press("Escape");
                    await expect(json).toHaveAccessibleDescription(/type/);
                }
            }
            if (kind === "ENVIRONMENT") {
                const remove = main.getByRole("button", { name: /^(移除|Remove) secondary$/ });
                await remove.click();
                const confirm = page.getByRole("dialog");
                await expect(confirm).toContainText("secondary");
                await page.keyboard.press("Escape");
                await expect(remove).toBeFocused();
                await remove.press("Enter");
                await confirm.getByRole("button", { name: zh ? "取消" : "Cancel", exact: true }).click();
                await expect(remove).toBeFocused();
                await remove.press("Enter");
                await confirm.getByRole("button", { name: zh ? "移除" : "Remove", exact: true }).press("Enter");
                await expect(confirm).toBeHidden();
                await expect(remove).toHaveCount(0);
                await expect(
                    scope.getByLabel(zh ? "应用构建 SHA" : "Build SHA", { exact: true }),
                ).toHaveAccessibleDescription(/Git/);
                await expect(
                    scope.getByLabel(zh ? "允许来源 1" : "Allowed origins 1", { exact: true }),
                ).toHaveAccessibleDescription(/https:/);
            }
            if (kind === "FLOW") {
                const critical = scope.getByRole("checkbox", { name: zh ? "关键步骤" : "Critical", exact: true });
                await expect(critical).toHaveAccessibleDescription(/持久化|persistence/);
                await expect(scope.getByText(zh ? "关键步骤" : "Critical", { exact: true })).toBeVisible();
            }
            if (kind === "CASE")
                await expect(
                    scope.getByLabel(zh ? "持久化检查点" : "Persistence checkpoint", { exact: true }),
                ).toHaveAccessibleDescription(/写入|write/);
            if (kind !== "SUITE") await field.fill("");
            const submit =
                kind === "SUITE"
                    ? addCase
                    : nested
                      ? language === "en"
                          ? "Save"
                          : "保存"
                      : language === "en"
                        ? "Save draft"
                        : "保存草稿";
            await scope.getByRole("button", { name: submit, exact: true }).click();
            await expect(field).toHaveAttribute("aria-invalid", "true");
            await expect(scope.locator('[aria-invalid="true"]:visible')).toHaveCount(kind === "SUITE" ? 2 : 1);
            expect
                .soft(
                    await field.evaluate((control) => {
                        const bounds = control.getBoundingClientRect();
                        const headerBottom = document.querySelector(".vq-header")?.getBoundingClientRect().bottom ?? 0;
                        return bounds.top >= headerBottom && bounds.bottom <= innerHeight;
                    }),
                    "the invalid field stays visible beneath the sticky header",
                )
                .toBe(true);
            expect(draftWrites).toBe(0);
            if (kind === "FLOW") {
                await expect(field).toBeFocused();
                await page.keyboard.press("Tab");
                await expect(field).not.toBeFocused();
                await page.keyboard.press("Shift+Tab");
                await expect(field).toBeFocused();
                // An unchanged, empty step ID remains invalid across focus changes.
                await expect(field).toHaveAttribute("aria-invalid", "true");
                await field.fill("open");
                await expect(field).toHaveValue("open");
                expect(draftWrites).toBe(0);
            } else await field.focus();
            if (kind === "SUITE") await expect(field).toBeFocused();
            else await expect(field).not.toHaveAttribute("aria-invalid", "true");
            const choose = async (name: string, option: string) => {
                await scope.getByRole("combobox", { name, exact: true }).click();
                await page.getByRole("option", { name: option, exact: true }).click();
            };
            if (kind === "CASE") {
                const checkpoint = scope.getByRole("combobox", {
                    name: zh ? "持久化检查点" : "Persistence checkpoint",
                    exact: true,
                });
                for (const mode of ["WRITE", "READ"]) {
                    await choose(zh ? "读写类型" : "Case kind", mode);
                    await expect(checkpoint).toHaveAttribute("aria-required", String(mode === "WRITE"));
                    await expect(checkpoint.locator("xpath=ancestor::*[contains(@class,'vq-field')][1]")).toContainText(
                        mode === "WRITE" ? /\*/ : /^[^*]+$/,
                    );
                }
            }
            if (kind === "ASSERTION" || kind === "FLOW") {
                if (kind === "ASSERTION") {
                    await choose(zh ? "预期值方式" : "Expected value mode", zh ? "数据集查询" : "Dataset query");
                    for (const name of zh
                        ? ["查询别名", "查询操作", "查询字段"]
                        : ["Query alias", "Query operation", "Query field"])
                        await expect(
                            scope.getByRole(name === (zh ? "查询操作" : "Query operation") ? "combobox" : "textbox", {
                                name,
                                exact: true,
                            }),
                        ).toHaveAccessibleDescription(/\S/);
                    for (const op of ["contains", "filter", "path", "children", "field"]) {
                        await choose(zh ? "查询操作" : "Query operation", op);
                        if (op === "filter") {
                            const select = scope.getByRole("textbox", {
                                name: zh ? "返回字段" : "Selected field",
                                exact: true,
                            });
                            await expect(select).toHaveAccessibleDescription(/匹配行|matching row/);
                        }
                        const argument = scope.locator(".vq-typed-field").last().getByRole("combobox").first();
                        const hint =
                            op === "filter"
                                ? /比较|filter by/
                                : op === "children"
                                  ? /父节点|parent/
                                  : /字符串键|row key/;
                        await expect(argument).toHaveAccessibleDescription(hint);
                    }
                } else {
                    await choose(zh ? "动作" : "Action", zh ? "发送请求" : "API request");
                    await expect(
                        scope.getByRole("combobox", { name: zh ? "HTTP 方法" : "Method", exact: true }),
                    ).toHaveAccessibleDescription(/GET/);
                    await choose(zh ? "HTTP 方法" : "Method", "POST");
                    for (const hint of [/URL/, /Accept/, /请求体|body type/]) {
                        await expect(scope.locator(".vq-typed-field").filter({ hasText: hint })).toBeVisible();
                    }
                }
                const groups = scope.locator(".vq-typed-field");
                await expect(groups).toHaveCount(kind === "ASSERTION" ? 2 : 3);
                for (const group of await groups.all()) {
                    for (const input of await group.locator('input:visible, button[role="combobox"]:visible').all())
                        await expect(input).toHaveAccessibleDescription(/\S/);
                }
            }
            if (nested)
                await scope.getByRole("button", { name: language === "en" ? "Cancel" : "取消", exact: true }).click();
            await expect(page.getByRole("dialog")).toHaveCount(0);
            await tabs
                .getByRole("tab", { name: language === "en" ? "Content (JSON)" : "内容（JSON）", exact: true })
                .click();
            await expect(
                page.getByRole("textbox", { name: language === "en" ? "JSON source" : "JSON 源码", exact: true }),
            ).toBeVisible({ timeout: 15000 });
            await checkTabSpacing();
            await review("json");
            await tabs.getByRole("tab", { name: language === "en" ? "Versions" : "版本", exact: true }).click();
            const nestedTabs = main.locator(".vq-resource-settings-layout:visible .vq-default-tabs");
            await expectTabContentGap(tabs, nestedTabs);
            await expectTabContentGap(nestedTabs, main.locator(".vq-resource-diff-panel:visible"));
            await review("versions");
            await nestedTabs.getByRole("tab").nth(1).click();
            await expect(main.locator(".vq-resource-source-panel:visible")).toBeVisible();
            await review("source");
            await expect(page.getByRole("textbox", { name, exact: true })).not.toBeVisible();
            await tabs
                .getByRole("tab", { name: language === "en" ? "Settings & references" : "设置与引用", exact: true })
                .click();
            await expect(page.getByRole("textbox", { name, exact: true })).toHaveValue(`narrow ${kind}`);
            await expectTabContentGap(tabs, nestedTabs);
            await expectTabContentGap(nestedTabs, main.locator(".vq-resource-rename-form:visible"));
            await review("settings");
            await nestedTabs.getByRole("tab").nth(1).click();
            await expect(main.locator(".vq-resource-rename-form:visible")).toHaveCount(0);
            await review("references");
            await page.reload();
            await expect(tabs.getByRole("tab")).toHaveCount(4);
            await main
                .getByRole("navigation", { name: language === "en" ? "Breadcrumb" : "面包屑导航", exact: true })
                .getByRole("link")
                .last()
                .click();
            await expect(page).toHaveURL(path);
            await expect(search).toHaveValue("narrow");
            await review("results");
            const details = main.getByRole("link", { name: new RegExp(`narrow ${kind}`) });
            await expect(details.locator("svg use")).toHaveAttribute("href", /#settings$/u);
            await expect(details).toHaveAttribute("href", `${path}/${id}?workspaceId=${ws}`);
            await search.fill("narrow sample");
            await search.press("Enter");
            await details.click();
            await expect(page).toHaveURL(`${path}/${id}?workspaceId=${ws}`);
            await page.goBack();
            await expect(page).toHaveURL(path);
            await expect(search).toHaveValue("narrow sample");
            expect(writes).toBe(2);
            expect(errors).toEqual([]);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        });
    }
}
