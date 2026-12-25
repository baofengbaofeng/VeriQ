import { attachmentAssets } from "../web/attachment-assets";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { guideAssets } from "./guide-assets";
import { traceViewerAssets } from "../web/trace-viewer-assets";

export default defineConfig({
    root: resolve("src/renderer"),
    plugins: [
        attachmentAssets(),
        react(),
        guideAssets(),
        traceViewerAssets({ native: true }),
        {
            name: "veriq-native-host",
            // Only the shared desktop build replaces Ajv with standalone validators.
            // A second runtime import from the renderer would fail before React mounts.
            moduleParsed({ id }) {
                if (id.endsWith("/packages/contracts/src/validators.ts")) {
                    this.error("Desktop renderer must use the precompiled validators from @veriq/web/adapters.");
                }
            },
            transformIndexHtml: {
                order: "pre",
                handler: (html) => html.replace('src="/src.tsx"', 'src="/ipc/tauri.ts"'),
            },
        },
    ],
    base: "./",
    build: {
        outDir: resolve("out/tauri"),
        emptyOutDir: true,
        target: ["es2022", "safari17"],
    },
});
