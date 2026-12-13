/**
 * Use the real database, compilation Agent, and browser forms to verify plan and service-token management; all
 * resources are produced by actual issuance endpoints, and the test does not intercept APIs or inject fake
 * UI data; tokens are read only in the one-time display area and never written to test logs.
 */
import { randomUUID } from "node:crypto";
import { chooseLanguage, chooseWorkspace, editSource } from "../support/console-controls";
import { installed } from "../support/install-console";
import { test } from "../support/editor-fixture";
import { expect } from "@playwright/test";
import { acknowledgeOperation, editorScope, managedCompiler } from "../support/editor-fixture";

// Tokens exist only in this browser context and actual API responses; automatic network tracing, video, and
// screenshots are disabled, retaining manual layout evidence after the token is closed.
test.use({ screenshot: "off", trace: "off", video: "off" });

test("plan lifecycle, scoped tokens and report history through actual GUI", async ({ page }, testInfo) => {
    test.setTimeout(240000);
    await installed(page);
    const scope = await editorScope(page, `t16-plans-${randomUUID()}`);
    const base = `/api/v1/workspaces/${scope.workspaceId}`;

    // Compilation tasks have moved to the server; the test independently prepares an actually persisted cloud
    // device through the registration API, without starting a test browser engine or forging run results.
    const enrollmentAccount = await page.request.post(base + "/service-accounts", {
        headers: scope.headers,
        data: { name: "Enrollment fixture" },
    });
    expect(enrollmentAccount.status()).toBe(201);
    const accountId: string = (await enrollmentAccount.json()).data.id;
    const enrollment = await page.request.post(`${base}/service-accounts/${accountId}/tokens`, {
        headers: scope.headers,
        data: { purpose: "RUNTIME_ENROLLMENT" },
    });
    expect(enrollment.status()).toBe(201);
    const registered = await page.request.post("/api/v1/runtime/enrollments/service", {
        headers: { Authorization: `Bearer ${(await enrollment.json()).data.token}` },
        data: {
            name: "Plan browser fixture",
            sharedWithWorkspace: true,
            capabilities: { engineVersion: "0.1.0", os: "linux", arch: "x64", browsers: ["chromium"] },
        },
    });
    expect(registered.status()).toBe(201);
    const runtimeId: string = (await registered.json()).data.runnerId;
    const trusted = await page.request.put(`${base}/runtimes/${runtimeId}/trust`, {
        headers: scope.headers,
        data: { trustStatus: "MANAGED", allowCredentialDelivery: true },
    });
    expect(trusted.status()).toBe(200);
    const compiler = await managedCompiler(page, scope, "t16");
    async function publish(kind: string, key: string, document: unknown) {
        const created = await page.request.post(base + "/resources", {
            headers: scope.headers,
            data: { kind, key, name: key, content: { kind, document } },
        });
        expect(created.status(), await created.text()).toBe(201);
        const resource = (await created.json()).data,
            path = base + "/resources/" + resource.id;
        const preview = (await (await page.request.get(path + "/validation-preview")).json()).data;
        const queued = await page.request.post(path + "/validate", {
            headers: scope.headers,
            data: { revision: preview.revision, sourceHash: preview.sourceHash },
        });
        expect(queued.status()).toBe(202);
        await compiler.compile();
        const receipt = (
            await (
                await page.request.get(base + "/jobs/" + (await queued.json()).data.id + "/validation-receipt")
            ).json()
        ).data;
        const published = await page.request.post(path + "/publish", {
            headers: scope.headers,
            data: { revision: preview.revision, validationReceiptId: receipt.id },
        });
        expect(published.status(), await published.text()).toBe(201);
        return { resource, version: (await published.json()).data };
    }
    try {
        const catalog = await publish("ELEMENT_CATALOG", "catalog", {
            schemaVersion: "1.0",
            elements: [{ key: "name", locator: { by: "veriqId", value: "name" } }],
        });
        const caseVersion = await publish("CASE", "case", {
            schemaVersion: "1.0",
            caseKey: "case",
            title: "Plan case",
            kind: "READ",
            roleKey: "reader",
            catalogVersionId: catalog.version.id,
            steps: [{ id: "open", action: "goto", path: "/" }],
        });
        const suite = await publish("SUITE", "suite", {
            schemaVersion: "1.0",
            cases: [{ versionId: caseVersion.version.id }],
        });
        const secret = (
            await (
                await page.request.post(base + "/credentials", {
                    headers: scope.headers,
                    data: {
                        secretRef: "reader",
                        value: { token: "synthetic-ui-ci-secret" },
                        allowedIdentityIds: ["reader"],
                    },
                })
            ).json()
        ).data;
        const adapter = (
            await (
                await page.request.post(base + "/auth-adapters", {
                    headers: scope.headers,
                    data: {
                        configuration: {
                            kind: "HTTP_BEARER",
                            identityPath: "/me",
                            identityPointer: "/id",
                        },
                    },
                })
            ).json()
        ).data;
        const environment = await publish("ENVIRONMENT", "environment", {
            schemaVersion: "1.0",
            baseURL: "https://business.test",
            apiBaseURL: "https://business.test",
            allowedOrigins: ["https://business.test"],
            locale: "en-US",
            timezone: "UTC",
            roles: [
                {
                    roleKey: "reader",
                    authAdapterVersionId: adapter.versionId,
                    secretRef: "reader",
                    secretVersionId: secret.versionId,
                    allowedIdentityIds: ["reader"],
                },
            ],
        });
        await page.goto("/execution-plans");
        await chooseWorkspace(page, scope.workspaceId);
        await page.getByRole("button", { name: "Create plan", exact: true }).click();
        await page.getByRole("textbox", { name: "Plan name", exact: true }).fill("Scheduled GUI smoke");
        await page.getByRole("combobox", { name: "Suite", exact: true }).click();
        await page.getByRole("option", { name: suite.resource.name, exact: true }).click();
        await page.getByRole("combobox", { name: "Suite version", exact: true }).click();
        await page.getByRole("option", { name: "v1", exact: true }).click();
        await page.getByRole("combobox", { name: "Environment", exact: true }).click();
        await page.getByRole("option", { name: environment.resource.name, exact: true }).click();
        await page.getByRole("combobox", { name: "Environment version", exact: true }).click();
        await page.getByRole("option", { name: "v1", exact: true }).click();
        await page
            .getByRole("group", { name: "Runtimes" })
            .getByRole("checkbox", { name: "Select execution device Plan browser fixture", exact: true })
            .check();
        const variables = page.getByRole("textbox", { name: "Plan variables", exact: true });
        await editSource(variables, "invalid");
        await expect(page.locator("#plan-variables .view-lines")).toHaveText("invalid");
        await page.getByRole("button", { name: "Save plan", exact: true }).click();
        await expect(page.locator(".vq-field:has(#plan-variables)")).toHaveAttribute("data-invalid", "true");
        await expect(page.locator("#plan-variables .view-lines")).toHaveText("invalid");
        await editSource(variables, "{}");
        await expect(page.locator(".vq-field:has(#plan-variables)")).not.toHaveAttribute("data-invalid", "true");
        const saved = page.waitForResponse(
            (r) => r.url().endsWith("/execution-plans") && r.request().method() === "POST",
        );
        await page.getByRole("button", { name: "Save plan", exact: true }).click();
        const saveResponse = await saved;
        expect(saveResponse.status(), await saveResponse.text()).toBe(201);
        await acknowledgeOperation(page, "Execution plan created");
        const plan = (await saveResponse.json()).data;
        const plans = page.getByRole("table", { name: "Plan list", exact: true });
        const row = plans
            .getByRole("row")
            .filter({ has: page.getByRole("rowheader", { name: "Scheduled GUI smoke" }) });
        const matrixButton = row.getByRole("button", { name: "Preview execution matrix", exact: true });
        await page.setViewportSize({ width: 1280, height: 800 });
        await matrixButton.focus();
        const matrixRead = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/matrix-preview"));
        await page.keyboard.press("Enter");
        const previewResponse = await matrixRead;
        expect(previewResponse.status(), await previewResponse.text()).toBe(200);
        expect(new URL(previewResponse.url()).searchParams.get("revision")).toBe(String(plan.revision));
        const matrixDialog = page.getByRole("dialog", { name: "Preview execution matrix", exact: true });
        const matrixTable = matrixDialog.getByRole("table", { name: "Execution matrix", exact: true });
        for (const [label, id] of [
            [`case · v${caseVersion.version.versionNo}`, caseVersion.version.id],
            ["Plan browser fixture", runtimeId],
        ] as const) {
            const name = matrixTable.getByText(label, { exact: true });
            await name.hover();
            await expect(page.getByRole("tooltip")).toHaveText(id);
        }
        const sizeRead = page.waitForResponse(
            (r) => new URL(r.url()).searchParams.get("size") === "5" && r.url().includes("/matrix-preview"),
        );
        await matrixDialog.getByRole("combobox", { name: "Rows per page", exact: true }).click();
        await page.getByRole("option", { name: "5", exact: true }).click();
        expect((await sizeRead).status()).toBe(200);
        await page.keyboard.press("Escape");
        await expect(matrixDialog).toHaveCount(0);
        await expect(matrixButton).toBeFocused();
        await chooseLanguage(page, "zh");
        await page.getByRole("button", { name: "预览执行矩阵", exact: true }).click();
        const narrowMatrix = page.getByRole("dialog", { name: "预览执行矩阵", exact: true });
        await expect(narrowMatrix.getByRole("columnheader", { name: "数据行 Key", exact: true })).toBeVisible();
        const scrolling = narrowMatrix.getByRole("region", { name: "执行矩阵", exact: true });
        await scrolling.evaluate((element) => (element.style.maxInlineSize = "32rem"));
        expect(await scrolling.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
        await expect(narrowMatrix.getByRole("columnheader").first()).toHaveCSS("position", "sticky");
        await expect(narrowMatrix.getByRole("columnheader").nth(1)).toHaveCSS("position", "sticky");
        await expect(narrowMatrix.getByRole("columnheader", { name: "兼容设备", exact: true })).toHaveCSS(
            "position",
            "static",
        );
        await page.keyboard.press("Escape");
        await page.setViewportSize({ width: 1280, height: 800 });
        await chooseLanguage(page, "en");
        await row.getByRole("button", { name: "Edit", exact: true }).click();
        const { id, workspaceId, archived, ...body } = plan;
        const concurrent = await page.request.put(base + "/execution-plans/" + id, {
            headers: scope.headers,
            data: { ...body, name: "Concurrent update" },
        });
        expect(concurrent.status()).toBe(200);
        await page.getByRole("textbox", { name: "Plan name", exact: true }).fill("Unsaved local update");
        await page.getByRole("button", { name: "Save plan", exact: true }).click();
        await acknowledgeOperation(page, "revision", "failed");
        await expect(page.getByRole("textbox", { name: "Plan name", exact: true })).toHaveValue("Unsaved local update");
        await page.reload();
        await chooseWorkspace(page, scope.workspaceId);
        const updated = plans
            .getByRole("row")
            .filter({ has: page.getByRole("rowheader", { name: "Concurrent update" }) });
        const triggered = page.waitForResponse(
            (response) =>
                response.request().method() === "POST" && response.url().endsWith(`/execution-plans/${id}/trigger`),
        );
        await updated.getByRole("button", { name: "Trigger", exact: true }).click();
        const triggerResponse = await triggered;
        expect(triggerResponse.status(), await triggerResponse.text()).toBe(202);
        const runId: string = (await triggerResponse.json()).data.runId;
        await acknowledgeOperation(page, "Run enqueued");
        const triggerStatus = page.getByRole("dialog", { name: "Trigger status", exact: true });
        for (const value of [runId, "Enqueued", "Queued", "Managed cloud"]) {
            await expect(triggerStatus.getByText(value, { exact: true })).toBeVisible();
        }
        await page.keyboard.press("Escape");
        await expect(triggerStatus).toBeHidden();
        await page.getByRole("tab", { name: "Service accounts", exact: true }).click();
        await page.getByRole("button", { name: "Create account", exact: true }).click();
        const accountDialog = page.getByRole("dialog", { name: "Create account", exact: true });
        await accountDialog.getByRole("textbox", { name: "Service account name", exact: true }).fill("GUI scheduler");
        await accountDialog.getByRole("button", { name: "Create account", exact: true }).click();
        await acknowledgeOperation(page, "Service account created");
        await expect(accountDialog).toHaveCount(0);
        await page.getByRole("tab", { name: "Service tokens", exact: true }).click();
        await page.getByRole("button", { name: "Issue token", exact: true }).click();
        await page
            .getByRole("group", { name: "Allowed plans" })
            .getByRole("checkbox", { name: "Concurrent update" })
            .check();
        await page
            .getByRole("dialog", { name: "Issue token", exact: true })
            .getByRole("button", { name: "Issue token", exact: true })
            .click();
        await acknowledgeOperation(page, "Service token issued");
        const oneTime = page.getByRole("dialog", { name: "One-time token" });
        await expect(oneTime).toBeVisible();
        const secretLength = await oneTime
            .getByRole("textbox")
            .evaluate((value) => (value as HTMLInputElement).value.length);
        await oneTime.getByRole("button", { name: "Dismiss token", exact: true }).click();
        await expect(oneTime).toHaveCount(0);
        expect(secretLength).toBeGreaterThan(40);
        const tokens = page.getByRole("table", { name: "Service tokens", exact: true });
        const token = tokens.getByRole("row").filter({ has: page.getByRole("cell", { name: "Plan execution" }) });
        await token.getByRole("button", { name: "Revoke", exact: true }).click();
        await page
            .getByRole("dialog", { name: "Revoke this service token?", exact: true })
            .getByRole("button", { name: "Confirm", exact: true })
            .click();
        await acknowledgeOperation(page, "Service token revoked");
        await expect(token.getByRole("cell", { name: "Revoked", exact: true })).toBeVisible();
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: testInfo.outputPath("browser-plan.png") });

        // The same real run should be locatable by localized word and platform raw value; keep the current
        // selection when switching language, and after closing the report check the real cancel and archive.
        await page.getByRole("tab", { name: "Plan list", exact: true }).click();
        await page.getByRole("button", { name: "Trigger status", exact: true }).click();
        await triggerStatus.getByRole("link", { name: "Run report", exact: true }).click();
        await expect(page.getByRole("region", { name: "Run report", exact: true })).toBeVisible();
        await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Reports" }).click();
        const search = page.getByRole("searchbox", { name: "Search run history", exact: true });
        const history = page.getByRole("table", { name: "Run history", exact: true });
        const run = history.getByRole("row").filter({
            has: page.getByRole("button", { name: `View report for run ${runId}`, exact: true }),
        });
        await expect(run.getByRole("cell", { name: "Managed cloud", exact: true })).toBeVisible();
        await expect(run.getByRole("cell", { name: "Queued", exact: true })).toBeVisible();
        for (const term of ["Managed cloud", "MANAGED_CLOUD"]) {
            await search.fill(term);
            await expect(run).toBeVisible();
        }
        await chooseLanguage(page, "zh");
        const localizedSearch = page.getByRole("searchbox", { name: "搜索运行历史", exact: true });
        await expect(localizedSearch).toHaveValue("MANAGED_CLOUD");
        await localizedSearch.fill("受管云端");
        const localizedHistory = page.getByRole("table", { name: "运行历史", exact: true });
        await expect(
            localizedHistory.getByRole("button", { name: `查看运行 ${runId} 的报告`, exact: true }),
        ).toBeVisible();
        await chooseLanguage(page, "en");

        const cancelled = await page.request.post(`${base}/runs/${runId}/cancel`, {
            headers: scope.headers,
            data: { reason: "Browser test cleanup" },
        });
        expect(cancelled.ok()).toBe(true);
        await page.goto("/execution-plans");
        await chooseWorkspace(page, scope.workspaceId);
        await updated.getByRole("button", { name: "Archive", exact: true }).click();
        await page
            .getByRole("dialog", { name: "Archive execution plan?", exact: true })
            .getByRole("button", { name: "Confirm", exact: true })
            .click();
        await acknowledgeOperation(page, "Execution plan archived");
        await expect(updated.getByRole("cell", { name: "Archived", exact: true })).toBeVisible();
        const other = await page.request.post("/api/v1/workspaces", {
            headers: scope.headers,
            data: { key: `t16-other-${randomUUID()}`, name: "T16 other" },
        });
        expect(other.status()).toBe(201);
        await page.reload();
        await chooseWorkspace(page, (await other.json()).data.id);
        await expect(page.getByRole("rowheader", { name: "Concurrent update", exact: true })).toHaveCount(0);
        await expect(oneTime).toHaveCount(0);
        await expect(page.getByRole("textbox", { name: "Plan name", exact: true })).toHaveCount(0);
        await page.getByRole("button", { name: "Create plan", exact: true }).click();
        await expect(page.getByRole("textbox", { name: "Plan name", exact: true })).toHaveValue("");
    } finally {
        await compiler.close();
    }
});
