import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { chromium } from "@playwright/test";

function pathFor(origin, value) {
    if (typeof value !== "string" || !/^\/(?!\/)[\w./-]{0,511}$/.test(value)) throw Error("PATH_DENIED");
    const url = new URL(value, origin);
    if (url.origin !== origin || url.pathname !== value) throw Error("PATH_DENIED");
    return url;
}

// Never read field contents, accessible names, page text or attributes. A fill is an unresolved binding.
function observe() {
    if (window !== window.top) return;
    const selector = (element) => {
        const parts = [];
        for (let node = element; node; node = node.parentElement) {
            if (parts.length === 20 || !/^[a-z][a-z0-9-]*$/.test(node.localName)) return;
            let index = 1;
            for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling)
                if (sibling.localName === node.localName) index++;
            parts.unshift(node.localName + ":nth-of-type(" + index + ")");
        }
        return parts.join(">");
    };
    for (const kind of ["click", "change"]) {
        addEventListener(
            kind,
            (event) => {
                if (!event.isTrusted || !(event.target instanceof Element)) return;
                const node = event.target;
                if (
                    kind === "change" &&
                    !node.matches(
                        "textarea,input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden])",
                    )
                )
                    return;
                const path = selector(node);
                if (path) void window.veriqRecord(kind, path);
            },
            true,
        );
    }
}

export async function start(origin, headless = false, trustedFixture = false) {
    const base = new URL(origin);
    if (
        base.origin !== origin ||
        !["https:", "http:"].includes(base.protocol) ||
        (base.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(base.hostname))
    )
        throw Error("INVALID_ORIGIN");
    if (
        createRequire(import.meta.url)("@playwright/test/package.json").version !== "1.65.0" ||
        !process.versions.node.startsWith("24.")
    )
        throw Error("ENGINE_MISMATCH");
    const browser = await chromium.launch({ headless, chromiumSandbox: !trustedFixture, timeout: 30000 });
    try {
        if (browser.version() !== "158.0.8127.18") throw Error("ENGINE_MISMATCH");
        const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
        const page = await context.newPage();
        let mode = "annotate",
            navigation = 0;
        const events = [],
            steps = [];
        function emit(payload) {
            if (events.length >= 500) throw Error("QUEUE_LIMIT");
            events.push({ ...payload, id: randomUUID(), navigation });
        }
        function step(body, payload) {
            if (steps.length >= 500 || events.length >= 500) return;
            steps.push(body);
            emit(payload);
        }
        await context.route("**/*", async (route) => {
            const request = route.request();
            const url = new URL(request.url());
            if (url.origin !== origin || url.username || url.password || request.frame() !== page.mainFrame()) {
                await route.abort();
                return;
            }
            // Inspect redirects before the browser can follow them outside the approved origin.
            const response = await route.fetch({ maxRedirects: 0 });
            const location = response.headers().location;
            if (response.status() >= 300 && response.status() < 400 && location) {
                const next = new URL(location, url);
                if (next.origin !== origin || next.username || next.password) {
                    await route.fulfill({ status: 403, contentType: "text/plain", body: "Navigation denied" });
                    return;
                }
            }
            await route.fulfill({ response });
        });
        await context.routeWebSocket("**/*", (route) => route.close());
        context.on("page", (popup) => {
            if (popup !== page) void popup.close();
        });
        page.on("download", (download) => void download.cancel());
        await page.exposeBinding("veriqRecord", ({ frame }, kind, selector) => {
            if (
                frame !== page.mainFrame() ||
                new URL(frame.url()).origin !== origin ||
                mode === "paused" ||
                !["click", "change"].includes(kind) ||
                typeof selector !== "string" ||
                selector.length > 512 ||
                !/^[a-z][a-z0-9-]*:nth-of-type\([1-9]\d*\)(>[a-z][a-z0-9-]*:nth-of-type\([1-9]\d*\))*$/.test(selector)
            )
                return;
            const candidates = [{ locator: { by: "css", value: selector }, matches: 1 }];
            if (mode === "annotate") {
                if (kind === "click" && events.length < 500) emit({ type: "annotation", candidates });
                return;
            }
            const action = kind === "change" ? "fill" : "click";
            step({ action, selector }, { type: action === "fill" ? "fill-pending" : "click", candidates });
        });
        await page.addInitScript(observe);
        const navigate = async (path) => {
            const url = pathFor(origin, path);
            const response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 15000 });
            if (!response?.ok() || new URL(page.url()).origin !== origin) throw Error("NAVIGATION_DENIED");
            navigation++;
            step(
                { action: "goto", url: url.href },
                { type: "navigation", path, cause: navigation === 1 ? "initial" : "explicit" },
            );
            if (events.length < 500) emit({ type: "location", url: url.href });
        };
        return {
            page,
            navigate,
            close: () => browser.close(),
            poll: () => events.splice(0, 16),
            mode(next) {
                if (!["paused", "annotate", "record"].includes(next)) throw Error("MODE_DENIED");
                mode = next;
                const location = steps.findLast((item) => item.action === "goto");
                return location ? { path: new URL(location.url).pathname } : {};
            },
            source() {
                let key = 0;
                const code = ["export default async function ({ page, data }) {"];
                for (const item of steps) {
                    const loc = "page.locator(" + JSON.stringify(item.selector) + ")";
                    if (item.action === "goto") code.push("    await page.goto(" + JSON.stringify(item.url) + ");");
                    if (item.action === "click") code.push("    await " + loc + ".click();");
                    if (item.action === "fill") code.push("    await " + loc + ".fill(data.input" + ++key + ");");
                }
                return code.concat("}", "").join("\n");
            },
        };
    } catch (error) {
        await browser.close();
        throw error;
    }
}
