import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

export function traceViewerTypography(): string {
    const require = createRequire(import.meta.url);
    const typography = readFileSync(require.resolve("@veriq/ui/typography.css"), "utf8");
    const fontRules = readFileSync(new URL("./src/styles/fonts/outfit.css", import.meta.url), "utf8");
    // Both isolated viewer origins use the application's local font files without reaching back to the parent.
    const fonts = fontRules.replace(/url\("\.\/(outfit-[a-z-]+\.woff2)"\)/g, (_source, file: string) => {
        const font = readFileSync(new URL(`./src/styles/fonts/${file}`, import.meta.url)).toString("base64");
        return `url("data:font/woff2;base64,${font}")`;
    });
    return `${fonts}\n${typography}`;
}
