import { test, expect } from "../../support/interactive-test";
import { zipSync, strToU8 } from "fflate";

test("attachment preview isolates untrusted content and restores focus", async ({ page, baseURL }) => {
    test.setTimeout(60000);
    const external: string[] = [];
    await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.protocol.startsWith("http") && (url.origin !== baseURL || url.pathname.startsWith("/api/"))) {
            external.push(url.pathname);
            return route.abort();
        }
        return route.continue();
    });
    await page.goto("/component-preview#VQ-C201");
    const input = page.locator("input[type=file]").first();
    const open = page.getByRole("button", { name: /^(Attachment preview|附件预览)$/i }).last();
    const dialog = page.getByRole("dialog").last();
    const frame = dialog.frameLocator("iframe");
    async function show(name: string, content: string | Uint8Array) {
        await input.setInputFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from(content) });
        await open.click();
        await expect(dialog.getByRole("heading", { name })).toBeVisible();
        const header = dialog.locator(".vq-card-heading");
        await expect(header.locator(".vq-preview-badge")).toHaveText(
            name.endsWith(".md")
                ? "Markdown"
                : name.endsWith(".xmind")
                  ? "XMind"
                  : name.split(".").pop()!.toUpperCase(),
        );
        await expect(header.getByRole("button")).toHaveCount(3);
        await expect(header.getByText(/^(Attachment preview|附件预览)$/i)).toHaveCount(0);
        await expect(header.getByRole("button", { name: /^(Download|下载)$/i })).toBeVisible();
        await expect(dialog).toHaveAccessibleDescription(/^(Attachment preview|附件预览)$/i);
    }
    async function close() {
        await dialog.getByRole("button", { name: /^(Close|关闭)$/i }).click();
        await expect(open).toBeFocused();
    }
    await show(
        "note.md",
        "# Local content\n\n![alt](https://invalid.example/denied)\n\n" +
            "<iframe src='https://invalid.example/frame'></iframe>" +
            "<script>top.location='https://invalid.example/script'</script>",
    );
    await expect(frame.getByRole("heading", { name: "Local content" })).toBeVisible();
    await expect(frame.locator("img,iframe,script")).toHaveCount(0);
    await expect(dialog).toHaveCSS("width", "800px");
    await expect(dialog).toHaveCSS("height", "680px");
    await dialog.getByRole("button", { name: /Maximize|最大化/i }).click();
    await expect(dialog).toHaveAttribute("data-full", "true");
    await expect(dialog).toHaveCSS("width", "1280px");
    await expect(dialog).toHaveCSS("height", "800px");
    await dialog.getByRole("button", { name: /Restore|还原/i }).click();
    await expect(dialog).toHaveCSS("width", "800px");
    await page.keyboard.press("Escape");
    await expect(open).toBeFocused();
    await page.setViewportSize({ width: 2240, height: 1300 });
    await show("unsafe.zip", zipSync({ "../escape.md": strToU8("escape") }));
    await expect(dialog.getByRole("button", { name: /Retry|重试/i })).toBeVisible();
    await close();
    await show("safe.zip", zipSync({ "docs/example.md": strToU8("# Nested"), "broken.docx": strToU8("bad") }));
    await expect(dialog).toHaveCSS("width", "1120px");
    await expect(dialog).toHaveCSS("height", "760px");
    await expect(frame.getByRole("heading", { name: "Nested" })).toBeVisible();
    await dialog.getByRole("button", { name: "broken.docx" }).click();
    await expect(dialog.getByRole("button", { name: /Retry|重试/i })).toBeVisible();
    await close();
    await show(
        "tree.xmind",
        zipSync({
            "content.json": strToU8(
                JSON.stringify([
                    {
                        rootTopic: {
                            title: "Scope",
                            children: {
                                attached: [
                                    { title: "Checkout", children: { attached: [{ title: "Payment" }] } },
                                    { title: "Returns" },
                                ],
                            },
                        },
                    },
                ]),
            ),
        }),
    );
    const controls = dialog.locator(".vq-preview-tools");
    await expect(controls.getByRole("button", { name: /Fit to view|适应窗口/ })).toBeVisible();
    await expect(dialog).toHaveCSS("width", "1280px");
    await expect(dialog).toHaveCSS("height", "800px");
    await expect(dialog.getByText("Checkout")).toBeVisible();
    await expect(dialog.locator(".vq-mindmap path[data-edge]")).toHaveCount(3);
    const centers = await Promise.all(
        ["Scope", "Checkout", "Returns", "Payment"].map((label) =>
            dialog.getByText(label, { exact: true }).evaluate((el) => el.getBoundingClientRect().x),
        ),
    );
    expect(centers[1]).toBeGreaterThan(centers[0]);
    expect(centers[2]).toBeLessThan(centers[0]);
    expect(centers[3]).toBeGreaterThan(centers[1]);
    await dialog.getByRole("button", { name: "Checkout" }).click();
    await expect(dialog.getByText("Payment")).toHaveCount(0);
    await close();
    await show(
        "legacy.xmind",
        zipSync({
            "content.xml": strToU8(
                '<xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0"><sheet><topic><title>Plan</title>' +
                    "<children><topics><topic><title>Review</title></topic></topics>" +
                    "</children></topic></sheet></xmap-content>",
            ),
        }),
    );
    await expect(dialog.getByText("Review")).toBeVisible();
    await expect(dialog.locator(".vq-mindmap path[data-edge]")).toHaveCount(1);
    await close();
    await show(
        "sample.png",
        Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            "base64",
        ),
    );
    await expect(dialog).toHaveCSS("width", "440px");
    await expect(dialog).toHaveCSS("height", "240px");
    await controls.getByRole("button", { name: /Rotate|旋转/ }).click();
    await expect(dialog.getByRole("img")).toHaveCSS("transform", "matrix(0, 1, -1, 0, 0, 0)");
    await close();
    const portrait = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 1000;
        canvas.height = 1600;
        return canvas.toDataURL().split(",")[1];
    });
    await show("portrait.png", Buffer.from(portrait, "base64"));
    await expect(dialog).toHaveCSS("height", "800px");
    await expect(dialog).toHaveCSS("width", "465px");
    await controls.getByRole("button", { name: /Rotate|旋转/ }).click();
    await expect(dialog.getByRole("img")).toHaveCSS("width", "664px");
    await expect(dialog.getByRole("img")).toHaveCSS("height", "415px");
    await dialog.getByRole("button", { name: /Maximize|最大化/i }).click();
    await expect(dialog).toHaveCSS("width", "2240px");
    await dialog.getByRole("button", { name: /Restore|还原/i }).click();
    await expect(dialog).toHaveCSS("width", "465px");
    await close();
    await show("log.json", '{"fixture":true}');
    await expect(dialog).toHaveCSS("width", "960px");
    await expect(dialog).toHaveCSS("height", "720px");
    await expect(dialog.locator(".monaco-editor").first()).toBeVisible({ timeout: 10000 });
    await close();
    await show("book.csv", "name,count\nDemo,42\n");
    await expect(dialog.locator("iframe")).toBeVisible({ timeout: 15000 });
    await expect(dialog.locator("iframe")).toHaveAttribute("sandbox", "allow-scripts");
    await expect(dialog).toHaveCSS("width", "1280px");
    await expect(dialog).toHaveCSS("height", "800px");
    await expect(frame.locator("body")).toContainText("Demo");
    await close();
    await show(
        "report.pdf",
        "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" +
            "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 120]" +
            " /Resources << >> /Contents 4 0 R >>\nendobj\n" +
            "4 0 obj\n<< /Length 17 >>\nstream\n0 0 60 60 re f\nendstream\nendobj\n" +
            "trailer\n<< /Root 1 0 R /Size 5 >>\n%%EOF",
    );
    await expect(dialog.locator("iframe")).toBeVisible({ timeout: 15000 });
    await expect(dialog).toHaveCSS("width", "1040px");
    await expect(dialog).toHaveCSS("height", "1000px");
    await expect(frame.locator("canvas, img, svg image").first()).toBeVisible();
    await close();
    const ns = "http://schemas.openxmlformats.org";
    const rel = ns + "/officeDocument/2006/relationships";
    const slide = (text: string) => strToU8(text);
    await show(
        "slide.pptx",
        zipSync({
            "[Content_Types].xml": slide(
                `<Types xmlns="${ns}/package/2006/content-types">` +
                    '<Override PartName="/ppt/presentation.xml" ' +
                    'ContentType="application/vnd.openxmlformats-officedocument.' +
                    'presentationml.presentation.main+xml"/>' +
                    '<Override PartName="/ppt/slides/slide1.xml" ' +
                    'ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
                    "</Types>",
            ),
            "_rels/.rels": slide(
                `<Relationships xmlns="${ns}/package/2006/relationships">` +
                    `<Relationship Id="rId1" Type="${rel}/officeDocument" Target="ppt/presentation.xml"/>` +
                    "</Relationships>",
            ),
            "ppt/presentation.xml": slide(
                `<p:presentation xmlns:p="${ns}/presentationml/2006/main" xmlns:r="${rel}">` +
                    '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>' +
                    '<p:sldSz cx="9144000" cy="6858000"/></p:presentation>',
            ),
            "ppt/_rels/presentation.xml.rels": slide(
                `<Relationships xmlns="${ns}/package/2006/relationships">` +
                    `<Relationship Id="rId1" Type="${rel}/slide" Target="slides/slide1.xml"/></Relationships>`,
            ),
            "ppt/slides/slide1.xml": slide(
                `<p:sld xmlns:p="${ns}/presentationml/2006/main" xmlns:a="${ns}/drawingml/2006/main">` +
                    '<p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Text"/>' +
                    '<p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm>' +
                    '<a:off x="0" y="0"/><a:ext cx="8000000" cy="2000000"/></a:xfrm></p:spPr>' +
                    "<p:txBody><a:bodyPr/><a:p><a:r><a:t>Release overview</a:t></a:r></a:p></p:txBody>" +
                    "</p:sp></p:spTree></p:cSld></p:sld>",
            ),
        }),
    );
    await expect(dialog.locator("iframe")).toBeVisible({ timeout: 15000 });
    await expect(dialog).toHaveCSS("width", "1200px");
    await expect(dialog).toHaveCSS("height", "800px");
    await expect(frame.locator("body")).toContainText("Release overview");
    const present = dialog.getByRole("button", { name: /Present slides|播放幻灯片/ });
    await present.click();
    await expect(frame.locator(".de-present")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(frame.locator(".de-present")).toHaveCount(0);
    await expect(present).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(open).toBeFocused();
    expect(external).toEqual([]);
});

