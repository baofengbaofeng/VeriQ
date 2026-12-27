// Validate the actual renderer output before it is embedded or packaged.
import assert from "node:assert/strict";
import { readdirSync, readFileSync as read } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const text = (path) => read(resolve(root, path), "utf8");
const browser = process.argv[2] ?? "apps/web/dist/guides";
const desktop = process.argv[3] ?? "apps/desktop/out/tauri/guides";
assert.equal(text(browser + "/veriq-logo.svg"), text("assets/branding/veriq-logo.svg"));
assert.equal(text(browser + "/admin-icons.svg"), text("apps/web/src/styles/admin-icons.svg"));
const pages = (root, kind) => JSON.parse(text(`${root}/${kind}/catalog.json`)).flatMap((group) => group.pages);
// A missing catalog entry must fail even if the renderer silently skips the article when copying files.
function checkDirectory(directory, items, hasIndex) {
    const expected = items.map(({ id }) => id + ".html");
    if (hasIndex) expected.push("index.html");
    const actual = readdirSync(resolve(root, directory)).filter((file) => file.endsWith(".html"));
    assert.deepEqual(actual.sort(), expected.sort(), directory);
}

function checkArticle(html, path) {
    const articles = [...html.matchAll(/<article lang="([^"]+)">([\s\S]*?)<\/article>/g)];
    assert.deepEqual(articles.map((match) => match[1]).sort(), ["en", "zh-CN"], path);
    assert.equal(html.match(/<article\b/g)?.length, articles.length, path);
    for (const [, language, body] of articles) {
        const location = path + " " + language;
        assert.equal(body.match(/<h1\b/g)?.length, 1, location);
        assert.match(body, /<h1>\s*[^<\s]/, location);
        const content = body
            .split("</h1>")[1]
            ?.replace(/<[^>]*>/g, "")
            .trim();
        assert.ok(content, location);
        if (language === "zh-CN") assert.match(content, /\p{Script=Han}/u, location);
    }
    assert.doesNotMatch(html, /(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i, path);
}

const all = new Map();
for (const kind of ["browser", "desktop"]) {
    const items = pages("guides", kind);
    checkDirectory("guides/" + kind, items, kind === "desktop");
    if (kind === "browser") {
        const routes = items.map((item) => item.route);
        assert.ok(routes.every((route) => route?.startsWith("/")));
        assert.equal(new Set(routes).size, items.length, "Duplicate browser guide route");
        assert.deepEqual(
            JSON.parse(text(browser + "/browser/catalog.json")),
            JSON.parse(text("guides/browser/catalog.json")),
        );
        checkDirectory(browser + "/browser", items, false);
    }
    for (const page of items) {
        const id = (kind === "browser" ? "web-" : "") + page.id;
        assert.match(page.id, /^[a-z0-9-]+$/);
        assert.ok(!all.has(id) && page.title.en.trim() && page.title.zh.trim(), id);
        all.set(id, page.title);
        const path = kind + "/" + page.id + ".html";
        const html = text("guides/" + path);
        checkArticle(html, path);
        if (kind === "browser") assert.equal(text(browser + "/" + path), html);
        assert.equal(text(desktop + "/desktop/" + id + ".html"), html);
    }
}
const embedded = pages(desktop, "desktop");
checkDirectory(desktop + "/desktop", embedded, true);
assert.equal(embedded.length, all.size);
for (const { id, title } of embedded) {
    assert.deepEqual(title, all.get(id));
    assert.ok(all.delete(id));
}
for (const path of ["guide.css", "guide.js", "index.js"]) {
    for (const target of [desktop, browser]) assert.equal(text(target + "/" + path), text("guides/" + path));
}
for (const [target, path] of [
    [desktop, "desktop/index.html"],
    [browser, "index.html"],
]) {
    assert.equal(text(target + "/" + path), text("guides/" + path));
}
console.log("Verified", embedded.length, "offline bilingual articles and both guide catalogs");
