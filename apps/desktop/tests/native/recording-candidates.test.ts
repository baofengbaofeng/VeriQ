import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { build } from "vite";
import type { RecordingCandidate } from "../../src/shared/recording.ts";

test(
    "trusted native clicks generate matching locator candidates without reading editable secrets",
    { timeout: 60000 },
    async () => {
        const directory = await mkdtemp(join(tmpdir(), "veriq-locators-"));
        try {
            await build({
                configFile: false,
                logLevel: "silent",
                build: {
                    outDir: directory,
                    emptyOutDir: false,
                    lib: {
                        entry: resolve("src/preload/recording.ts"),
                        formats: ["cjs"],
                        fileName: () => "recording.cjs",
                    },
                    rollupOptions: { external: ["electron"] },
                },
            });
            await writeFile(
                join(directory, "inputs.html"),
                `
            <button id="save" veriq-id="save">Save <span>“city”</span></button>
            <p>Save “city”</p>
            <label for="city">City &quot;name&quot;</label>
            <input id="city" placeholder="  City &quot;hint&quot;  ">
            <input id="duplicate" aria-label="City &quot;name&quot;" placeholder="  City &quot;hint&quot;  ">
            <form id="login"><input id="password" type="password" value="synthetic-private-marker">
                <button type="button" id="auth">synthetic-private-marker</button></form>
            <input id="credential" placeholder="Access token" value="synthetic-private-marker">
            <label id="privateLabel" for="password">synthetic-private-marker</label>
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
                await app.evaluate(({ BrowserWindow }) =>
                    (
                        BrowserWindow.getAllWindows()[0] ??
                        (() => {
                            throw new Error("Missing test fixture");
                        })()
                    ).webContents.executeJavaScriptInIsolatedWorld(999, [
                        {
                            code: `
                globalThis.readIds = [];
                for (const proto of [HTMLInputElement.prototype, HTMLTextAreaElement.prototype]) {
                    const desc = Object.getOwnPropertyDescriptor(proto, "value");
                    Object.defineProperty(proto, "value", { ...desc, get() {
                        globalThis.readIds.push(this.id); return desc.get.call(this);
                    } });
                }
                void 0;
            `,
                        },
                    ]),
                );
                await page.locator("#save").click();
                await page.locator("#city").click();
                await page.locator("#password").click();
                await page.locator("#auth").click();
                await page.locator("#credential").click();
                await page.locator("#privateLabel").click();
                const events: { candidates: RecordingCandidate[] }[] = await app.evaluate(() =>
                    Reflect.get(globalThis, "recordedEdits"),
                );
                const [button, field] = events;
                assert.ok(button && field);
                assert.deepEqual(
                    button.candidates.map(({ locator }) => locator.by),
                    ["veriqId", "role", "css", "xpath", "text"],
                );
                assert.deepEqual(
                    field.candidates.map(({ locator }) => locator.by),
                    ["role", "css", "xpath", "label", "placeholder"],
                );
                for (const { candidates } of [button, field])
                    for (const { locator, matches } of candidates) {
                        const query =
                            locator.by === "veriqId"
                                ? page.locator(`[veriq-id="${locator.value}"]`)
                                : locator.by === "role"
                                  ? page.getByRole(locator.role)
                                  : locator.by === "css" || locator.by === "xpath"
                                    ? page.locator(`${locator.by}=${locator.value}`)
                                    : locator.by === "text"
                                      ? page.getByText(locator.value, { exact: true })
                                      : locator.by === "label"
                                        ? page.getByLabel(locator.value, { exact: true })
                                        : page.getByPlaceholder(locator.value, { exact: true });
                        assert.ok(
                            (await query.evaluateAll((els) => els.map((el) => el.id))).includes(
                                candidates === button.candidates ? "save" : "city",
                            ),
                        );
                        assert.equal(
                            matches,
                            await query.count(),
                            JSON.stringify(locator) +
                                JSON.stringify(await query.evaluateAll((els) => els.map((el) => el.id))),
                        );
                    }
                assert.equal(field.candidates.find(({ locator }) => locator.by === "label")?.matches, 2);
                assert.equal(field.candidates.find(({ locator }) => locator.by === "placeholder")?.matches, 2);
                assert.equal(JSON.stringify(events).includes("synthetic-private-marker"), false);
                for (const event of events.slice(2))
                    assert.ok(
                        event.candidates.every(({ locator }) =>
                            ["veriqId", "role", "css", "xpath"].includes(locator.by),
                        ),
                    );
                const reads = await app.evaluate(({ BrowserWindow }) =>
                    (
                        BrowserWindow.getAllWindows()[0] ??
                        (() => {
                            throw new Error("Missing test fixture");
                        })()
                    ).webContents.executeJavaScriptInIsolatedWorld(999, [{ code: "globalThis.readIds" }]),
                );
                assert.deepEqual(reads, []);
                await page.evaluate(() => {
                    document.body.insertAdjacentHTML(
                        "beforeend",
                        [
                            '<button id="nested"><span>Nested only</span></button>',
                            '<button id="binding">{{vars.secret}}</button>',
                            '<input id="bindingHint" placeholder="{{vars.secret}}">',
                        ].join(""),
                    );
                });
                for (const id of ["nested", "binding", "bindingHint"]) {
                    await page.locator(`#${id}`).click();
                    const event = await app.evaluate(() => Reflect.get(globalThis, "recordedEdits").at(-1));
                    assert.equal(
                        event.candidates.some(
                            ({ locator }: RecordingCandidate) => locator.by === "text" || locator.by === "placeholder",
                        ),
                        false,
                    );
                }
                await page.evaluate(() => {
                    document.body.insertAdjacentHTML(
                        "beforeend",
                        [
                            '<form id="login-step"><input id="account">',
                            '<button type="button" id="authStep">synthetic-private-marker</button></form>',
                        ].join(""),
                    );
                });
                await page.locator("#authStep").click();
                const authStep = await app.evaluate(() => Reflect.get(globalThis, "recordedEdits").at(-1));
                assert.equal(JSON.stringify(authStep).includes("synthetic-private-marker"), false);
                // Do not traverse an unauthorized control's initial body for text counting; keep the incomplete
                // sentinel when the textarea cannot be read safely, so a unique match is not falsely reported.
                await page.evaluate(() => {
                    document.body.insertAdjacentHTML(
                        "beforeend",
                        '<textarea id="private">synthetic-private-marker</textarea>',
                    );
                });
                await page.locator("#save").click();
                const latest = await app.evaluate(() => Reflect.get(globalThis, "recordedEdits").at(-1));
                assert.equal(
                    latest.candidates.find(({ locator }: RecordingCandidate) => locator.by === "text")?.matches,
                    10001,
                );
                assert.equal(JSON.stringify(latest).includes("synthetic-private-marker"), false);
                const beforeUntrusted = await app.evaluate(() => Reflect.get(globalThis, "recordedEdits").length);
                await page
                    .locator("#save")
                    .evaluate((el) => el.dispatchEvent(new MouseEvent("click", { bubbles: true })));
                assert.equal(
                    await app.evaluate(() => Reflect.get(globalThis, "recordedEdits").length),
                    beforeUntrusted,
                );
            } finally {
                await app.close();
            }
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    },
);