test("attachment preview shows linked PDF pages without relying on recent Map methods", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setContent(`<a href="https://invalid.example/denied">First page</a>
        <div style="break-before:page">第二页 Second page</div>`);
    const buffer = await page.pdf();
    await page.addInitScript(() => {
        if (window === window.top) return;
        Reflect.deleteProperty(Map.prototype, "getOrInsertComputed");
        Reflect.deleteProperty(Map.prototype, "getOrInsert");
    });
    await page.goto("/component-preview#VQ-C201");
    await page
        .locator("input[type=file]")
        .first()
        .setInputFiles({ name: "测试。.pdf", mimeType: "application/pdf", buffer });
    await page
        .getByRole("button", { name: /^(Attachment preview|附件预览)$/i })
        .last()
        .click();
    const frame = page.getByRole("dialog").last().frameLocator("iframe");
    const first = frame.locator('[data-page="1"]');
    await expect(first.locator("canvas.de-pdf-canvas")).toBeVisible({ timeout: 15000 });
    // Firefox cannot resolve 'self' to the parent origin inside a sandboxed srcdoc.
    const scripts = await frame.locator("script[src]").evaluateAll((elements) => {
        const policy = document.querySelector<HTMLMetaElement>('meta[http-equiv="Content-Security-Policy"]')?.content;
        return elements.map((el) => ({
            path: el.getAttribute("src"),
            authorized: !!el.nonce && policy?.includes(`script-src 'nonce-${el.nonce}'`),
        }));
    });
    expect(scripts).toEqual([
        { path: "/assets/veriq-pdf-frame.js", authorized: true },
        { path: "/assets/veriq-office-frame.js", authorized: true },
    ]);
    await expect(first.locator(".de-pdf-links a")).toBeVisible();
    await expect(first).toContainText("First page");
    const preview = page.getByRole("dialog").last();
    const tools = preview.locator(".vq-preview-tools");
    await expect(preview.locator(".vq-preview-badge")).toHaveText("PDF");
    await expect(preview.locator(".vq-card-heading button")).toHaveCount(3);
    await expect(frame.locator(".de-bar")).toHaveCount(0);
    await expect(frame.locator(".de-zoom")).toBeHidden();
    await expect(tools.locator(".vq-preview-status")).toContainText(/1.+2/);
    await expect(tools.locator(".vq-preview-size")).toContainText("KB");
    const fit = tools.getByRole("button", { name: /Fit to view|适应窗口/ });
    const scale = tools.locator(".vq-preview-scale");
    const initial = await scale.innerText();
    await tools.getByRole("button", { name: /Zoom out|缩小/ }).click();
    await expect(scale).not.toHaveText(initial);
    await fit.click();
    await expect(scale).toHaveText(initial);
    const bounds = await preview.evaluate((el) => {
        const body = el.querySelector(".vq-preview-body")!.getBoundingClientRect();
        const controls = el.querySelector(".vq-preview-tools")!.getBoundingClientRect();
        const last = el.querySelector(".vq-preview-tools button:last-of-type")!.getBoundingClientRect();
        return { gap: controls.top - body.bottom, inset: body.right - last.right };
    });
    expect(bounds.gap).toBeGreaterThanOrEqual(-1);
    expect(Math.abs(bounds.inset)).toBeLessThanOrEqual(1);
    await frame.locator(".de-scroll.de-pdf").evaluate((el) => {
        el.scrollTop = el.scrollHeight;
    });
    const second = frame.locator('[data-page="2"]');
    await expect(second.locator("canvas.de-pdf-canvas")).toBeVisible();
    await expect(second).toContainText("Second page");
    await expect(tools.locator(".vq-preview-status")).toContainText(/2.+2/);
    expect(errors).toEqual([]);
});

