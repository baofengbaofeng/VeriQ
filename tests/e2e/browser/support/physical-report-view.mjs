// The browser accesses the managed Python and Agent fixtures through a proxy, verifying redaction assertions
// and approved Trace download from the officially built report interface.
import { chromium, expect } from "@playwright/test";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, preview } from "vite";

const root = fileURLToPath(new URL("../../../../web/", import.meta.url));
const preparedBuild = process.env.VERIQ_TEST_REPORT_WEB_DIST;
if (preparedBuild && !isAbsolute(preparedBuild)) throw new Error("Expected an absolute Web build path");
const outDir = preparedBuild || (await mkdtemp(join(tmpdir(), "veriq-physical-report-")));
let server;
let browser;
try {
    // Provide the complete release build before browser navigation; independent acceptance may pass in the
    // same verified source artifact to avoid compile contention on the guest machine.
    if (preparedBuild) {
        await Promise.all([access(join(outDir, "index.html")), access(join(outDir, ".vite/manifest.json"))]);
    } else {
        await build({ root, build: { outDir } });
    }
    server = await preview({
        root,
        build: { outDir },
        preview: {
            host: "127.0.0.1",
            port: 5174,
            strictPort: true,
            proxy: {
                "/api": {
                    target: "http://127.0.0.1:18889",
                    headers: { Origin: "http://127.0.0.1:18889" },
                },
            },
        },
    });
    browser = await chromium.launch({
        executablePath: process.env.VERIQ_TEST_CHROMIUM || chromium.executablePath(),
        headless: true,
        args: ["--no-sandbox"],
    });
    const page = await browser.newPage({
        viewport: { width: 1280, height: 900 },
        locale: "en-US",
    });
    const failures = [];
    page.on("pageerror", (error) => failures.push(error.message));
    await page.goto("http://127.0.0.1:5174/login", { waitUntil: "domcontentloaded" });
    await page.getByRole("textbox", { name: "Email" }).fill("admin@example.com");
    await page.getByLabel("Password").fill("Long password 123!");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("dl")).toBeVisible();
    await page.getByRole("link", { name: "Reports", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await page
        .getByRole("table", { name: "Run history" })
        .getByRole("row", { name: /Managed cloud|Connected local/ })
        .getByRole("button")
        .click();
    await expect(page.getByText("Gate at execution")).toBeVisible();
    await page.getByRole("button", { name: "Attempt 1 · Passed", exact: true }).click();
    await expect(page.getByRole("region", { name: "Attempt details" })).toContainText("open · goto · Passed");
    await expect(
        page.getByRole("heading", {
            name: "Visible (visible) · Passed",
            exact: true,
        }),
    ).toBeVisible();
    await expect(
        page.getByRole("heading", {
            name: "visible · ui textContains · Passed",
            exact: true,
        }),
    ).toBeVisible();
    await expect(page.getByRole("term").filter({ hasText: /^Expected$/ })).toBeVisible();
    await expect(page.getByRole("term").filter({ hasText: /^Actual$/ })).toBeVisible();
    await expect(page.getByRole("region", { name: "Attempt details" })).toContainText("[REDACTED]");
    await expect(page.getByRole("button", { name: "Download Trace", exact: true })).toBeVisible();
    const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.getByRole("button", { name: "Download Trace", exact: true }).click(),
    ]);
    if (await download.failure()) throw new Error("Actual authorized UI download failed");
    const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    await expect(result).toContainText("Evidence download started");
    await result.getByRole("button", { name: "OK", exact: true }).click();
    await page.screenshot({
        path: fileURLToPath(
            new URL("../../../../.superpowers/sdd/veriq-1/evidence/t12/populated-report-1280.png", import.meta.url),
        ),
        fullPage: true,
    });
    if (failures.length) throw new Error(failures.join("\n"));
    console.log("PASS actual report UI, live stream, redacted assertion, privileged Trace download, 1280px screenshot");
} finally {
    try {
        await Promise.all([browser?.close(), server?.close()]);
    } finally {
        if (!preparedBuild) await rm(outDir, { recursive: true, force: true });
    }
}
