import type { PlatformComponents } from "@veriq/contracts";
import { expect, test, type Page } from "@playwright/test";
import { consoleFixture, pageData, workspace } from "./support/mock-console";

const workspacePath = `/api/v1/workspaces/${workspace.id}`;
const runId = "44444444-4444-4444-8444-444444444444";
const defectId = "55555555-5555-4555-8555-555555555555";
const runPath = `${workspacePath}/runs/${runId}`;
const reportPath = `/reports?workspaceId=${workspace.id}&runId=${runId}#system-logs`;
const time = "2026-06-30T12:30:00Z";
const sourceRepository = { url: "https://source.example.test/project.git", ref: "main" };
const local = { key: "local", kind: "LOCAL", address: "veriq-local" };
const elk = { key: "elk", kind: "ELK", address: "https://elk.example.test" };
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
) {
    await page.route(`**${workspacePath}/test-defects**`, (route) => {
        const pathname = new URL(route.request().url()).pathname;
        const data = (value: unknown) => route.fulfill({ json: { data: value } });
        if (pathname.endsWith("/repair-context"))
            return data({
                defectId,
                runId,
                sourceRepository,
                knowledgeRepository,
                logCount: 4,
                suggestedActions: ["CHECK_SOURCE_REF", "VERIFY_WITH_RETEST"],
                repositoryEvidence,
            });
        return data(pathname.endsWith(defectId) ? defect : pageData([defect]));
    });
    await page.goto(`/quality/test-defects?workspaceId=${workspace.id}`);
    await page.getByRole("button", { name: defect.title }).click();
}