test("a missing Office viewer immediately offers the local document and can reload the original", async ({ page }) => {
    test.setTimeout(60000);
    const viewer = "**/assets/veriq-office-frame.js";
    await page.route(viewer, (route) => route.abort());
    await page.goto("/component-preview#VQ-C201");
    const word = zipSync({
        "word/document.xml": strToU8(
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
                "<w:body><w:p><w:r><w:t>Local text</w:t></w:r></w:p></w:body></w:document>",
        ),
    });
    await page
        .locator("input[type=file]")
        .first()
        .setInputFiles({ name: "local.docx", mimeType: "application/octet-stream", buffer: Buffer.from(word) });
    await Promise.all([
        page.waitForEvent("requestfailed", {
            predicate: (request) => request.url().endsWith("veriq-office-frame.js"),
            timeout: 25000,
        }),
        page
            .getByRole("button", { name: /^(Attachment preview|附件预览)$/i })
            .last()
            .click(),
    ]);
    const dialog = page.getByRole("dialog").last();
    await expect(dialog.getByText("Local text", { exact: true })).toBeVisible({ timeout: 3000 });
    await expect(dialog.locator("iframe")).toHaveCount(0);
    await page.unroute(viewer);
    await dialog.getByRole("button", { name: /Original layout|查看原版/ }).click();
    await expect(dialog.locator("iframe")).toBeVisible({ timeout: 15000 });
    await expect(dialog.getByRole("button", { name: /Simple preview|简洁预览/ })).toBeVisible();
});

