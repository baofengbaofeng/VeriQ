import { expect, type Locator } from "@playwright/test";

/**
 * Exercise the real left-edge drag handle. A drawer clamps the drag at the viewport and at its minimum width.
 */
export async function resizeDrawer(drawer: Locator, size: "wide" | "narrow") {
    const page = drawer.page();
    const handle = drawer.locator(".vq-sheet-resizer");
    await expect(handle).toBeVisible();
    const bounds = await handle.boundingBox();
    const viewport = page.viewportSize();
    if (!bounds || !viewport) throw new Error("Expected a visible drawer handle and a fixed viewport");
    const y = bounds.y + bounds.height / 2;
    await page.mouse.move(bounds.x + bounds.width / 2, y);
    await page.mouse.down();
    try {
        await page.mouse.move(size === "wide" ? -5 : viewport.width - 1, y, { steps: 8 });
    } finally {
        await page.mouse.up();
    }
    const pushed = await drawer.evaluate((element) => element.classList.contains("vq-sheet-push"));
    const maximum = pushed && viewport.width >= 1920 ? viewport.width - 1280 : viewport.width;
    await expect(drawer).toHaveCSS("width", (size === "wide" ? maximum : 425) + "px");
}
