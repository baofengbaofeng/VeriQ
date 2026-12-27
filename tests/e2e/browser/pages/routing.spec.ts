import { expect, test, type Page } from "../../support/interactive-test";

function observeStartup(page: Page) {
    const requests: string[] = [];
    page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (path === "/api/v1/setup" || path === "/api/v1/me") requests.push(path);
    });
    return requests;
}

test("root opens sign-in for a guest and an unknown route shows recovery", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL(/\/login$/);
    await page.goto("/unregistered-e2e-path");
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    await page.getByRole("link", { name: "Return to VeriQ" }).click();
    await expect(page).toHaveURL(/\/login$/);
});

test("legacy status links preserve the original query and fragment without a second history entry", async ({
    page,
}) => {
    const startup = observeStartup(page);
    const previous = "/errors/404?from=previous";
    const suffix = "?from=history&from=check%2Fin#details";
    await page.goto(previous);
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    for (const [legacy, current, heading] of [
        ["/error-404", "/errors/404", "Page not found"],
        ["/error-500", "/errors/500", "Something went wrong"],
        ["/error-503", "/errors/503", "VeriQ unavailable"],
        ["/coming-soon", "/errors/coming-soon", "Coming soon"],
        ["/maintenance", "/errors/maintenance", "Scheduled maintenance"],
    ]) {
        await page.goto(legacy + suffix);
        await expect(page).toHaveURL(current + suffix);
        await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
        await page.goBack();
        await expect(page).toHaveURL(previous);
    }
    expect(startup).toEqual([]);
});

test("startup distinguishes server and gateway failures and retries the original sign-in", async ({ page }) => {
    const requests = observeStartup(page);
    const failures = [500, 502, 503, 504];
    let attempt = 0;
    await page.route(
        "**/api/v1/setup",
        (route) =>
            route.fulfill({
                status: failures[attempt++],
                contentType: "text/html",
                body: "<h1>Upstream diagnostics</h1>",
            }),
        { times: failures.length },
    );
    const retry = page.getByRole("button", { name: "Retry" });
    for (const status of failures) {
        const [response] = await Promise.all([
            page.waitForResponse("**/api/v1/setup"),
            status === 500 ? page.goto("/login") : retry.press("Enter"),
        ]);
        expect(response.status()).toBe(status);
        const heading = status === 500 ? "Something went wrong" : "VeriQ unavailable";
        await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
        await expect(page.getByText("Upstream diagnostics")).toHaveCount(0);
        await expect(page.getByRole("textbox", { name: "Email" })).toHaveCount(0);
        await expect(retry).toBeVisible();
    }
    await retry.press("Enter");
    await expect(page.getByRole("heading", { name: "Sign in to VeriQ" })).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(page).toHaveURL("/login");
    expect(requests).toEqual([...Array(failures.length + 1).fill("/api/v1/setup"), "/api/v1/me"]);
});
