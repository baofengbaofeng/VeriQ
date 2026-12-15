// Compile only the DOM observer and session policy. Neither bundle needs Electron or a renderer.
import { build } from "vite";
import { resolve } from "node:path";
import { writeFile } from "node:fs/promises";

export async function recorderBundles() {
    const root = resolve(import.meta.dirname, "..");
    const bundle = async (entry, format) => {
        const result = await build({
            root,
            configFile: false,
            publicDir: false,
            logLevel: "error",
            build: {
                target: "es2023",
                write: false,
                minify: false,
                lib: { entry: resolve(root, entry), name: "recording", formats: [format] },
                rollupOptions: { external: [/^node:/], output: { inlineDynamicImports: true } },
            },
        });
        const [chunk, ...extra] = result[0].output;
        if (extra.length || chunk.type !== "chunk" || chunk.imports.some((key) => !key.startsWith("node:")))
            throw Error("Unexpected recording dependency");
        return chunk.code;
    };
    const observer = await bundle("src/preload/observe-recording.ts", "iife");
    const policy = await bundle("src/main/recording/recording-session.ts", "es");
    return { observer, policy };
}
if (import.meta.main) {
    const { observer, policy } = await recorderBundles();
    await writeFile(resolve(process.argv[2], "policy.mjs"), policy);
    await writeFile(resolve(process.argv[2], "observer.js"), observer);
}
