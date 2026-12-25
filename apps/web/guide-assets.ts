import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import type { Connect, Plugin } from "vite";
import catalog from "../../guides/browser/catalog.json";

const root = fileURLToPath(new URL("../../guides/", import.meta.url));
const articles = catalog.flatMap((group) => group.pages.map((page) => page.id));
const artwork = new Map([
    ["veriq-logo.svg", new URL("../../assets/branding/veriq-logo.svg", import.meta.url)],
    ["admin-icons.svg", new URL("./src/styles/admin-icons.svg", import.meta.url)],
]);
const assets = new Map([
    ["index.html", "text/html; charset=utf-8"],
    ["guide.css", "text/css; charset=utf-8"],
    ["guide.js", "text/javascript; charset=utf-8"],
    ["index.js", "text/javascript; charset=utf-8"],
    ["browser/catalog.json", "application/json; charset=utf-8"],
    ...Array.from(artwork.keys(), (file): [string, string] => [file, "image/svg+xml"]),
    ...articles.map((id): [string, string] => [`browser/${id}.html`, "text/html; charset=utf-8"]),
]);

function guideSource(file: string) {
    return artwork.get(file) ?? resolve(root, file);
}

function serveGuides(middlewares: Connect.Server, sourcePath: (file: string) => string | URL) {
    middlewares.use("/guides", (request, response, next) => {
        const file = request.url?.split("?", 1)[0]?.slice(1);
        const type = file ? assets.get(file) : undefined;
        if (!file || !type) {
            response.statusCode = 404;
            response.end();
            return;
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
            response.statusCode = 405;
            response.setHeader("Allow", "GET, HEAD");
            response.end();
            return;
        }
        void readFile(sourcePath(file))
            .then((source) => {
                response.setHeader("Content-Type", type);
                response.setHeader("Content-Length", source.byteLength);
                response.setHeader("Cache-Control", "no-cache");
                response.end(request.method === "HEAD" ? undefined : source);
            })
            .catch(next);
    });
}

/**
 * Publish the same catalog and independent HTML articles in development and in the Vite release.
 */
export function guideAssets(): Plugin {
    return {
        name: "veriq-guide-assets",
        configureServer({ middlewares }) {
            serveGuides(middlewares, guideSource);
        },
        configurePreviewServer({ middlewares, config }) {
            serveGuides(middlewares, (file) => resolve(config.root, config.build.outDir, "guides", file));
        },
        async generateBundle() {
            await Promise.all(
                Array.from(assets.keys(), async (file) => {
                    this.emitFile({
                        type: "asset",
                        fileName: `guides/${file}`,
                        source: await readFile(guideSource(file)),
                    });
                }),
            );
        },
    };
}
