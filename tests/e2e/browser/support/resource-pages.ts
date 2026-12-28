import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import type { ResourceKind } from "@veriq/contracts";
import { resourcePages } from "../../../../apps/web/src/features/resources/resource-routes";
import { closeResourceEditor, createResource, editorScope } from "./editor-fixture";
import { installed } from "./install-console";

async function createDraft(page: Page, kind: ResourceKind) {
    await installed(page);
    const uuid = randomUUID();
    const key = `e2e-${kind.toLowerCase().replaceAll("_", "-")}-${uuid}`;
    const scope = await editorScope(page, key, resourcePages[kind].path);
    const resource = await createResource(page, kind, key);
    expect(resource).toMatchObject({ key: key.toUpperCase(), kind, workspaceId: scope.workspaceId });
    return { key, scope, resource, uuid };
}

export async function verifyResourceDirectory(page: Page, kind: ResourceKind) {
    const { key, scope, uuid } = await createDraft(page, kind);
    const path = resourcePages[kind].path;
    await closeResourceEditor(page);
    await expect(page).toHaveURL((url) => url.pathname === path);
    const table = page.getByRole("main").getByRole("table");
    await expect(table.getByRole("row", { name: new RegExp(key) })).toBeVisible();
    const columns = await table.getByRole("columnheader").count();
    const head = table.locator("th.vq-table-row-number");
    await expect(head).toHaveText("#");
    await expect(head).toHaveCSS("text-align", "center");
    const rowHeight = await table
        .locator("tbody tr")
        .first()
        .evaluate((row) => row.getBoundingClientRect().height);
    expect(rowHeight).toBeCloseTo(48, 0);

    const search = page
        .getByRole("textbox", { name: "Search name or key" })
        .or(page.getByRole("searchbox", { name: "Search name or key" }));
    for (const [query, total] of [
        ["missing-e2e-value", 0],
        [key, 1],
    ] as const) {
        const pendingRead = page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
                response.request().method() === "GET" &&
                url.pathname === `/api/v1/workspaces/${scope.workspaceId}/resources` &&
                url.searchParams.get("kind") === kind &&
                url.searchParams.get("q") === query
            );
        });
        await search.fill(query);
        const response = await pendingRead;
        expect(response.ok(), await response.text()).toBe(true);
        const result = await response.json();
        expect(result).toMatchObject({ page: 1, size: 10, total });
        await expect(table.getByRole("row", { name: new RegExp(key) })).toHaveCount(total);
        await expect(table.getByRole("columnheader")).toHaveCount(columns);
        if (total === 0) {
            const empty = table.locator("td.vq-table-empty:not(.vq-table-spinner-cell)");
            await expect(empty).toHaveAttribute("colspan", String(columns));
            expect(await empty.evaluate((cell) => cell.getBoundingClientRect().height)).toBeCloseTo(rowHeight, 0);
        } else {
            await expect(table.locator("tbody .vq-table-row-number")).toHaveText("1");
            const identifier = table.locator('tbody td[data-column-id="key"]');
            expect(result.items[0].key).toBe(key.toUpperCase());
            await expect(identifier).toHaveText(key.replace(uuid, uuid.slice(-12)).toUpperCase());
            await expect(identifier).toHaveCSS("font-family", /mono|menlo|consolas/i);
            const hint = identifier.locator('button, [tabindex="0"]');
            const full = page.getByRole("tooltip").filter({ hasText: uuid.toUpperCase() });
            await hint.hover();
            await expect(full).toBeVisible();
            await page.mouse.move(0, 0, { steps: 8 });
            await expect(full).toBeHidden();
            await hint.focus();
            await expect(full).toBeVisible();
            await page.keyboard.press("Escape");
            await expect(full).toBeHidden();
            await expect(hint).toBeFocused();
        }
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
