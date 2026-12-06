import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { desktopGuideAssets, desktopGuideAssetType, desktopGuidePages } from "../src/shared/help-guides";

test("the packaged guide catalog resolves all eight bilingual workbench articles", () => {
    assert.equal(desktopGuidePages.length, 8);
    assert.equal(new Set(desktopGuidePages.map(({ id }) => id)).size, desktopGuidePages.length);
    for (const [path, type] of desktopGuideAssets) {
        assert.equal(desktopGuideAssetType(new URL(`veriq://guide${path}`), "GET"), type);
        const source = readFileSync(new URL(`../../guides${path}`, import.meta.url), "utf8");
        if (path.endsWith(".html") && !path.endsWith("/index.html")) {
            assert.match(source, /<article lang="en">/);
            assert.match(source, /<article lang="zh-CN">/);
        }
    }
    assert.match(
        desktopGuideAssetType(new URL("veriq://guide/desktop/index.html?page=overview&lang=zh&theme=dark"), "GET") ??
            "",
        /^text\/html/,
    );
});

test("guide requests are limited to the guide origin, fixed files, and explicit preferences", () => {
    for (const address of [
        "veriq://app/desktop/overview.html",
        "veriq://guide:7/desktop/overview.html",
        "veriq://example@guide/desktop/overview.html",
        "veriq://guide/desktop/unknown.html",
        "veriq://guide/desktop/%2e%2e/index.html",
        "veriq://guide/desktop%2foverview.html",
        "veriq://guide/desktop/overview.html?lang=fr",
        "veriq://guide/desktop/overview.html?lang=en&lang=zh",
        "veriq://guide/desktop/overview.html?page=overview",
        "veriq://guide/desktop/index.html?page=unknown",
        "veriq://guide/guide.js?theme=light",
        "https://guide/desktop/overview.html",
    ]) {
        assert.equal(desktopGuideAssetType(new URL(address), "GET"), undefined, address);
    }
    assert.equal(desktopGuideAssetType(new URL("veriq://guide/desktop/overview.html"), "POST"), undefined);
});
