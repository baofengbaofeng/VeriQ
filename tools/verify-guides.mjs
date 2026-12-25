// Validate the actual renderer output before it is embedded or packaged.
import assert from "node:assert/strict";
import { readFileSync as read } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const text = path => read(resolve(root, path), "utf8");
const browser = process.argv[2] ?? "apps/web/dist/guides";
const desktop = process.argv[3] ?? "apps/desktop/out/tauri/guides";
assert.equal(text(browser + "/veriq-logo.svg"), text("assets/branding/veriq-logo.svg"));
assert.equal(text(browser + "/admin-icons.svg"), text("apps/web/src/styles/admin-icons.svg"));
const pages = (root, kind) => JSON.parse(text(`${root}/${kind}/catalog.json`)).flatMap(group => group.pages);
const all = new Map();
for (const kind of ["browser", "desktop"]) {
    const items = pages("guides", kind);
    if (kind === "browser") assert.deepEqual(pages(browser, kind), items);
    for (const page of items) {
        const id = (kind === "browser" ? "web-" : "") + page.id;
        assert.match(page.id, /^[a-z0-9-]+$/);
        assert.ok(!all.has(id) && page.title.en && page.title.zh, id);
        all.set(id, page.title);
        const path = kind + "/" + page.id + ".html";
        const html = text("guides/" + path);
        for (const language of ["en", "zh-CN"]) assert.ok(html.includes(`<article lang="${language}">`), path);
        assert.doesNotMatch(html, /(?:src|href)=["'](?:https?:)?\/\//i);
        if (kind === "browser") assert.equal(text(browser + "/" + path), html);
        assert.equal(text(desktop + "/desktop/" + id + ".html"), html);
    }
}
const embedded = pages(desktop, "desktop");
assert.equal(embedded.length, all.size);
for (const { id, title } of embedded) {
    assert.deepEqual(title, all.get(id));
    assert.ok(all.delete(id));
}
for (const path of ["guide.css", "guide.js", "index.js"]) {
    for (const target of [desktop, browser]) assert.equal(text(target + "/" + path), text("guides/" + path));
}
for (const [target, path] of [[desktop,"desktop/index.html"],[browser,"index.html"]]) {
    assert.equal(text(target + "/" + path), text("guides/" + path));
}
console.log("Verified", embedded.length, "offline bilingual articles and both guide catalogs");
