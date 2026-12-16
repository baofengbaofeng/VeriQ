import { installation } from "./control-session";
import { expect, type Page } from "@playwright/test";

/**
 * An empty test database is first configured with an initial administrator through the real installation
 * interface; when already installed, users, sessions, and workspaces created by other scenarios are preserved.
 */
export async function installed(page: Page, baseURL?: string): Promise<void> {
    const response = await page.request.get("/api/v1/setup");
    expect(response.status()).toBe(200);
    const setup = await installation(response);
    if (setup.initialized) return;
    const created = await page.request.post("/api/v1/setup", {
        headers: { Origin: new URL(baseURL ?? response.url()).origin, "X-CSRF-Token": setup.csrfToken },
        data: {
            installationSecret: "browser-operator-secret",
            email: "browser-admin@example.com",
            displayName: "Browser Administrator",
            password: "Browser password 123!",
        },
    });
    expect(created.status()).toBe(201);
}
