import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { guideAssets } from "./guide-assets";
import { traceViewerAssets } from "../web/trace-viewer-assets";

export default defineConfig({
    root: resolve("src/renderer"),
    plugins: [
        react(),
        guideAssets(),
        traceViewerAssets({ native: true }),
        {
            name: "veriq-native-host",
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
