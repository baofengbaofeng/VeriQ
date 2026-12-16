import catalog from "../../../../guides/desktop/catalog.json" with { type: "json" };

import browser from "../../../../guides/browser/catalog.json" with { type: "json" };

export const desktopCatalog = [
    ...catalog,
    ...browser.map((group) => ({
        title: group.title,
        pages: group.pages.map(({ id, title }) => ({ id: "web-" + id, title })),
    })),
];
export function guideSource(path: string) {
    return path.replace(/^\/desktop\/web-/, "/browser/");
}

export const desktopGuideOrigin = "veriq://guide";
export const desktopGuidePages = desktopCatalog.flatMap((group) => group.pages);

const html = "text/html; charset=utf-8";
export const desktopGuideAssets: ReadonlyMap<string, string> = new Map([
    ["/guide.css", "text/css; charset=utf-8"],
    ["/guide.js", "text/javascript; charset=utf-8"],
    ["/index.js", "text/javascript; charset=utf-8"],
    ["/desktop/catalog.json", "application/json; charset=utf-8"],
    ["/desktop/index.html", html],
    ...desktopGuidePages.map(({ id }): [string, string] => [`/desktop/${id}.html`, html]),
]);

/**
 * Only the packaged catalog, enrolled articles and their static assets can use the guide origin.
 */
export function desktopGuideAssetType(url: URL, method: string): string | undefined {
    if (method !== "GET" || url.protocol !== "veriq:" || url.host !== "guide" || url.username || url.password)
        return undefined;
    const type = desktopGuideAssets.get(url.pathname);
    if (!type || (url.search && type !== html)) return undefined;
    const seen = new Set<string>();
    for (const [name, value] of url.searchParams) {
        if (seen.has(name)) return undefined;
        seen.add(name);
        if (name === "lang" && (value === "en" || value === "zh")) continue;
        if (name === "theme" && (value === "light" || value === "dark")) continue;
        if (
            name === "page" &&
            url.pathname === "/desktop/index.html" &&
            desktopGuidePages.some(({ id }) => id === value)
        )
            continue;
        return undefined;
    }
    return type;
}
