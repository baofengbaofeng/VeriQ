import { defineConfig } from "vite";
import { desktopValidators } from "./desktop-validators.mjs";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

/**
 * The desktop shared package emits the Monaco worker and styles together into a local asset directory, and
 * React and the state library stay workspace singletons to prevent hook identity splitting; the build injects
 * no service address and treats no remote script as a runtime dependency.
 */
export default defineConfig({
    plugins: [desktopValidators(), react()],
    base: "./",
    build: {
        outDir: "dist-desktop",
        emptyOutDir: false,
        commonjsOptions: { include: [/node_modules/, /validators\.cjs$/] },
        lib: { entry: resolve("src/desktop.ts"), formats: ["es"], fileName: () => "index.js" },
        rollupOptions: {
            external: ["react", "react/jsx-runtime", "react-dom", "@tanstack/react-query", "i18next", "react-i18next"],
        },
        minify: true,
    },
});
