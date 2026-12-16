import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { build } from "vite";
import type { RecordingCandidate } from "../../src/shared/recording.ts";

test("candidate counts agree with pinned Playwright for native and custom controls", { timeout: 60000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriq-counts-"));
    try {
        await build({
            configFile: false,
            logLevel: "silent",
            build: {
                outDir: directory,
                emptyOutDir: false,
                lib: { entry: resolve("src/preload/recording.ts"), formats: ["cjs"], fileName: () => "recording.cjs" },
                rollupOptions: { external: ["electron"] },
            },
        });
        await writeFile(
            join(directory, "inputs.html"),
            `
            <input id="city" placeholder="  City   hint  ">
            <input placeholder="City hint">
            <input id="password" type="password">
            <button id="save">Save</button><button hidden>Hidden</button>
            <div aria-hidden="true"><button>ARIA hidden</button></div>
            <button style="visibility:hidden">Invisible</button>
            <div id="fallback" role="invented BUTTON" tabindex="0">Fallback</div>
            <select id="single" size="0"><option>A</option></select>
            <select id="multiple" multiple><option>B</option></select>
            <summary id="summary">Standalone summary</summary>
            <button id="disabled" disabled>Disabled</button>
        `,
        );
        const app = await _electron.launch({
            executablePath: process.env.VERIQ_TEST_ELECTRON ?? String(electronPath),
            args: [resolve("tests/native/recording-app.cjs"), directory],
            chromiumSandbox: true,
        });
        try {
            const page = await app.firstWindow();
            await app.evaluate(() => Reflect.get(globalThis, "recordingArmed"));
            const errors: string[] = [];
            for (const id of ["city", "password", "save", "fallback", "single", "multiple", "summary"]) {
                await page.locator(`#${id}`).click();
                const event: { candidates: RecordingCandidate[] } = await app.evaluate(() =>
                    Reflect.get(globalThis, "recordedEdits").at(-1),
                );
                for (const { locator, matches } of event.candidates) {
                    if (matches === 10001) continue;
                    const query =
                        locator.by === "role"
                            ? page.getByRole(locator.role)
                            : locator.by === "css" || locator.by === "xpath"
                              ? page.locator(`${locator.by}=${locator.value}`)
                              : locator.by === "text"
                                ? page.getByText(locator.value, { exact: true })
                                : locator.by === "label"
                                  ? page.getByLabel(locator.value, { exact: true })
                                  : locator.by === "placeholder"
                                    ? page.getByPlaceholder(locator.value, { exact: true })
                                    : page.locator(`[veriq-id="${locator.value}"]`);
                    const ids = await query.evaluateAll((elements) => elements.map((element) => element.id));
                    if (matches !== ids.length || !ids.includes(id))
                        errors.push(
                            `${id}: ${JSON.stringify(locator)} reports ${matches}; Playwright: ${JSON.stringify(ids)}`,
                        );
                }
            }
            assert.deepEqual(errors, []);
            await page.evaluate(() => {
                let parent: HTMLElement = document.body;
                for (let index = 0; index < 160; index++) {
                    const child = document.createElement("div");
                    parent.append(child);
                    parent = child;
                }
                parent.innerHTML = '<button id="deep">Deep target</button>';
            });
            await page.locator("#deep").click();
            const deep: { candidates: RecordingCandidate[] } = await app.evaluate(() =>
                Reflect.get(globalThis, "recordedEdits").at(-1),
            );
            assert.equal(
                deep.candidates.some(({ locator }) => locator.by === "css" || locator.by === "xpath"),
                false,
            );
        } finally {
            await app.close();
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
