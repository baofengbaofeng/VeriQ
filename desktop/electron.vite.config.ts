import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { guideAssets } from "./guide-assets";

const require = createRequire(import.meta.url);

/**
 * The desktop build treats the Agent and main as separate entries and keeps native Node dependencies; workspace
 * source is compiled directly into the host artifact to remove development tsx aliases. The two isolated preloads are
 * each bundled as an independent CommonJS file to satisfy the sandbox's limited loader requirements.
 */
export default defineConfig(({ mode }) => {
    const source = mode === "source-workbench";
    return {
        main: {
            define: {
                __VERIQ_SOURCE_WORKBENCH__: JSON.stringify(source),
                __VERIQ_TYPOGRAPHY_CSS__: JSON.stringify(
                    readFileSync(require.resolve("@veriq/ui/typography.css"), "utf8"),
                ),
            },
            build: {
                ...(source ? { outDir: resolve("out-source/main") } : {}),
                externalizeDeps: {
                    exclude: [
                        "@electron/fuses",
                        "@veriq/contracts",
                        "@veriq/compiler",
                        "@veriq/runner-sdk",
                        "@veriq/runtime",
                        "@veriq/ui",
                    ],
                },
                rollupOptions: {
                    input: {
                        index: resolve("src/main/index.ts"),
                        agent: require.resolve("@veriq/runtime/entries/agent"),
                        "local-table-worker": resolve("src/main/local/local-table-worker.ts"),
                        cli: require.resolve("@veriq/runtime/entries/cli"),
                    },
                    output: { entryFileNames: "[name].js", chunkFileNames: "[name]-[hash].js" },
                },
            },
        },
        preload: {
            build: {
                ...(source ? { outDir: resolve("out-source/preload") } : {}),
                externalizeDeps: false,
                rollupOptions: {
                    input: {
                        index: resolve("src/preload/index.ts"),
                        recording: resolve("src/preload/recording.ts"),
                    },
                    output: { format: "cjs", entryFileNames: "[name].cjs" },
                },
            },
        },
        renderer: {
            root: resolve("src/renderer"),
            plugins: [react(), guideAssets()],
            base: "./",
            build: {
                ...(source ? { outDir: resolve("out-source/renderer") } : {}),
                rollupOptions: { input: resolve("src/renderer/index.html") },
            },
        },
    };
});
