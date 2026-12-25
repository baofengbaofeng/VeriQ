import { buildSync, transformSync } from "esbuild";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

// Classic scripts work in an opaque sandbox without granting same-origin access to the document.
export function attachmentAssets(): Plugin {
    const root = dirname(fileURLToPath(import.meta.url));
    const require = createRequire(import.meta.url);
    const cache = new Map<string, Uint8Array>();
    const entries = ["office", "pdf"];
    function compile(name: string) {
        let bytes = cache.get(name);
        if (!bytes) {
            const pdf = name === "pdf";
            const result = buildSync({
                absWorkingDir: root,
                entryPoints: ["src/components/attachments/" + name + "-frame.ts"],
                write: false,
                bundle: true,
                minify: true,
                format: "iife",
                target: ["es2022", "safari17"],
                define: {
                    "process.env.NODE_ENV": '"production"',
                    "import.meta.url": "location.href",
                    [pdf ? "PDF_WORKER" : "OFFICE_WORKER"]: JSON.stringify(
                        transformSync(
                            readFileSync(
                                require.resolve(
                                    pdf
                                        ? "pdfjs-dist/legacy/build/pdf.worker.min.mjs"
                                        : "@p10node/office-engine/worker",
                                ),
                                "utf8",
                            ),
                            {
                                format: "iife",
                                minify: true,
                                target: "es2022",
                                define: { "import.meta.url": "location.href" },
                            },
                        ).code,
                    ),
                },
            });
            const [output] = result.outputFiles;
            if (!output) throw new Error(`Missing preview bundle for ${name}`);
            bytes = output.contents;
            cache.set(name, bytes);
        }
        return bytes;
    }
    return {
        name: "veriq-attachment-assets",
        configureServer(server) {
            server.watcher.on("change", (path) => {
                if (path.endsWith("-frame.ts")) cache.clear();
            });
            server.middlewares.use((req, res, next) => {
                const name = entries.find((key) => req.url === "/assets/veriq-" + key + "-frame.js");
                if (!name) return next();
                res.setHeader("Content-Type", "application/javascript");
                res.setHeader("Cache-Control", "no-store");
                res.end(compile(name));
            });
        },
        generateBundle() {
            const office = dirname(require.resolve("@p10node/office-engine/worker"));
            const pdf = dirname(require.resolve("pdfjs-dist/build/pdf.worker.min.mjs"));
            this.emitFile({
                type: "asset",
                fileName: "assets/veriq-preview-licenses.txt",
                source: [
                    readFileSync(office + "/../LICENSE", "utf8"),
                    readFileSync(office + "/THIRD_PARTY_LICENSES.txt", "utf8"),
                    readFileSync(pdf + "/../LICENSE", "utf8"),
                ].join("\n\n"),
            });
            for (const name of entries)
                this.emitFile({ type: "asset", fileName: "assets/veriq-" + name + "-frame.js", source: compile(name) });
        },
    };
}
