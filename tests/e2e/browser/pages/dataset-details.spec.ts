import { test as catalogTest } from "../support/editor-fixture";
import { verifyResourceDetail } from "../support/resource-pages";
import { test } from "../support/editor-fixture";
/**
 * A real list link should enter a detail page that can be refreshed and opened independently, shares the
 * admin console navigation, and keeps verifying dataset identity by the workspace in the URL.
 */
import { randomUUID } from "node:crypto";
import { expect, type Page, type Route } from "@playwright/test";
import { editorScope, saveDraft } from "../support/editor-fixture";
import { chooseLanguage, chooseWorkspace, openWorkspaceMenu, workspacePicker } from "../support/console-controls";
import { withCleanup } from "../support/case-profile-cleanup";
import { installed } from "../support/install-console";

const listPath = "/resources/datasets";
const datasetKey = "dataset_page";
const datasetName = "Page details dataset";

/**
 * Create a dataset and a fixture for testing type mismatches through the real API; both resource types are
 * left for the control service to allocate stable identifiers normally.
 */
async function seedResource(
    page: Page,
    scope: Awaited<ReturnType<typeof editorScope>>,
    kind: "DATASET" | "ELEMENT_CATALOG",
) {
    const dataset = {
        schemaVersion: "2.0",
        shape: "TABLE",
        fields: { title: { type: "string", required: true, nullable: false } },
        source: { kind: "STATIC", rows: [{ key: "one", values: { title: "First line\nSecond line" } }] },
    };
    const document =
        kind === "DATASET"
            ? dataset
            : { schemaVersion: "1.0", elements: [{ key: "name", locator: { by: "veriqId", value: "name" } }] };
    const response = await page.request.post(`/api/v1/workspaces/${scope.workspaceId}/resources`, {
        headers: scope.headers,
        data: {
            kind,
            key: kind === "DATASET" ? datasetKey : "other_resource",
            name: kind === "DATASET" ? datasetName : "Other resource",
            content: { kind, document },
        },
    });
    expect(response.status(), await response.text()).toBe(201);
    return (await response.json()).data.id as string;
}

test("dataset details use a dedicated page with breadcrumbs, refresh and draft editing", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installed(page);
    const scope = await editorScope(page, `dataset-details-page-${randomUUID()}`);
    const id = await seedResource(page, scope, "DATASET");
    const url = `${listPath}/${id}?workspaceId=${scope.workspaceId}`;
    await page.goto(listPath);
    await chooseWorkspace(page, scope.workspaceId);
    const details = page.getByRole("link", { name: `Details for ${datasetName} (${datasetKey})` });
    await expect(details).toHaveAttribute("href", url);
    await details.press("Enter");
    await expect(page).toHaveURL(new RegExp(url.replace("?", "\\?") + "$"));
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: datasetName, exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(main.getByRole("tablist", { name: "Dataset editor" })).toBeVisible();
    const breadcrumb = main.getByRole("navigation", { name: "Breadcrumb", exact: true });
    const back = breadcrumb.getByRole("link", { name: "Datasets", exact: true });
    await expect(back).toHaveAttribute("href", listPath);
    await expect(breadcrumb.locator('[aria-current="page"]')).toHaveText("Dataset details");
    const title = main.getByRole("textbox", { name: "title", exact: true });
    await expect(title).toHaveCSS("resize", "vertical");
    const initialHeight = (await title.boundingBox())?.height;
    expect(initialHeight).toBeGreaterThan(0);
    const updated = "Saved on detail page\nSecond line";
    await title.fill(updated);
    expect((await title.boundingBox())?.height).toBe(initialHeight);
    await saveDraft(page);
    // Open the switching menu while workspace authorization is delayed; when the detail mounts later it
    // should preserve the focus the employee already selected.
    const workspacePath = `/api/v1/workspaces/${scope.workspaceId}`;
    const routePattern = `**${workspacePath}`;
    let releaseWorkspace!: () => void;
    const waitingForMenu = new Promise<void>((resolve) => {
        releaseWorkspace = resolve;
    });
    const holdWorkspace = async (route: Route) => {
        await waitingForMenu;
        await route.continue();
    };
    const authorization = page.waitForRequest(
        (request) => request.method() === "GET" && new URL(request.url()).pathname === workspacePath,
    );
    await page.route(routePattern, holdWorkspace);
    await withCleanup(
        async () => {
            await page.reload();
            await authorization;
            const menu = await openWorkspaceMenu(page);
            releaseWorkspace();
            await expect(title).toHaveValue(updated);
            await expect(menu).toBeVisible();
            await expect(workspacePicker(page)).toBeFocused();
            await workspacePicker(page).press("Escape");
        },
        async () => {
            releaseWorkspace();
            await page.unroute(routePattern, holdWorkspace);
        },
    );
    await chooseLanguage(page, "zh");
    const localizedBack = main.getByRole("navigation").getByRole("link", { name: "数据集", exact: true });
    await expect(localizedBack).toHaveAttribute("href", listPath);
    await localizedBack.click();
    await expect(page).toHaveURL(new RegExp(listPath + "$"));
    await expect(main.getByRole("heading", { name: "数据集", exact: true, level: 1 })).toBeVisible();
    await expect(main.getByRole("cell", { name: datasetName, exact: true })).toBeVisible();
});

/**
 * Switch workspace back to the list; links concatenating a wrong workspace or other resources still cannot
 * open a draft, and a missing space does not fall back to the current directory.
 */
test("dataset detail links never read a mismatched resource draft", async ({ page }) => {
    test.setTimeout(90_000);
    await installed(page);
    const scope = await editorScope(page, `dataset-detail-scope-${randomUUID()}`);
    const datasetId = await seedResource(page, scope, "DATASET");
    const catalogId = await seedResource(page, scope, "ELEMENT_CATALOG");
    const otherKey = `dataset-other-workspace-${randomUUID()}`;
    const created = await page.request.post("/api/v1/workspaces", {
        headers: scope.headers,
        data: { name: otherKey, key: otherKey },
    });
    expect(created.status(), await created.text()).toBe(201);
    const otherId = (await created.json()).data.id;
    await page.goto(`${listPath}/${datasetId}?workspaceId=${scope.workspaceId}`);
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: datasetName, exact: true, level: 1 })).toBeVisible();
    await chooseWorkspace(page, otherId);
    await expect(page).toHaveURL(new RegExp(listPath + "$"));
    await expect(main.getByRole("heading", { name: "Dataset", exact: true, level: 1 })).toBeVisible();
    await expect(main.getByRole("cell", { name: datasetName, exact: true })).toHaveCount(0);

    const draftRequests: string[] = [];
    page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (path.endsWith("/draft")) draftRequests.push(path);
    });
    await page.goto(`${listPath}/${datasetId}?workspaceId=${otherId}`);
    await expect(main.getByRole("alert")).toContainText("RESOURCE_NOT_FOUND");
    await page.goto(`${listPath}/${catalogId}?workspaceId=${scope.workspaceId}`);
    await expect(main.getByRole("alert")).toContainText("Dataset not found.");
    await page.goto(`${listPath}/${datasetId}`);
    await expect(main.getByRole("alert")).toContainText("Invalid Workspace link.");
    await expect(main.getByRole("tablist", { name: "Dataset editor" })).toHaveCount(0);
    expect(draftRequests).toEqual([]);
});

catalogTest("dataset details open directly and reload the saved draft", async ({ page }) => {
    await verifyResourceDetail(page, "DATASET");
});
