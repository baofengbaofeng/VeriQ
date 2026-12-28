import { signInAdministrator } from "./install-console";
import { createWorkspace, currentSession, type SessionHeaders } from "./control-session";
import { resourcePageAt, resourcePages } from "../../../../apps/web/src/features/resources/resource-routes";
/**
 * These test helpers prepare data through the real editor interface and control API, and start a separate
 * server-side compilation process to generate trusted receipts.
 */
import { chooseWorkspace, profileButton } from "./console-controls";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test as baseTest, expect, type Locator, type Page } from "../../support/interactive-test";
import { installTemporaryQueryCleanup } from "./temporary-query-cleanup";
import { withCleanup } from "./case-profile-cleanup";
import type { PlatformComponents, ResourceDocumentV1, ResourceKind } from "@veriq/contracts";
/**
 * A fresh browser still inherits the fixture employee's saved settings from the previous test.
 */
function restoreConsoleDefaults(page: Page, origin: string) {
    const endpoint = origin + "/api/v1/account/preferences";
    const changes = new Set<string>();
    page.context().on("request", (request) => {
        if (request.url() === endpoint && request.method() === "PATCH") {
            for (const key of Object.keys(request.postDataJSON())) changes.add(key);
        }
    });
    return async () => {
        const defaults = { language: "en", theme: "light", timeZone: "UTC" };
        const data = Object.fromEntries(Object.entries(defaults).filter(([key]) => changes.has(key)));
        if (!Object.keys(data).length || page.isClosed()) return;
        const session = await page.request.get(origin + "/api/v1/me");
        if (session.status() === 401) return;
        expect(session.ok()).toBeTruthy();
        const { headers, user } = await currentSession(page.request, session);
        if (user.email !== "browser-admin@example.com") return;
        const restored = await page.request.patch(endpoint, {
            headers,
            data,
        });
        expect(restored.status()).toBe(200);
    };
}

/**
 * Resource cases explicitly release the temporary queries they obtained through real APIs before the browser
 * closes, avoiding page destruction that skips component unmount and then crowds the employee quota of later
 * cases.
 */
export const test = baseTest.extend<{ temporaryQueries: undefined }>({
    temporaryQueries: [
        async ({ page, baseURL }, use, testInfo) => {
            if (!baseURL) throw new Error("Temporary query cleanup requires the test origin");
            const timeout = testInfo.project.use.actionTimeout || testInfo.timeout;
            const cleanup = await installTemporaryQueryCleanup(page, new URL(baseURL).origin, timeout);
            const restore = restoreConsoleDefaults(page, new URL(baseURL).origin);
            await withCleanup(() => withCleanup(() => use(undefined), cleanup), restore);
        },
        { auto: true },
    ],
});

type S = PlatformComponents["schemas"];
export const origin = "http://127.0.0.1:" + (process.env.VERIQ_TEST_WEB_PORT ?? "5173");
const resourceEntry = {
    ELEMENT_CATALOG: { path: "element-catalogs", link: "Element catalogs", create: "New element catalog" },
    DATASET: { path: "datasets", link: "Datasets", create: "New dataset" },
    FIXTURE: { path: "fixtures", link: "Fixtures", create: "New fixture" },
    ASSERTION: { path: "assertion", link: "Assertion", create: "New assertion" },
    FLOW: { path: "flows", link: "Flows", create: "New flow" },
    CASE: { path: "cases", link: "Cases", create: "New case" },
    SUITE: { path: "suites", link: "Suites", create: "New suite" },
    ENVIRONMENT: { path: "environments", link: "Environments", create: "New execution environment" },
} satisfies Record<ResourceKind, { path: string; link: string; create: string }>;
export type EditorScope = {
    workspaceId: string;
    key: string;
    headers: SessionHeaders;
};
export async function signInWithConsoleDefaults(page: Page, reloadOnReset = true) {
    const { headers } = await signInAdministrator(page);
    // This administrator is reused across browser contexts, including retries after a worker was interrupted.
    // A new context alone cannot reset server-side preferences.
    if (
        (await page.locator("html").getAttribute("lang")) !== "en" ||
        (await page.locator("html").getAttribute("data-theme")) === "dark"
    ) {
        const reset = await page.request.patch("/api/v1/account/preferences", {
            headers,
            data: { language: "en", theme: "light" },
        });
        expect(reset.status()).toBe(200);
        if (reloadOnReset) {
            await page.reload();
            await expect(profileButton(page)).toBeVisible();
        }
    }
    return headers;
}

