import { profileButton } from "./console-controls";
import { currentSession, installation } from "./control-session";
import { expect, type Page } from "@playwright/test";

/**
 * An empty test database is first configured with an initial administrator through the real installation
 * interface; when already installed, users, sessions, and workspaces created by other scenarios are preserved.
 */
export async function installed(page: Pick<Page, "request">, baseURL?: string): Promise<void> {
    const response = await page.request.get("/api/v1/setup");
    expect(response.status()).toBe(200);
    const setup = await installation(response);
    if (setup.initialized) return;
    const created = await page.request.post("/api/v1/setup", {
        headers: { Origin: new URL(baseURL ?? response.url()).origin, "X-CSRF-Token": setup.csrfToken },
        data: {
            installationSecret:
                process.env.VERIQ_TEST_INSTALLATION_SECRET ?? "veriq-local-isolated-test-setup-only-0001",
            email: "browser-admin@example.com",
            displayName: "Browser Administrator",
            password: "Browser password 123!",
        },
    });
    expect(created.status()).toBe(201);
}

/**
 * Wait for the signed-in shell and verify the employee owning its cookies before writing test fixtures.
 */
export async function signInAdministrator(page: Page) {
    const email = "browser-admin@example.com";
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill(email);
    await page.getByLabel("Password").fill("Browser password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(profileButton(page)).toBeVisible();
    const session = await currentSession(page.request);
    expect(session.user.email).toBe(email);
    expect(session.user.systemAdmin).toBe(true);
    return session;
}