test("workspace settings validate and save only approved evidence sources", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await consoleFixture(page, "en", "OWNER");
    const writes: unknown[] = [];
    const details = {
        revision: 1,
        sourceRepository,
        knowledgeRepository: null,
        logSource: local,
        availableLogSources: [local, elk],
    };
    await page.route(`**${workspacePath}/quality/evidence-sources`, (route) => {
        if (route.request().method() === "GET") return route.fulfill({ json: { data: details } });
        const change = route.request().postDataJSON();
        writes.push(change);
        return route.fulfill({
            json: { data: { ...details, revision: 2, sourceRepository: change.sourceRepository, logSource: elk } },
        });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    const settings = page.getByRole("tabpanel", { name: "Evidence sources" });
    await settings.getByText("Legacy evidence settings", { exact: true }).click();
    const source = settings.getByRole("group", { name: "Source code repository" });
    const url = source.getByRole("textbox", { name: "Repository URL", exact: true });
    await expect(url).toHaveValue(sourceRepository.url);
    await url.fill("http://source.example.test/project.git");
    await settings.getByRole("button", { name: "Save evidence sources" }).click();
    await expect(url).toHaveAttribute("aria-invalid", "true");
    expect(writes).toEqual([]);
    await url.fill(sourceRepository.url);
    await source.getByRole("textbox", { name: "Repository ref", exact: true }).fill("release");
    await settings.getByRole("combobox", { name: "Log source" }).click();
    await page.getByRole("option", { name: /ELK/ }).click();
    await settings.getByRole("button", { name: "Save evidence sources" }).click();
    await expect(page.getByText("Evidence sources saved", { exact: true })).toBeVisible();
    expect(writes).toEqual([
        {
            revision: 1,
            sourceRepository: { ...sourceRepository, ref: "release" },
            knowledgeRepository: null,
            logSourceKey: "elk",
        },
    ]);
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(settings.getByRole("combobox", { name: "Log source" })).toContainText("ELK");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
});

test("log connections search and paginate through the workspace API", async ({ page }) => {
    await consoleFixture(page, "zh");
    const reads: Record<string, string>[] = [];
    await page.route(`**${connectionsPath}?*`, (route) => {
        const query = new URL(route.request().url()).searchParams;
        reads.push(Object.fromEntries(query));
        const rows =
            query.get("group") === "LOG"
                ? [{ ...sshConnection, name: query.get("page") === "2" ? "第二页日志" : "Checkout log" }]
                : [];
        return route.fulfill({
            json: { data: { ...pageData(rows), page: Number(query.get("page")), total: 26, totalPages: 2 } },
        });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    const logs = page.getByRole("region", { name: "日志连接", exact: true });
    await expect(logs.getByRole("cell", { name: "Checkout log", exact: true })).toBeVisible();
    await logs.getByRole("searchbox", { name: "搜索日志连接" }).fill("checkout");
    await expect.poll(() => reads).toContainEqual({ group: "LOG", page: "1", size: "25", q: "checkout" });
    await logs.getByRole("button", { name: "2", exact: true }).click();
    await expect(logs.getByRole("cell", { name: "第二页日志", exact: true })).toBeVisible();
    expect(reads).toContainEqual({ group: "LOG", page: "2", size: "25", q: "checkout" });
    expect(reads).toContainEqual({ kind: "GIT", page: "1", size: "25" });
    await logs.getByRole("combobox", { name: "筛选日志连接类型" }).click();
    await page.getByRole("option", { name: "SSH 日志文件" }).click();
    await expect.poll(() => reads).toContainEqual({ kind: "SSH", page: "1", size: "25", q: "checkout" });
    await logs.getByRole("button", { name: "查看全部", exact: true }).click();
    await expect(logs.getByRole("cell", { name: "Checkout log", exact: true })).toBeVisible();
    await expect(logs.getByRole("searchbox", { name: "搜索日志连接" })).toHaveValue("");
});

test("ordinary edits preserve the existing SSH credential and check the saved connection", async ({ page }) => {
    await consoleFixture(page);
    const writes: unknown[] = [];
    let connection = sshConnection;
    await page.route(`**${connectionsPath}**`, (route) => {
        const url = new URL(route.request().url());
        if (route.request().method() === "GET") {
            const rows = url.searchParams.get("group") === "LOG" ? [connection] : [];
            return route.fulfill({ json: { data: pageData(rows) } });
        }
        const body = route.request().postDataJSON();
        writes.push({ method: route.request().method(), path: url.pathname, body });
        if (url.pathname.endsWith("/check")) return route.fulfill({ json: { data: { status: "OK" } } });
        connection = { ...sshConnection, name: body.name, revision: 4 };
        return route.fulfill({ json: { data: connection } });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    await page.getByRole("button", { name: "Edit connection Checkout log" }).click();
    const form = page.getByRole("dialog", { name: "Edit evidence connection" });
    await expect(form.getByLabel("SSH private key", { exact: true })).toHaveValue("");
    await form.getByRole("textbox", { name: "Connection name" }).fill("Main checkout log");
    await form.getByRole("button", { name: "Save connection" }).click();
    await expect(page.getByText("Evidence connection saved", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "OK", exact: true }).click();
    await page.getByRole("button", { name: "Check connection Main checkout log" }).click();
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
            return route.fulfill({ json: { data: pageData(query.get("group") === "LOG" ? [sshConnection] : []) } });
        }
        writes.push(route.request().postDataJSON());
        return route.fulfill({ json: { data: { ...sshConnection, revision: 4 } } });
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
                json: { data: pageData(new URL(request.url()).searchParams.get("kind") === "GIT" ? [] : [connection]) },
            });
        const { secret, ...body } = request.postDataJSON();
        writes.push({ ...body, secret });
        connection = { ...connection, ...body, revision: connection.revision + 1 };
        return route.fulfill({ json: { data: connection } });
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

test("new log connections use one tab per type and preserve inactive drafts", async ({ page }) => {
    await consoleFixture(page, "zh", "OWNER");
    await page.setViewportSize({ width: 1280, height: 800 });
    const writes: unknown[] = [];
    await page.route(`**${connectionsPath}**`, (route) => {
        if (route.request().method() === "GET") return route.fulfill({ json: { data: pageData() } });
        const body = route.request().postDataJSON();
        writes.push(body);
        return route.fulfill({
            json: { data: { ...body, id: sshConnection.id, revision: 1, credentialConfigured: false } },
        });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    await page.getByRole("button", { name: "添加日志连接", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "添加日志连接" });
    const tabs = dialog.getByRole("tablist", { name: "连接类型" });
    await expect(tabs.getByRole("tab")).toHaveText(["本地文件", "Elasticsearch", "SSH 日志文件"]);
    const local = dialog.getByRole("tabpanel", { name: "本地文件" });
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
        if (route.request().method() === "GET") return route.fulfill({ json: { data: pageData() } });
        const body = route.request().postDataJSON();
        writes.push(body);
        return route.fulfill({
            json: { data: { ...body, id: sshConnection.id, revision: 1, credentialConfigured: false } },
        });
    });
    await page.goto("/workspaces?tab=evidence-sources");
    await page.getByRole("button", { name: "Add Git repository", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add Git repository" });
    const tabs = dialog.getByRole("tablist", { name: "Repository role" });
    await expect(tabs.getByRole("tab")).toHaveText(["Source code repository", "Knowledge repository"]);
    const source = dialog.getByRole("tabpanel", { name: "Source code repository" });
    await source.getByRole("textbox", { name: "Connection name" }).fill("Source draft");
    const knowledgeTab = tabs.getByRole("tab", { name: "Knowledge repository" });
    await knowledgeTab.click();
    const knowledge = dialog.getByRole("tabpanel", { name: "Knowledge repository" });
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
            return route.fulfill({ json: { data: pageData(git ? rows : []) } });
        }
        const { secret, ...body } = route.request().postDataJSON();
        writes.push({ ...body, secret });
        const connection = { ...body, id: sshConnection.id, revision: 1, credentialConfigured: true };
        rows = [connection];
        return route.fulfill({ json: { data: connection } });
    });
    await page.goto("/workspaces?tab=evidence-sources");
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
    const collections: unknown[] = [];
    await page.route(`**${runPath}/**`, (route) => {
        const { pathname, search } = new URL(route.request().url());
        switch (pathname.slice(runPath.length)) {
            case "/report/header":
                return route.fulfill({ json: { data: header } });
            case "/report/cases":
                return route.fulfill({ json: { data: pageData() } });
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
                const message = current === 2 ? "Second page" : q ? "Filtered result" : "First page";
                return route.fulfill({
                    json: {
                        data: {
                            ...pageData([{ ...log, message }]),
                            page: current,
                            total: q ? 1 : 26,
                            totalPages: q ? 1 : 2,
                        },
                    },
                });
            }
            case "/system-logs/collect":
                collections.push(route.request().postDataJSON());
                return route.fulfill({ json: { data: { matched: 7, saved: 2 } } });
            default:
                return route.fallback();
        }
    });
    await page.goto(reportPath);
    const logs = page.getByRole("region", { name: "系统日志", exact: true });
    await expect(logs.getByRole("cell", { name: "First page" })).toBeVisible();
    await logs.getByRole("button", { name: "2", exact: true }).click();
    await expect(logs.getByRole("cell", { name: "Second page" })).toBeVisible();
    await logs.getByRole("searchbox", { name: "搜索系统日志" }).fill("checkout");
    await expect(logs.getByRole("cell", { name: "Filtered result" })).toBeVisible();
    expect(reads).toContain("?page=1&size=25&q=checkout");
    await logs.getByRole("button", { name: "采集系统日志" }).click();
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
    await expect(context.getByRole("link", { name: "View system logs" })).toHaveAttribute("href", reportPath);
    await expect(context.getByRole("link", { name: sourceRepository.url })).toHaveAttribute(
        "href",
        sourceRepository.url,
    );
    await expect(context.getByText("Verify the fix with a retest.")).toBeVisible();
    await expect(context.locator("details")).toHaveCount(0);
    expect(repoRequests).toEqual([]);
    await page.route(`**${runPath}/**`, (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname.endsWith("/report/header")) return route.fulfill({ json: { data: header } });
        if (pathname.endsWith("/events/stream")) return route.fulfill({ contentType: "text/event-stream", body: "" });
        if (pathname.endsWith("/system-logs"))
            return route.fulfill({
                json: {
                    data: pageData([
                        { id: defectId, eventAt: time, level: "ERROR", service: "checkout", message: "Correlated log" },
                    ]),
                },
            });
        return route.fallback();
    });
    await context.getByRole("link", { name: "View system logs" }).click();
    await expect(page).toHaveURL(reportPath);
    const logs = page.getByRole("region", { name: "System logs" });
    await expect(logs.getByRole("cell", { name: "Correlated log" })).toBeVisible();
    await expect(logs.getByRole("button", { name: "Collect system logs" })).toHaveCount(0);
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
    const source = context.locator("details").filter({ hasText: "源码仓库摘录" });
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
    await page.route(`**${workspacePath}/quality/evidence-sources`, (route) => {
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
