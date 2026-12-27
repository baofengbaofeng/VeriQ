import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { expect, test } from "../../support/interactive-test";
import { recordTestTrace } from "../support/record-test-trace";
import { consoleFixture, pageData, workspace } from "../support/mock-console";

test.use({ trace: "off" });

test("the installed Trace Viewer replays a real ZIP and synchronizes language and theme", async ({
    browser,
    page,
}, testInfo) => {
    const trace = await recordTestTrace(browser, testInfo.outputPath("recorded.zip"));
    const external: string[] = [];
    await page.route("https://invalid.example/**", (route) => {
        external.push(route.request().url());
        return route.abort();
    });

    await page.route("**/trace-test-harness", (route) =>
        route.fulfill({ contentType: "text/html", body: "<body></body>" }),
    );
    await page.addInitScript(() => {
        if (location.pathname !== "/trace-viewer/index.html") return;
        const fetch = window.fetch.bind(window);
        const waitForTest = new Promise<void>((resolve) => {
            window.addEventListener("veriq-test-resume-trace", () => resolve(), { once: true });
        });
        window.fetch = async (input, init) => {
            if (typeof input === "string" && input.startsWith("contexts?")) await waitForTest;
            return fetch(input, init);
        };
    });
    await page.goto("/trace-test-harness");
    await page.evaluate((buffer) => {
        const iframe = document.createElement("iframe");
        iframe.title = "Playwright Trace";
        iframe.style.cssText = "width: 1100px; height: 700px";
        iframe.sandbox.add("allow-scripts", "allow-same-origin");
        iframe.src = "/trace-viewer/index.html?trace=https%3A%2F%2Finvalid.example%2Ftrace.zip";
        const receive = (event: MessageEvent) => {
            if (
                event.origin !== location.origin ||
                event.source !== iframe.contentWindow ||
                event.data?.method !== "ready"
            )
                return;
            window.removeEventListener("message", receive);
            iframe.contentWindow?.postMessage(
                {
                    method: "load",
                    params: { trace: new Blob([Uint8Array.from(atob(buffer), (byte) => byte.charCodeAt(0))]) },
                },
                location.origin,
            );
            iframe.contentWindow?.postMessage(
                { method: "veriq-trace-preferences", preferences: { language: "zh", theme: "dark" } },
                location.origin,
            );
        };
        window.addEventListener("message", receive);
        document.body.append(iframe);
    }, trace.toString("base64"));
    const viewer = page.frameLocator('iframe[title="Playwright Trace"]');
    await expect(viewer.locator("html")).toHaveClass(/dark-mode/);
    const loading = viewer.getByRole("status", { name: "正在加载 Playwright 录制…" });
    const spinner = loading.locator("svg");
    await expect(spinner).toBeVisible();
    await expect(spinner).toHaveCSS("animation-name", "vq-spin");
    await expect(spinner).toHaveCSS("color", "rgb(156, 185, 255)");
    await expect(viewer.getByText("Loading Playwright Trace...", { exact: true })).toBeHidden();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(spinner).toHaveCSS("animation-name", "none");
    await viewer.locator("html").evaluate((html) => {
        html.ownerDocument.defaultView?.dispatchEvent(new Event("veriq-test-resume-trace"));
    });
    await expect(loading).toBeHidden();
    await expect(viewer.getByText("操作", { exact: true }).first()).toBeVisible();
    await expect(viewer.getByText("操作", { exact: true }).first()).toHaveCSS("font-size", "12px");
    await expect(viewer.getByText("操作", { exact: true }).first()).toHaveCSS("font-family", /Outfit/);
    await expect(viewer.getByRole("combobox", { name: "语言", exact: true })).toHaveCount(0);
    await expect(viewer.locator(".workbench-loader-header .product")).toHaveText("Playwright Trace");
    await expect
        .poll(() =>
            viewer.locator("body").evaluate(async (body) => {
                await body.ownerDocument.fonts.ready;
                return [...body.ownerDocument.fonts].some(
                    (font) => font.family.includes("Outfit") && font.status === "loaded",
                );
            }),
        )
        .toBe(true);
    await expect(viewer.getByText("Record action", { exact: false }).first()).toBeVisible();

    await page.evaluate(() => {
        document
            .querySelector("iframe")
            ?.contentWindow?.postMessage(
                { method: "veriq-trace-preferences", preferences: { language: "en", theme: "light" } },
                location.origin,
            );
    });
    await expect(viewer.locator("html")).toHaveClass(/light-mode/);
    await expect(viewer.getByText("Actions", { exact: true }).first()).toBeVisible();
    await viewer.getByRole("tab", { name: "After", exact: true }).focus();
    await expect(viewer.getByRole("tab", { name: "After", exact: true })).toHaveCSS("outline-style", "none");
    await viewer.getByRole("tab", { name: "After", exact: true }).click();
    await expect(viewer.frameLocator("iframe:visible").getByRole("button", { name: "Recorded result" })).toBeVisible();
    expect(external).toEqual([]);
});