export async function editorScope(
    page: Page,
    key: string,
    entry: string | null = "/resources/datasets",
): Promise<EditorScope> {
    const headers = await signInWithConsoleDefaults(page, !entry);
    const { workspaceId } = await createWorkspace(page.request, headers, { key, name: key });
    if (entry) {
        await page.goto(entry);
        await chooseWorkspace(page, workspaceId);
    }
    return { workspaceId, key, headers };
}
/**
 * The resource picker opens the real accessible listbox and selects by display name; a regex can locate the
 * full visible option carrying a version number or digest.
 */
export async function selectResourceOption(control: Locator, name: string | RegExp) {
    const selector = control.and(control.page().getByRole("combobox"));
    await selector.click();
    await selector
        .page()
        .getByRole("listbox")
        .getByRole("option", { name, exact: typeof name === "string" })
        .click();
}

/**
 * Enter the create form from the corresponding resource directory, keep the current workspace, and ensure the
 * resource kind is determined by the actual page entry without choosing again in the form.
 */
export async function openResourceCreateForm(page: Page, kind: ResourceKind) {
    await closeResourceEditor(page);
    const { path, link, create } = resourceEntry[kind];
    if (new URL(page.url()).pathname !== `/resources/${path}`) {
        await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: link }).click();
    }
    await page.getByRole("button", { name: create, exact: true }).click();
    return resourceCreateForm(page);
}

export async function createResource(page: Page, kind: ResourceKind, key: string): Promise<S["ResourceDTO"]> {
    const form = await openResourceCreateForm(page, kind);
    const identifier = form.getByLabel("Key", { exact: true });
    await identifier.fill(key);
    await expect(identifier).toHaveValue(key.toUpperCase());
    await form.getByLabel("Name", { exact: true }).fill(key);
    const response = page.waitForResponse((r) => r.url().endsWith("/resources") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Create resource" }).click();
    const created = await response;
    expect(created.status(), await created.text()).toBe(201);
    await acknowledgeOperation(page, "Resource created");
    const heading = page.getByRole("main").getByRole("heading", { name: key, exact: true, level: 1 });
    await expect(heading).toBeVisible();
    return await created.json();
}
/**
 * The create form determines its scope through its own submit button, so element names and record identifiers
 * in the directory do not strictly-match-conflict with background creation fields.
 */
export function resourceCreateForm(page: Page) {
    return page.locator("form").filter({ has: page.getByRole("button", { name: "Create resource", exact: true }) });
}
/**
 * The standalone resource detail returns through the corresponding directory breadcrumb; click after the new
 * page appears, avoiding mistaking the old page's home link for the return entry.
 */
export async function closeResourceEditor(page: Page) {
    const detail = resourcePageAt(new URL(page.url()).pathname);
    if (detail) {
        const back = page
            .getByRole("navigation", { name: "Breadcrumb", exact: true })
            .getByRole("link", { name: detail.label, exact: true });
        await expect(back).toHaveAttribute("href", detail.path);
        await back.click();
        await expect(page).toHaveURL(detail.path);
        return;
    }
    const drawer = page.getByRole("dialog").filter({ has: page.getByRole("article") });
    if ((await drawer.count()) === 0) return;
    await expect(drawer).toHaveCount(1);
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(drawer).toBeHidden();
}
/**
 * Before continuing, verify the result the application actually displays; after confirming, wait for the
 * result dialog to leave the focus trap, avoiding later actions landing on the mask layer.
 */
export async function acknowledgeOperation(page: Page, message: string | RegExp, outcome = "succeeded") {
    const result = page.getByRole("dialog", { name: `Operation ${outcome}`, exact: true });
    await expect(result).toContainText(message);
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await expect(result).toBeHidden();
}
export async function saveDraft(page: Page): Promise<S["DraftDTO"]> {
    await expect(page.locator('ul[role="alert"]')).toHaveCount(0);
    const response = page.waitForResponse((r) => r.url().endsWith("/draft") && r.request().method() === "PUT");
    await page.getByRole("button", { name: "Save draft" }).click();
    const saved = await response;
    expect(saved.status(), await saved.text()).toBe(200);
    await acknowledgeOperation(page, "Saved");
    return await saved.json();
}
export async function replaceEditorJson(page: Page, text: string) {
    const editor = page
        .getByRole("article")
        .locator(".vq-monaco")
        .filter({
            has: page.getByRole("textbox", { name: "JSON source", exact: true }),
        });
    await editor.locator(".view-lines").click();
    await page.keyboard.press("ControlOrMeta+A");
    // Monaco 0.57 synchronizes the native EditContext selection when rendering; the test waits until the
    // selection range covers the complete text before continuing input.
    // It then pastes through the browser clipboard, and the test does not directly modify the editor model.
    await expect
        .poll(() =>
            editor.locator(".native-edit-context").evaluate((element) => {
                const context = (
                    element as HTMLElement & {
                        editContext?: {
                            text: string;
                            selectionStart: number;
                            selectionEnd: number;
                        };
                    }
                ).editContext;
                return !!context && context.selectionStart === 0 && context.selectionEnd === context.text.length;
            }),
        )
        .toBe(true);
    const editorOrigin = new URL(page.url()).origin;
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: editorOrigin });
    await page.evaluate((value) => navigator.clipboard.writeText(value), text);
    await page.keyboard.press("ControlOrMeta+V");
}
export async function applyDocument(page: Page, content: ResourceDocumentV1) {
    const dataset = content.kind === "DATASET";
    const mode = resourcePageAt(new URL(page.url()).pathname) ? "tab" : "button";
    await page
        .getByRole(mode, {
            name: dataset
                ? "Data (JSON)"
                : mode === "tab"
                  ? content.kind === "ELEMENT_CATALOG"
                      ? "Elements (JSON)"
                      : "Content (JSON)"
                  : "JSON source",
            exact: true,
        })
        .click();
    await replaceEditorJson(page, JSON.stringify(content, null, 2));
    await page.getByRole("button", { name: "Apply JSON" }).click();
    if (mode === "tab") await acknowledgeOperation(page, "JSON applied to the draft editor");
    await expect(page.getByText("Unapplied JSON changes")).toHaveCount(0);
    await page
        .getByRole(mode, {
            name: dataset
                ? "Data (Form)"
                : mode === "tab"
                  ? content.kind === "ELEMENT_CATALOG"
                      ? "Elements (Form)"
                      : "Content (Form)"
                  : "Visual form",
            exact: true,
        })
        .click();
    await expect(page.locator('ul[role="alert"]')).toHaveCount(0);
}
export async function queueValidation(page: Page, automatic = false): Promise<S["JobDTO"]> {
    const response = page.waitForResponse((r) => r.url().endsWith("/validate") && r.request().method() === "POST");
    await page
        .getByRole("button", { name: automatic ? "Publish version" : "Compile and validate", exact: true })
        .click();
    const queued = await response;
    expect(queued.status(), await queued.text()).toBe(202);
    return await queued.json();
}
/**
 * A dedicated Rust compiler consumes the isolated test installation's queue.
 * Process exit alone is insufficient. The editor also polls its own job below.
 */
