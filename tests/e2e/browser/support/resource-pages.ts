import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import type { ResourceKind } from "@veriq/contracts";
import { resourcePages } from "../../../../apps/web/src/features/resources/resource-routes";
import { closeResourceEditor, createResource, editorScope } from "./editor-fixture";
import { installed } from "./install-console";

async function createDraft(page: Page, kind: ResourceKind) {
    await installed(page);
    const key = `e2e-${kind.toLowerCase().replaceAll("_", "-")}-${randomUUID()}`;
    const scope = await editorScope(page, key, resourcePages[kind].path);
    const resource = await createResource(page, kind, key);
    expect(resource).toMatchObject({ key: key.toUpperCase(), kind, workspaceId: scope.workspaceId });
    return { key, scope, resource };
}

export async function verifyResourceDirectory(page: Page, kind: ResourceKind) {
    const { key, scope } = await createDraft(page, kind);
    const path = resourcePages[kind].path;
    await closeResourceEditor(page);
    await expect(page).toHaveURL((url) => url.pathname === path);
    const table = page.getByRole("main").getByRole("table");
    await expect(table.getByRole("row", { name: new RegExp(key) })).toBeVisible();

    const search = page
        .getByRole("textbox", { name: "Search name or key" })
        .or(page.getByRole("searchbox", { name: "Search name or key" }));
    for (const [query, total] of [
        ["missing-e2e-value", 0],
        [key, 1],
    ] as const) {
        const result = page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
                response.request().method() === "GET" &&
                url.pathname === `/api/v1/workspaces/${scope.workspaceId}/resources` &&
                url.searchParams.get("kind") === kind &&
                url.searchParams.get("q") === query
            );
        });
        await search.fill(query);
        const response = await result;
        expect(response.ok(), await response.text()).toBe(true);
        expect((await response.json()).total).toBe(total);
        await expect(table.getByRole("row", { name: new RegExp(key) })).toHaveCount(total);
    }
}

export async function verifyResourceDetail(page: Page, kind: ResourceKind) {
    const { key, resource, scope } = await createDraft(page, kind);
    const details = `${resourcePages[kind].path}/${resource.id}?workspaceId=${scope.workspaceId}`;
    const draftPath = `/api/v1/workspaces/${scope.workspaceId}/resources/${resource.id}/draft`;
    await page.goto(details, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: key, exact: true, level: 1 })).toBeVisible();
    const draft = await page.request.get(draftPath);
    expect(draft.ok(), await draft.text()).toBe(true);
    expect(await draft.json()).toMatchObject({ revision: 1, content: { kind } });
    await expect(page.getByRole("tab", { name: "Versions", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await expect(page.getByRole("tab", { name: "Versions", exact: true })).toHaveAttribute("aria-selected", "true");
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: key, exact: true, level: 1 })).toBeVisible();
}