const officeLoadingTitle =
    "attachment preview shows only the spinner while the Office frame stalls, then reads document content locally";
test(officeLoadingTitle, async ({ page }) => {
    test.setTimeout(45000);
    // Stall only the document handshake, even when Chromium has already cached the viewer bundle.
    await page.addInitScript(() => {
        if (window === window.top) return;
        window.addEventListener(
            "message",
            (event) => {
                if (event.data?.kind === "veriq-open-document") event.stopImmediatePropagation();
            },
            true,
        );
    });
    await page.goto("/component-preview#VQ-C201");
    const dialog = page.getByRole("dialog").last();
    const ns = "http://schemas.openxmlformats.org";
    const rel = ns + "/officeDocument/2006/relationships";
    const files = [
        {
            name: "word.docx",
            expected: "Check actual text",
            buffer: zipSync({
                "word/document.xml": strToU8(
                    `<w:document xmlns:w="${ns}/wordprocessingml/2006/main">` +
                        "<w:body><w:p><w:r><w:t>Check actual text</w:t></w:r></w:p></w:body></w:document>",
                ),
            }),
        },
        {
            name: "data.xlsx",
            expected: "Verified cell",
            buffer: zipSync({
                "xl/workbook.xml": strToU8(
                    `<workbook xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${rel}">` +
                        '<sheets><sheet name="Report" sheetId="1" r:id="rId1"/>' +
                        '<sheet name="兑换边界" sheetId="2" r:id="rId2"/></sheets></workbook>',
                ),
                "xl/_rels/workbook.xml.rels": strToU8(
                    `<Relationships xmlns="${ns}/package/2006/relationships">` +
                        `<Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/>` +
                        `<Relationship Id="rId2" Type="${rel}/worksheet" Target="worksheets/sheet2.xml"/>` +
                        "</Relationships>",
                ),
                "xl/worksheets/sheet1.xml": strToU8(
                    `<worksheet xmlns="${ns}/spreadsheetml/2006/main">` +
                        '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Verified cell</t></is></c>' +
                        "</row></sheetData></worksheet>",
                ),
                "xl/worksheets/sheet2.xml": strToU8(
                    `<worksheet xmlns="${ns}/spreadsheetml/2006/main"><sheetData>${Array.from(
                        { length: 30 },
                        (_, i) =>
                            `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>PTS-${i + 1}</t></is></c></row>`,
                    ).join("")}</sheetData></worksheet>`,
                ),
            }),
        },
    ];
    for (const { name, buffer, expected } of files) {
        await page
            .locator("input[type=file]")
            .first()
            .setInputFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from(buffer) });
        await page
            .getByRole("button", { name: /^(Attachment preview|附件预览)$/i })
            .last()
            .click();
        const heading = dialog.locator(".vq-card-heading");
        const tools = dialog.locator(".vq-preview-tools");
        const simple = tools.getByRole("button", { name: /^(简洁预览|Simple preview)$/ });
        const original = tools.getByRole("button", { name: /^(查看原版|Original layout)$/ });
        await expect(dialog.locator("iframe")).toBeAttached({ timeout: 15000 });
        await expect(simple.locator("svg")).toBeVisible();
        await expect(simple).toHaveText("");
        await expect(dialog).toHaveCSS("width", name.endsWith(".docx") ? "880px" : "1088px");
        const status = dialog.getByRole("status");
        await expect(status.locator("svg")).toBeVisible();
        await expect(status).toHaveText("");
        await expect(dialog.getByText(expected, { exact: true })).toBeVisible({ timeout: 12000 });
        await expect(dialog.locator("iframe")).toHaveCount(0);
        await expect(original.locator("svg")).toBeVisible();
        await expect(original).toHaveText("");
        await original.press("Enter");
        await expect(dialog.locator("iframe")).toBeAttached();
        await simple.click();
        await expect(dialog.getByText(expected, { exact: true })).toBeVisible();
        if (name.endsWith(".docx")) {
            await heading.getByRole("button", { name: /^(Maximize|最大化)$/ }).click();
            await expect(dialog).toHaveCSS("width", "1280px");
            await heading.getByRole("button", { name: /^(Restore|还原)$/ }).click();
            await expect(dialog).toHaveCSS("width", "880px");
            await page.setViewportSize({ width: 1920, height: 1000 });
            await expect(dialog).toHaveCSS("width", "880px");
            await page.setViewportSize({ width: 1280, height: 800 });
        } else {
            const tabs = dialog.getByRole("tablist");
            const first = tabs.getByRole("tab", { name: "Report", selected: true });
            const second = tabs.getByRole("tab", { name: "兑换边界" });
            await first.press("ArrowRight");
            await expect(second).toBeFocused();
            await second.press("Enter");
            await expect(second).toHaveAttribute("aria-selected", "true");
            const panel = dialog.getByRole("tabpanel", { name: "兑换边界" });
            await panel.getByText("PTS-30", { exact: true }).scrollIntoViewIfNeeded();
            await expect(panel.getByText("PTS-1", { exact: true })).not.toBeInViewport();
            await expect(tabs).toBeInViewport({ ratio: 1 });
            const bottom = await panel.evaluate((el) => el.getBoundingClientRect().bottom);
            expect((await tabs.boundingBox())?.y).toBeCloseTo(bottom, 0);
            await tabs.getByRole("tab", { name: "Report" }).click();
            await expect(dialog.getByText(expected, { exact: true })).toBeVisible();
        }
        await dialog.getByRole("button", { name: /^(Close|关闭)$/i }).click();
    }
});

