import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { before, after } from "node:test";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { build } from "vite";

let directory = "";
// The fixture build is independent of the GUI budget; the 60 seconds are only for real window startup and
// interaction, and failures are not masked by raising the UI timeout.
before(async () => {
    directory = await mkdtemp(join(tmpdir(), "veriq-locator-form-"));
    await build({
        configFile: false,
        logLevel: "silent",
        build: {
            outDir: directory,
            emptyOutDir: false,
            lib: {
                entry: resolve("tests/native/locator-form-preload.ts"),
                formats: ["cjs"],
                fileName: () => "recording.cjs",
            },
            rollupOptions: { external: ["electron"] },
        },
    });
    await build({
        configFile: false,
        logLevel: "silent",
        build: {
            outDir: directory,
            emptyOutDir: false,
            lib: { entry: resolve("tests/native/locator-form-app.ts"), formats: ["cjs"], fileName: () => "main.cjs" },
            rollupOptions: { external: (id) => id === "electron" || id.startsWith("node:") },
        },
    });
    await build({
        configFile: false,
        logLevel: "silent",
        esbuild: { jsx: "automatic" },
        define: { "process.env.NODE_ENV": JSON.stringify("production") },
        build: {
            outDir: directory,
            emptyOutDir: false,
            rollupOptions: { output: { inlineDynamicImports: true } },
            lib: {
                entry: resolve("tests/native/locator-form.tsx"),
                formats: ["iife"],
                name: "form",
                fileName: () => "form.js",
            },
        },
    });
    const styles = (await readdir(directory)).filter((file) => file.endsWith(".css"));
    await writeFile(
        join(directory, "errors.js"),
        `
    window.fixtureErrors=[];
    window.addEventListener("error",event=>{
        const details=[event.message,event.filename,event.lineno,event.colno,event.error?.stack];
        window.fixtureErrors.push(details.join(" | "));
    });
    `,
    );
    await writeFile(
        join(directory, "inputs.html"),
        `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self';
        script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:">
        ${styles.map((file) => `<link rel="stylesheet" href="${file}">`).join("")}
        <body><script src="errors.js"></script><script src="form.js"></script></body>`,
    );
});
after(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
});

test(
    "desktop seven-type locator form validates inputs and supports shared role dropdown keyboard interaction",
    { timeout: 60000 },
    async () => {
        const app = await _electron.launch({
            executablePath: process.env.VERIQ_TEST_ELECTRON ?? String(electronPath),
            args: [join(directory, "main.cjs"), directory],
            chromiumSandbox: true,
        });
        try {
            const page = await app.firstWindow();
            await page.waitForFunction(
                () => document.querySelector("button") || Reflect.get(window, "fixtureErrors")?.length,
            );
            assert.deepEqual(await page.evaluate(() => Reflect.get(window, "fixtureErrors")), []);
            const add = page.getByRole("button", { name: "Add locator", exact: true });
            for (const language of ["中文", "English"]) {
                await page.getByRole("button", { name: language, exact: true }).click();
                const zh = language === "中文";
                const types = page.getByRole("combobox", { name: zh ? "定位方式" : "Locator type", exact: true });
                for (const [label, by] of [
                    ["CSS", "css"],
                    ["XPath", "xpath"],
                    [zh ? "文本（TEXT）" : "Text", "text"],
                    [zh ? "标签（LABEL）" : "Label", "label"],
                    [zh ? "占位文本（PLACEHOLDER）" : "Placeholder", "placeholder"],
                    ["VeriQ-ID", "veriqId"],
                ]) {
                    await types.click();
                    await page.getByRole("option", { name: label, exact: true }).click();
                    assert.equal(await add.isDisabled(), true);
                    assert.ok(await page.getByRole("alert").count());
                    await page
                        .getByRole("textbox", { name: zh ? / · 值$/ : / · Value$/ })
                        .fill(by === "xpath" ? "//button" : "button");
                    assert.equal(await add.isEnabled(), true);
                    const locator = JSON.parse((await page.locator("output").textContent()) ?? "");
                    assert.equal(locator.by, by);
                    if (["text", "label", "placeholder"].includes(by)) assert.equal(locator.exact, true);
                    if (by === "css" || by === "xpath") {
                        await page
                            .getByRole("textbox", { name: zh ? / · 值$/ : / · Value$/ })
                            .fill("button >> text=secret");
                        assert.equal(await add.isDisabled(), true);
                    }
                }
                await types.click();
                await page.getByRole("option", { name: zh ? "角色（ROLE）" : "Role", exact: true }).click();
                const role = page.getByRole("combobox", { name: zh ? "角色" : "Role", exact: true });
                const exact = page.getByRole("checkbox", { name: zh ? "精确匹配" : "Exact match", exact: true });
                assert.equal(await exact.isDisabled(), true);
                await page
                    .getByRole("textbox", { name: zh ? "可访问名称" : "Accessible name", exact: true })
                    .fill("City");
                assert.equal(await exact.isEnabled(), true);
                await role.focus();
                await role.press("ArrowDown");
                await page.getByRole("option", { name: zh ? "Heading — 标题" : "Heading", exact: true }).click();
                assert.equal(JSON.parse((await page.locator("output").textContent()) ?? "").role, "heading");
                await role.press("ArrowDown");
                await page.keyboard.press("End");
                const last = page.getByRole("option", { name: zh ? /Tree Item — 树/ : "Tree Item" });
                await last.click();
                assert.equal(JSON.parse((await page.locator("output").textContent()) ?? "").role, "treeitem");
                await role.click();
                await role.fill(zh ? "树节点" : "Tree Item");
                await page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 1);
                await page.getByRole("option", { name: zh ? "Tree Item — 树节点" : "Tree Item", exact: true }).click();
                assert.equal(JSON.parse((await page.locator("output").textContent()) ?? "").role, "treeitem");
                await role.press("ArrowDown");
                await page.keyboard.press("Escape");
                assert.equal(await role.evaluate((el) => el === document.activeElement), true);
                assert.equal(await add.isEnabled(), true);
            }
            await page.getByRole("button", { name: "Restore invalid role", exact: true }).click();
            assert.match(await page.getByRole("combobox", { name: "Role", exact: true }).inputValue(), /retired/);
            assert.equal(await add.isDisabled(), true);
            assert.ok(await page.getByRole("alert").count());
            assert.deepEqual(await page.evaluate(() => ({ width: innerWidth, height: innerHeight })), {
                width: 1280,
                height: 800,
            });
        } finally {
            await app.close();
        }
    },
);