export async function managedCompiler(page: Page, scope: Pick<EditorScope, "workspaceId">, _evidenceTask = "editor") {
    const root = fileURLToPath(new URL("../../../../", import.meta.url));
    const base = `/api/v1/workspaces/${scope.workspaceId}`;
    const compile = async (expectedCode = 0) => {
        const database = new URL(process.env.VERIQ_DATABASE_URL ?? "");
        if (
            !["127.0.0.1", "localhost", "[::1]"].includes(database.hostname) ||
            !/^\/veriq_[a-z0-9_]+_test$/.test(database.pathname)
        )
            throw new Error("Expected a local disposable test database");
        const code = await new Promise<number | null>((resolve, reject) => {
            const child = spawn(process.env.VERIQ_TEST_COMPILER ?? "veriq-compiler", ["--once"], {
                cwd: root,
                // The worker clears PATH before starting the isolated Node compiler.
                env: { ...process.env, VERIQ_NODE: process.env.VERIQ_NODE ?? process.execPath },
                stdio: "ignore",
                timeout: 90000,
            });
            child.on("error", reject);
            child.on("close", resolve);
        });
        expect(code, "Independent compiler worker exit status").toBe(expectedCode);
    };
    // A previous interrupted case may have left an older validation in the isolated installation.
    // The one-shot worker consumes the next queued job, so poll the specific receipt owner before asserting success.
    const compileValidation = async (jobId: string) => {
        let status: S["JobDTO"];
        for (let attempt = 0; attempt <= 10; attempt++) {
            const response = await page.request.get(base + `/jobs/${jobId}`);
            expect(response.status()).toBe(200);
            status = await response.json();
            expect(status).toMatchObject({ id: jobId, workspaceId: scope.workspaceId, kind: "VALIDATE" });
            if (status.state === "FINISHED") return status;
            if (attempt === 10) break;
            if (status.state === "QUEUED") await compile();
            else
                await expect
                    .poll(
                        async () => {
                            const current = await page.request.get(base + `/jobs/${jobId}`);
                            expect(current.status()).toBe(200);
                            return (await current.json()).state;
                        },
                        { timeout: 90_000, intervals: [200, 500, 1000] },
                    )
                    .toBe("FINISHED");
        }
        throw new Error(`Validation ${jobId} did not finish after ten worker cycles`);
    };
    const publish = async (): Promise<S["ResourceVersionDTO"]> => {
        // The standalone detail's route completes before draft loading and tab rendering; confirm the receipt
        // position by route, then wait for the real tab to determine the current edit mode.
        const detail = resourcePageAt(new URL(page.url()).pathname);
        const onDetailPage = !!detail;
        const sourceTab = page.getByRole("tab", { name: /^(Data|Elements|Content) \(JSON\)$/, exact: true });
        if (onDetailPage) await expect(sourceTab).toBeVisible();
        const inJsonMode = onDetailPage && (await sourceTab.getAttribute("aria-selected")) === "true";
        // For one-click publication, start listening before the worker can finish.
        const automatic =
            detail === resourcePages.CASE ||
            detail === resourcePages.SUITE ||
            detail === resourcePages.FIXTURE ||
            detail === resourcePages.ELEMENT_CATALOG ||
            detail === resourcePages.DATASET;
        const publication = () =>
            page.waitForResponse((r) => r.url().endsWith("/publish") && r.request().method() === "POST");
        const pending = automatic ? publication() : undefined;
        const job = await queueValidation(page, automatic);
        if (!inJsonMode && !automatic)
            await expect(page.getByRole("button", { name: "Publish version", includeHidden: true })).toBeDisabled();
        const status = await compileValidation(job.id);
        expect(status.outcome).toBe("PASSED");
        const proof = await page.request.get(base + `/jobs/${job.id}/validation-receipt`);
        expect(proof.status(), await proof.text()).toBe(200);
        const receipt: S["ValidationReceiptDTO"] = await proof.json();
        expect(receipt.serverCompilationId).toEqual(expect.any(String));
        expect(receipt.runtimeId).toBeUndefined();
        expect(receipt.attemptId).toBeUndefined();
        const success = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
        if (!automatic) {
            const validationMessage = inJsonMode ? "Compilation finished · Passed" : "Compilation validated";
            if (inJsonMode) {
                await expect(success.getByRole("status")).toHaveText(validationMessage);
                await expect(success.getByText("Compilation validated", { exact: true })).toHaveCount(0);
                await expect(success).not.toContainText(receipt.id);
            } else if (onDetailPage) {
                await expect(success).toContainText(validationMessage);
                await expect(success).not.toContainText(receipt.id);
            }
            await acknowledgeOperation(page, validationMessage);
            if (!onDetailPage) await expect(page.getByText(new RegExp(`^${receipt.id} · `))).toBeVisible();
        }
        const response = pending ?? publication();
        if (!automatic) await page.getByRole("button", { name: "Publish version" }).click();
        const published = await response;
        expect(published.status(), await published.text()).toBe(201);
        expect(published.request().postDataJSON()).toMatchObject({
            validationReceiptId: receipt.id,
            revision: receipt.revision,
        });
        const version: S["ResourceVersionDTO"] = await published.json();
        if (inJsonMode) {
            await expect(success).toContainText("Version published");
            await expect(success).not.toContainText(version.id);
        }
        await acknowledgeOperation(page, "Version published");
        const retained = await page.request.get(`${base}/resources/${version.resourceId}/versions/${version.id}`);
        expect(retained.status(), await retained.text()).toBe(200);
        expect(await retained.json()).toMatchObject({ id: version.id, sha256: version.sha256 });
        if (onDetailPage && !inJsonMode) {
            const originalName = await page.getByRole("tab", { selected: true }).textContent();
            await page.getByRole("tab", { name: "Versions", exact: true }).click();
            await expect(page.getByRole("combobox", { name: "Base version", exact: true })).toHaveValue(
                `v${version.versionNo} ${version.id.slice(-12)}`,
            );
            if (originalName) await page.getByRole("tab", { name: originalName.trim(), exact: true }).click();
        }
        return version;
    };
    const close = () => Promise.resolve();
    return { compile, compileValidation, publish, close };
}
