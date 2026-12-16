/**
 * Capture into a fresh directory. The same driver runs against the archived original and a candidate.
 * Neither path reads a user's profile. See baseline.sh for a clean build of the pinned original.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { captureWeb } from "./web/scenarios/routes.mjs";
import { captureDesktop } from "./desktop/scenarios/workbench.mjs";
import { capturePanel } from "./desktop/scenarios/panel.mjs";

const [target, directory, output] = process.argv.slice(2);
if (
    !["web", "web-reference", "web-control", "web-all-control", "desktop", "panel"].includes(target) ||
    !directory ||
    !output
) {
    throw Error(
        "Usage: node tests/visual/capture.mjs web|web-reference|web-control|web-all-control|desktop|panel <built source root> <new output directory>",
    );
}
const root = existsSync(resolve(directory, "apps/web/package.json")) ? resolve(directory, "apps") : resolve(directory);
const require = createRequire(join(root, "web/package.json"));
const playwright = require("playwright-core");
const clock = "2026-12-02T12:30:00.000Z";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fingerprint = async (path) => hash(await readFile(path));
const font = (pattern) => fingerprint(execFileSync("fc-match", ["-f", "%{file}", pattern], { encoding: "utf8" }));
const environment = {
    reference: "49dd5d4b2da6aa91d94f5a3c6a580e3c34ea5e1d",
    system: (await readFile("/etc/os-release", "utf8")).match(/^PRETTY_NAME=(.*)$/m)[1],
    architecture: process.arch,
    playwright: require("playwright-core/package.json").version,
    clock,
    timezone: "UTC",
    fonts: {
        outfit: await fingerprint(join(root, "web/src/styles/fonts/outfit-latin.woff2")),
        cjk: await font("sans-serif:lang=zh-cn"),
        latin: await font("sans-serif:lang=en"),
        mono: await font("monospace"),
    },
};
const profiles = [
    { language: "en", theme: "light", width: 1280, height: 800, scale: 1 },
    { language: "zh", theme: "dark", width: 1440, height: 900, scale: 1 },
    { language: "zh", theme: "light", width: 1024, height: 800, scale: 1 },
    { language: "en", theme: "dark", width: 1280, height: 800, scale: 2 },
];
await mkdir(output);
const inventory = {};
async function capture(page, profile, name, interaction) {
    const key = [name, profile.language, profile.theme, profile.width, `${profile.scale}x`].join("-");
    assert(!inventory[key], key);
    await page.mouse.move(0, 0);
    await page.evaluate(async () => {
        await document.fonts.ready;
        for (const a of document.getAnimations()) {
            if (a.effect?.getTiming().iterations !== Infinity) a.finish();
            else {
                a.pause();
                a.currentTime = 0;
            }
        }
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    });
    // Network idle can precede a deferred render. Require a quiet DOM before measuring focus or text.
    await page.evaluate(
        () =>
            new Promise((resolve, reject) => {
                let quiet;
                const observer = new MutationObserver(reset);
                const timeout = setTimeout(() => {
                    observer.disconnect();
                    clearTimeout(quiet);
                    reject(new Error("View never stabilized"));
                }, 15000);
                function reset() {
                    clearTimeout(quiet);
                    quiet = setTimeout(() => {
                        observer.disconnect();
                        clearTimeout(timeout);
                        resolve();
                    }, 300);
                }
                observer.observe(document.body, { childList: true, subtree: true, characterData: true });
                reset();
            }),
    );
    const geometry = await page.evaluate(() => {
        const { lang, dataset } = document.documentElement;
        const elements = Array.from(
            document.querySelectorAll(
                "main,nav,header,footer,aside,h1,h2,button,input,select,textarea,table,th,td,a,[role],[tabindex]",
            ),
        ).filter((node) => node.checkVisibility());
        const boxes = elements.map((node) => {
            const { x, y, width, height } = node.getBoundingClientRect();
            const css = getComputedStyle(node);
            return [
                node.localName,
                node.role,
                node.tabIndex,
                node.matches(":disabled"),
                x,
                y,
                width,
                height,
                css.fontFamily,
                css.fontSize,
                css.fontWeight,
                css.lineHeight,
                css.borderRadius,
            ];
        });
        return {
            language: lang,
            theme: dataset.theme,
            width: innerWidth,
            height: innerHeight,
            scale: devicePixelRatio,
            contentWidth: document.documentElement.scrollWidth,
            fonts: Array.from(document.fonts)
                .filter((font) => font.status === "loaded")
                .map((font) => font.family)
                .sort(),
            focus: elements.indexOf(document.activeElement),
            title: document.title,
            path: location.protocol === "file:" ? "index.html" : location.pathname + location.search + location.hash,
            boxes,
        };
    });
    assert.equal(geometry.width, profile.width);
    assert.equal(geometry.height, profile.height);
    assert.equal(geometry.scale, profile.scale);
    assert.equal(geometry.language.split("-")[0], profile.language);
    assert.equal(geometry.theme, profile.theme);
    assert(geometry.boxes.length, key);
    const snapshot = await page.locator("body").ariaSnapshot();
    assert(snapshot.trim().length, key);
    const bytes = await page.screenshot({ animations: "disabled", caret: "hide", scale: "device", timeout: 30000 });
    const { boxes, ...description } = geometry;
    const detail = [JSON.stringify(description), ...boxes.map((row) => JSON.stringify(row)), snapshot, ""].join("\n");
    await writeFile(join(output, `${key}.txt`), detail, { flag: "wx" });
    await writeFile(join(output, `${key}.png`), bytes, { flag: "wx" });
    inventory[key] = { interaction, png: hash(bytes), structure: hash(detail) };
    console.log(key);
}

const run = {
    web: captureWeb,
    "web-reference": captureWeb,
    "web-control": captureWeb,
    "web-all-control": captureWeb,
    desktop: captureDesktop,
    panel: capturePanel,
}[target];
await run({
    playwright,
    root,
    repository: resolve(directory),
    clock,
    profiles,
    environment,
    capture,
    control: target === "web-control" || target === "web-all-control",
    subset: target === "web-reference" || target === "web-control",
});
await writeFile(join(output, "inventory.json"), `${JSON.stringify({ environment, inventory }, null, 4)}\n`);
