import { globSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, sep } from "node:path";
import { traceViewerPreferencesScript } from "@veriq/ui/trace-viewer";
import type { Plugin } from "vite";
import { traceViewerTypography } from "./trace-viewer-typography";

const directory = "trace-viewer";
const entryPolicy = [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' blob:",
    "frame-src 'self' data:",
    "frame-ancestors 'self'",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
].join("; ");
const mediaTypes: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".ttf": "font/ttf",
    ".webmanifest": "application/manifest+json",
};

function replaceOnce(contents: string, original: string, updated: string): string {
    const position = contents.indexOf(original);
    if (position === -1 || contents.indexOf(original, position + original.length) !== -1)
        throw new Error("Playwright Trace Viewer format changed. Review the embedded viewer restrictions.");
    return contents.slice(0, position) + updated + contents.slice(position + original.length);
}

function reportViewerFiles() {
    const manifest = createRequire(import.meta.url).resolve("playwright-core/package.json");
    if (JSON.parse(readFileSync(manifest, "utf8")).version.split(".")[0] !== "1")
        throw new Error("Review the embedded viewer restrictions when upgrading Playwright.");
    const source = join(dirname(manifest), "lib", "vite", "traceViewer");
    const files = new Map<string, string | Buffer>();
    for (const candidate of globSync("**/*", { cwd: source })) {
        const path = candidate.split(sep).join("/");
        if (path.startsWith("uiMode.") || !Object.hasOwn(mediaTypes, extname(path))) continue;
        const full = join(source, candidate);
        if (statSync(full).isFile()) files.set(path, readFileSync(full));
    }

    function requiredAsset(path: string): string {
        const file = files.get(path);
        if (file === undefined) throw new Error(`Missing Playwright Trace Viewer asset: ${path}`);
        return file.toString();
    }

    const html = requiredAsset("index.html");
    // Web trace bytes arrive from the authorized parent. The upstream local-file fallback is not needed here.
    files.set(
        "index.html",
        replaceOnce(
            html,
            '<div id="root"></div>',
            '<div id="root"></div>\n    <script src="./veriq-preferences.js"></script>',
        ).replace(/\s*<script>[\s\S]*?<\/script>/, ""),
    );
    const entry = /src="\.\/(index\.[\w-]+\.js)"/.exec(html)?.[1];
    if (!entry) throw new Error("Playwright Trace Viewer entry is missing.");
    let application = requiredAsset(entry);
    application = replaceOnce(
        application,
        "let e=new URLSearchParams(window.location.search);",
        "window.history.replaceState(null,``,window.location.pathname);let e=new URLSearchParams();",
    );
    application = replaceOnce(
        application,
        "let{method:t,params:n}=e.data;if(t!==`load`",
        "if(window.parent===window||e.source!==window.parent||e.origin!==location.origin)return;" +
            "let{method:t,params:n}=e.data??{};if(t!==`load`",
    );
    files.set(entry, application);

    let worker = requiredAsset("sw.bundle.js");
    worker = replaceOnce(
        worker,
        "if(!r)throw Error(`trace parameter is missing`)",
        `if(!r?.startsWith(\`blob:\${self.location.origin}/\`))` +
            `throw Error(\`Expected an in-memory trace from the report\`)`,
    );
    worker = replaceOnce(
        worker,
        "if(i&&!r?.startsWith(`/file/`)){if(r?.startsWith(`/snapshot/`))",
        "if(i&&!r?.startsWith(`/file/`)){if(!r)return new Response(null,{status:404});if(r.startsWith(`/snapshot/`))",
    );
    worker = replaceOnce(
        worker,
        "'; object-src 'none'`",
        "'; object-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'`",
    );
    worker = replaceOnce(
        worker,
        "if(!t)return;let r=new Headers;return r.set(`Content-Disposition`",
        "let r=new Headers({'X-Content-Type-Options':'nosniff'," +
            "'Content-Security-Policy':\"sandbox; default-src 'none'\"});if(!t)return r;" +
            "return r.set(`Content-Disposition`",
    );
    files.set("sw.bundle.js", worker);
    files.set(
        "veriq-preferences.js",
        traceViewerPreferencesScript({ language: "en", theme: "light" }, traceViewerTypography()),
    );
    return files;
}

/**
 * Ship the pinned upstream viewer under a dedicated service-worker scope.
 */
export function traceViewerAssets(options: { native?: boolean } = {}): Plugin {
    const files = reportViewerFiles();
    return {
        name: "veriq-trace-viewer",
        configureServer(server) {
            if (options.native) return;
            server.middlewares.use(`/${directory}/`, (request, response) => {
                const path = (request.url ?? "").split("?", 1)[0]?.replace(/^\//, "") ?? "";
                const file = files.get(path);
                if (file === undefined) {
                    response.statusCode = 404;
                    return response.end();
                }
                if (request.method !== "GET" && request.method !== "HEAD") {
                    response.statusCode = 405;
                    return response.end();
                }
                response.setHeader("Content-Type", mediaTypes[extname(path)] ?? "application/octet-stream");
                response.setHeader("X-Content-Type-Options", "nosniff");
                response.setHeader("Referrer-Policy", "no-referrer");
                if (path.endsWith(".html")) response.setHeader("Content-Security-Policy", entryPolicy);
                response.end(request.method === "HEAD" ? undefined : file);
            });
        },
        generateBundle() {
            for (const [name, source] of files)
                this.emitFile({
                    type: "asset",
                    // The native viewer has its own HTTP origin. Keep its templates
                    // out of Tauri's application HTML and IPC initialization.
                    fileName: options.native ? `native-viewer/${name}.bin` : `${directory}/${name}`,
                    source,
                });
        },
    };
}
