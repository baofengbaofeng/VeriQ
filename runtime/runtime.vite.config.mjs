import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

/**
 * Configuration always derives the source root from its own bound location; the Vite working directory only supplies
 * the host command context and cannot substitute for source selection. Regular packages stay external dependencies,
 * while the VeriQ workspace is handed to Vite's native resolution and Rollup bundling, which record the real inputs.
 */
const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
const traceName = ".veriq-entry-trace.json";

/**
 * The private observation records the actual Rollup output roles and physical inputs; it acts as neither a release
 * receipt nor an inference of the target Node resolution result. The producer independently verifies all paths,
 * source bindings, and written files, and any external source fails the build directly.
 */
function observation() {
    return {
        name: "veriq-entry-input-observation",
        // An explicit post-order hook waits for Vite to finish rewriting preload markers, then declares the pre-write
        // bytes; the producer still performs the independent digest verification after the files are written.
        generateBundle: {
            order: "post",
            handler(_options, bundle) {
                const sources = new Set();
                for (const id of this.getModuleIds()) {
                    if (id.startsWith("\0")) continue;
                    const info = this.getModuleInfo(id);
                    if (info?.isExternal) continue;
                    if (!isAbsolute(id)) this.error("Non-physical entry input");
                    const path = relative(sourceRoot, id).split("\\").join("/");
                    if (
                        !path ||
                        path.startsWith("../") ||
                        isAbsolute(path) ||
                        path.includes("?") ||
                        /^(?:desktop|web)\//.test(path) ||
                        path.split("/").includes("node_modules")
                    )
                        this.error("Unbound entry input");
                    sources.add(path);
                }
                const outputs = Object.values(bundle).map((output) => {
                    const bytes = Buffer.from(output.type === "asset" ? output.source : output.code);
                    return {
                        path: output.fileName,
                        kind: output.type === "asset" ? "asset" : output.isEntry ? "entry" : "chunk",
                        sizeBytes: bytes.length,
                        sha256: createHash("sha256").update(bytes).digest("hex"),
                    };
                });
                const bytes = JSON.stringify({
                    sources: [...sources].sort(),
                    outputs: outputs.sort((a, b) => a.path.localeCompare(b.path)),
                });
                if (Buffer.byteLength(bytes) > 4 * 1024 ** 2) this.error("Entry observation limit exceeded");
                this.emitFile({ type: "asset", fileName: traceName, source: bytes });
            },
        },
    };
}

/**
 * The two Node entries explicitly exclude the Electron main process and the UI, fix the entry names, and preserve
 * shared chunks and genuinely generated assets; public directory copying, config caching, and implicit dependency
 * scanning are disabled so unbound files cannot mix into the standalone build directory.
 */
export default {
    root: sourceRoot,
    publicDir: false,
    cacheDir: false,
    plugins: [observation()],
    // Server consumers must still explicitly bundle the VeriQ workspace so default externalization cannot bypass real
    // source tracking; other packages keep the external dependency policy below.
    ssr: { noExternal: /^@veriq\// },
    build: {
        // This selects only the Node build pipeline and preserves the source fallback semantics of module URLs; data
        // assets and the internal observation still need to be written and undergo independent integrity verification.
        ssr: true,
        emitAssets: true,
        target: "node24",
        minify: false,
        sourcemap: false,
        emptyOutDir: false,
        copyPublicDir: false,
        rollupOptions: {
            input: {
                agent: resolve(sourceRoot, "runtime/src/agent/desktop-entry.ts"),
                cli: resolve(sourceRoot, "runtime/src/cli.ts"),
            },
            external: (id) => !id.startsWith(".") && !isAbsolute(id) && !id.startsWith("@veriq/"),
            output: {
                format: "es",
                entryFileNames: "[name].js",
                chunkFileNames: "chunks/[name]-[hash].js",
                assetFileNames: "assets/[name]-[hash][extname]",
            },
        },
    },
};