test.describe("report Trace replay", () => {
    for (const role of ["OWNER", "VIEWER"]) {
        test(`authorizes the Trace before display for ${role}`, async ({ page, browser }, testInfo) => {
            await consoleFixture(page, "en", role);
            const archive = await recordTestTrace(browser, testInfo.outputPath("recorded.zip"));
            const runId = "44444444-4444-4444-8444-444444444444";
            const caseId = "55555555-5555-4555-8555-555555555555";
            const header = {
                run: { id: runId, state: "FINISHED", source: "MANUAL", outcome: "PASSED" },
                statistics: { caseCount: 1, firstPassCount: 1, retryPassCount: 0, infrastructureErrorCount: 0 },
                gateAtExecution: { passed: true },
                gateNow: { passed: true },
            };
            let reads = 0;
            const download = Promise.withResolvers<void>();
            await page.route("**/api/v1/workspaces/*/**", (route) => {
                const path = new URL(route.request().url()).pathname;
                const data = (value: unknown) => route.fulfill({ json: value });
                if (path.endsWith("/report/header")) return data(header);
                if (path.endsWith("/events/stream"))
                    return route.fulfill({
                        contentType: "text/event-stream",
                        body: "event: header\ndata: " + JSON.stringify(header) + "\n\n",
                    });
                if (path.endsWith("/report/cases"))
                    return data(
                        pageData([
                            {
                                id: caseId,
                                state: "FINISHED",
                                outcome: "PASSED",
                                attempts: [
                                    {
                                        id: "attempt",
                                        attemptNo: 1,
                                        phase: "FINISHED",
                                        outcome: "PASSED",
                                        facts: {},
                                        compensations: [],
                                    },
                                ],
                            },
                        ]),
                    );
                if (path.endsWith("/display"))
                    return data({ environment: {}, display: { title: "Example case", caseKey: "case", steps: [] } });
                if (path.endsWith("/history")) return data({ items: [], nextSequence: 0, hasMore: false });
                if (path.endsWith("/artifacts"))
                    return data(
                        pageData([
                            { id: "available", kind: "TRACE", state: "AVAILABLE", sizeBytes: archive.length },
                            { id: "expired", kind: "TRACE", state: "EXPIRED", sizeBytes: archive.length },
                        ]),
                    );
                if (path.endsWith("/artifacts/available")) {
                    reads++;
                    return download.promise.then(() =>
                        route.fulfill({ contentType: "application/octet-stream", body: archive }),
                    );
                }
                return route.fallback();
            });
            await page.goto(`/reports?workspaceId=${workspace.id}&runId=${runId}&caseExecutionId=${caseId}`);
            await page.getByRole("button", { name: "Evidence", exact: true }).click();
            const evidence = page.getByRole("dialog", { name: "Evidence", exact: true });
            const expired = evidence.getByRole("row").filter({ hasText: "Expired" });
            await expect(expired).toContainText("Trace");
            await expect(expired.getByRole("button")).toHaveCount(0);
            const trigger = evidence.getByRole("button", { name: "Preview Trace", exact: true });
            if (role === "VIEWER") {
                await expect(trigger).toHaveCount(0);
                expect(reads).toBe(0);
                return;
            }
            await expect(trigger).toHaveCount(1);
            expect(reads).toBe(0);
            await trigger.click();
            const drawer = page.getByRole("dialog", { name: "Playwright Trace", exact: true });
            const viewer = drawer.frameLocator("iframe");
            try {
                const loading = drawer.getByRole("status", { name: "Loading Trace…" });
                const spinner = loading.locator("svg");
                await expect(spinner).toBeVisible();
                await expect(drawer.getByText("Loading Trace…", { exact: true })).toHaveCount(0);
                await expect(drawer.locator("iframe")).toBeHidden();
                const [region, glyph] = await Promise.all([
                    drawer.locator(".report-preview-body").boundingBox(),
                    spinner.boundingBox(),
                ]);
                if (!region || !glyph) throw new Error("Trace loading region did not render");
                expect(glyph.x + glyph.width / 2).toBeCloseTo(region.x + region.width / 2, 0);
                expect(glyph.y + glyph.height / 2).toBeCloseTo(region.y + region.height / 2, 0);
            } finally {
                download.resolve();
            }
            await expect(viewer.getByText("Record action", { exact: false }).first()).toBeVisible();
            const viewport = requirePresent(page.viewportSize());
            const box = requirePresent(await drawer.boundingBox());
            await expect(drawer).toHaveCSS("padding", "24px");
            expect(box.height).toBeCloseTo(Math.min(viewport.height - 32, ((viewport.width - 32) * 3) / 5), 1);
            expect(box.width).toBeCloseTo((box.height * 5) / 3, 1);
            expect(box.x + box.width / 2).toBeCloseTo(viewport.width / 2, 0);
            expect(box.y + box.height / 2).toBeCloseTo(viewport.height / 2, 0);
            await expect(viewer.locator("html")).toHaveClass(/light-mode/);
            await expect(viewer.getByRole("combobox", { name: "Language", exact: true })).toHaveCount(0);
            await viewer.getByRole("button", { name: "Settings", exact: true }).click();
            await expect(viewer.getByRole("combobox", { name: "Theme", exact: true })).toHaveCount(0);
            await page.evaluate(() => {
                document.documentElement.dataset.theme = "dark";
            });
            await expect(viewer.locator("html")).toHaveClass(/dark-mode/);
            expect(reads).toBe(1);
            await drawer.getByRole("button", { name: "Close", exact: true }).click();
            await expect(drawer).toHaveCount(0);
            await expect(trigger).toBeFocused();
        });
    }
});
