import type { BrowserContext, Page } from "@playwright/test";

export const workspace = {
    id: "11111111-1111-4111-8111-111111111111",
    key: "example",
    name: "Example workspace",
    role: "OWNER",
    archived: false,
    createdAt: "2026-01-01T00:00:00Z",
};
export const user = {
    id: "22222222-2222-4222-8222-222222222222",
    email: "owner@example.com",
    displayName: "Owner",
    systemAdmin: true,
    disabled: false,
};
export const pageData = (items: unknown[] = []) => ({ items, page: 1, size: 25, total: items.length, totalPages: 1 });
/**
 * The Rust API identifies memberships by workspaceId. The UI exposes the same value as id.
 */
export function membership({ id, key, name, role, createdAt }: typeof workspace) {
    return { workspaceId: id, key, name, role, createdAt, revision: 1 };
}

/**
 * Optional grants model a custom role whose effective permissions override the built-in role.
 */
export async function consoleFixture(
    target: Page | BrowserContext,
    language = "en",
    role = "OWNER",
    permissions?: readonly string[],
) {
    await target.addInitScript((language) => localStorage.setItem("veriq.language", language), language);
    await target.route("**/api/v1/**", async (route) => {
        const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
        const selected = { ...membership({ ...workspace, role }), permissions };
        let data: unknown = pageData();
        if (path === "/setup") data = { initialized: true };
        else if (path === "/me")
            data = {
                accountId: user.id,
                email: user.email,
                displayName: user.displayName,
                systemAdmin: user.systemAdmin,
                createdAt: workspace.createdAt,
                expiresAt: "2099-01-01T00:00:00Z",
                workspaces: [selected],
            };
        else if (path === "/account/preferences") data = { sorts: {} };
        else if (path === "/workspaces") data = pageData([selected]);
        else if (path === "/workspaces/" + workspace.id) data = selected;
        else if (path === `/workspaces/${workspace.id}/agent/profile`)
            data = {
                revision: 0,
                name: "VeriQ",
                definition: "",
                prompt: "",
                autoAnalyze: false,
                autoReport: true,
                logs: false,
                repositories: false,
                database: false,
                defaultSkills: [],
            };
        else if (path.endsWith("/database-evidence"))
            data = { plans: [], items: [], page: 1, size: 10, total: 0, totalPages: 0 };
        else if (path === "/notifications/stream") return route.fulfill({ contentType: "text/event-stream", body: "" });
        else if (path === "/notifications")
            data = { ...pageData(), unreadCount: 0, readThrough: "2026-01-01T00:00:00Z" };
        return route.fulfill({ json: data });
    });
}
