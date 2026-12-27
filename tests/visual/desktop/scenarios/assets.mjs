import { resolve, sep } from "node:path";

/**
 * Only serve compiled assets. No external HTTP requests can escape the fixture.
 */
export async function loadRenderer(page, root, folder) {
    const dist = resolve(root, "desktop", folder);
    const origin = "http://127.0.0.1:5173";
    await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        const path = resolve(dist, `.${url.pathname}`);
        if (url.origin !== origin || !path.startsWith(dist + sep)) return route.abort();
        return route.fulfill({ path });
    });
    await page.goto(`${origin}/index.html`, { timeout: 60000 });
}