test("a frame error before the document handshake affects only that preview", async ({ page }) => {
    // Keep the message channel silent so only the iframe's own non-bubbling error can end loading.
    await page.addInitScript(() => {
        if (window === window.top) return;
        window.addEventListener(
            "message",
            (event) => {
                if (event.data?.kind === "veriq-open-document") event.stopImmediatePropagation();
            },
            true,
        );
    });
    await page.goto("/component-preview#VQ-C201");
    const input = page.locator("input[type=file]").first();
    const open = page.getByRole("button", { name: /^(Attachment preview|附件预览)$/i }).last();
    await input.setInputFiles({ name: "waiting.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n") });
    await open.click();
    const dialog = page.getByRole("dialog", { name: "waiting.pdf" });
    const frame = dialog.locator("iframe");
    await expect(frame).toHaveAttribute("tabindex", "-1", { timeout: 20000 });
    const original = await frame.elementHandle();
    await frame.dispatchEvent("error", { bubbles: false });
    const retry = dialog.getByRole("button", { name: /^(Retry|重试)$/ });
    await expect(retry).toBeVisible({ timeout: 3000 });
    await expect(frame).toHaveCount(0);
    await retry.press("Enter");
    await expect(frame).toHaveAttribute("tabindex", "-1");
    await original.evaluate((el) => el.dispatchEvent(new Event("error")));
    await expect(dialog.getByRole("status").locator("svg")).toBeVisible();
    await expect(retry).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(open).toBeFocused();

    await input.setInputFiles({ name: "next.md", mimeType: "text/markdown", buffer: Buffer.from("# Other file") });
    await open.click();
    const next = page.getByRole("dialog", { name: "next.md" });
    const body = next.frameLocator("iframe").locator("body");
    await expect(body).toContainText("Other file");
    await original.evaluate((el) => el.dispatchEvent(new Event("error")));
    await expect(body).toContainText("Other file");
    await page.keyboard.press("Escape");
    await expect(open).toBeFocused();
});

