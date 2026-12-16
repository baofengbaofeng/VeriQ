import { isolate } from "./isolated.mjs";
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
function observe(submit) {
    if (window !== window.top) return;
    const selector = (element) => {
        const parts = [];
        for (let node = element; node; node = node.parentElement) {
            if (parts.length === 20 || !/^[a-z][a-z0-9-]*$/.test(node.localName)) return;
            let index = 1;
            for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling)
                if (sibling.localName === node.localName) index++;
            parts.unshift(`${node.localName}:nth-of-type(${index})`);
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
                if (path) submit(kind, path);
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
        createRequire(import.meta.url)("@playwright/test/package.json").version.split(".")[0] !== "1" ||
        !process.versions.node.startsWith("24.")
    )
        throw Error("ENGINE_MISMATCH");
    const browser = await chromium.launch({ headless, chromiumSandbox: !trustedFixture, timeout: 30000 });
    try {
        if (browser.version().split(".")[0] !== "158") throw Error("ENGINE_MISMATCH");
        const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
        const page = await context.newPage();
        let navigation = 0;
        let frozen = false;
        const events = [],
            steps = [];
        function emit(payload) {
            if (frozen) return;
            if (events.length >= 500) throw Error("QUEUE_LIMIT");
            events.push({ ...payload, id: randomUUID(), navigation });
        }
        function step(body, payload) {
            if (frozen || steps.length >= 500 || events.length >= 500) return;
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
        const observer = await isolate(
            page,
            origin,
            observe,
            (event) => {
                if (frozen || events.length >= 500) return;
                if (event.type === "annotation-action" && ["click", "fill"].includes(event.action)) {
                    const css = event.candidates.find((c) => c.locator.by === "css" && c.matches === 1);
                    if (css && steps.length < 500) steps.push({ action: event.action, selector: css.locator.value });
                }
                events.push(event);
            },
            (kind, selector) => {
                if (
                    !["click", "change"].includes(kind) ||
                    typeof selector !== "string" ||
                    selector.length > 512 ||
                    !/^[a-z][a-z0-9-]*:nth-of-type\([1-9]\d*\)(>[a-z][a-z0-9-]*:nth-of-type\([1-9]\d*\))*$/.test(
                        selector,
                    )
                )
                    return;
                const candidates = [{ locator: { by: "css", value: selector }, matches: 1 }];
                const action = kind === "change" ? "fill" : "click";
                step({ action, selector }, { type: action === "fill" ? "fill-pending" : "click", candidates });
            },
        );
        let manual = false;
        page.on("domcontentloaded", () => {
            if (manual || new URL(page.url()).origin !== origin) return;
            void observer.attach().catch(() => {
                if (events.length < 500) emit({ type: "notice", code: "LOAD_FAILED" });
            });
        });
        const navigate = async (path) => {
            const url = pathFor(origin, path);
            manual = true;
            let response;
            try {
                response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 15000 });
            } finally {
                manual = false;
            }
            if (!response?.ok() || new URL(page.url()).origin !== origin) throw Error("NAVIGATION_DENIED");
            await observer.attach();
            navigation++;
            step(
                { action: "goto", url: url.href },
                { type: "navigation", path, cause: navigation === 1 ? "initial" : "explicit" },
            );
            if (events.length < 500) emit({ type: "location", url: url.href });
        };
        return {
            page,
            prepare() {
                frozen = true;
            },
            navigate: async (path) => (frozen ? { denied: true } : navigate(path)),
            close: () => browser.close(),
            poll: () => events.splice(0, 16),
            choose: async (...args) => (frozen ? { denied: true } : observer.choose(...args)),
            get: observer.get,
            async mode(next) {
                if (frozen) return { denied: true };
                if (!["paused", "annotate", "record"].includes(next)) throw Error("MODE_DENIED");
                await observer.mode(next);
                const location = steps.findLast((item) => item.action === "goto");
                return location ? { path: new URL(location.url).pathname } : {};
            },
            source() {
                let key = 0;
                const code = ["export default async function ({ page, data }) {"];
                for (const item of steps) {
                    const loc = `page.locator(${JSON.stringify(item.selector)})`;
                    if (item.action === "goto") code.push(`    await page.goto(${JSON.stringify(item.url)});`);
                    if (item.action === "click") code.push(`    await ${loc}.click();`);
                    if (item.action === "fill") code.push(`    await ${loc}.fill(data.input${++key});`);
                }
                return code.concat("}", "").join("\n");
            },
        };
    } catch (error) {
        await browser.close();
        throw error;
    }
}
