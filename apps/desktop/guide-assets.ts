import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { desktopGuideAssets, desktopCatalog, guideSource } from "./src/shared/help-guides";

/**
 * Place offline help in the renderer output that the installer already includes in app.asar.
 */
export function guideAssets(): Plugin {
    const root = new URL("../../guides/", import.meta.url);
    return {
        name: "veriq-desktop-guide-assets",
        async generateBundle() {
            await Promise.all(
                Array.from(desktopGuideAssets.keys(), async (path) => {
                    const relative = path.slice(1);
                    this.emitFile({
                        type: "asset",
                        fileName: `guides/${relative}`,
                        source:
                            path === "/desktop/catalog.json"
                                ? JSON.stringify(desktopCatalog)
                                : await readFile(fileURLToPath(new URL(guideSource(path).slice(1), root))),
                    });
                }),
            );
        },
    };
}