test("XMind branch buttons contain wrapped labels while sheet buttons keep the standard height", async ({ page }) => {
    const attached = ["支付与订单核验".repeat(22), "Inventory reconciliation ".repeat(7), "Membership ".repeat(12)].map(
        (title, index) => ({ title, children: { attached: [{ title: `Leaf ${index}` }] } }),
    );
    const sheets = [
        { title: "First", rootTopic: { title: "Scope", children: { attached } } },
        { title: "Second", rootTopic: { title: "Other" } },
    ];
    await page.goto("/component-preview#VQ-C201");
    await page
        .locator("input[type=file]")
        .first()
        .setInputFiles({
            name: "branches.xmind",
            mimeType: "application/octet-stream",
            buffer: Buffer.from(zipSync({ "content.json": strToU8(JSON.stringify(sheets)) })),
        });
    const open = page.getByRole("button", { name: /^(Attachment preview|附件预览)$/i }).last();
    await open.click();
    const dialog = page.getByRole("dialog", { name: "branches.xmind" });
    const branches = dialog.locator("button[data-topic]");
    await expect(branches).toHaveCount(3, { timeout: 20000 });
    await expect(dialog.getByRole("button", { name: "First", exact: true })).toHaveCSS("height", "36px");
    for (const branch of await branches.all()) {
        const bounds = await branch.evaluate((el) => {
            const box = el.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(el);
            const label = range.getBoundingClientRect();
            return {
                above: box.top - label.top,
                below: label.bottom - box.bottom,
                overflow: el.scrollHeight - el.clientHeight,
            };
        });
        expect(bounds.overflow).toBeLessThanOrEqual(1);
        expect(bounds.above).toBeLessThanOrEqual(1);
        expect(bounds.below).toBeLessThanOrEqual(1);
    }
    await branches.first().press("Enter");
    await expect(branches.first()).toHaveAttribute("aria-expanded", "false");
    await branches.first().press("Space");
    await expect(branches.first()).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(open).toBeFocused();
});
