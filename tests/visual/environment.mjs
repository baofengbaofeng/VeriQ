import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";

export const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fingerprint = async (path) => hash(await readFile(path));
const command = (file, args) => execFileSync(file, args, { encoding: "utf8", timeout: 30000 }).trim();

export function chromiumOptions(platform, override) {
    if (platform !== "darwin" && platform !== "linux") throw Error(`Unsupported visual test platform: ${platform}`);
    if (override) return { executablePath: override };
    // On macOS use the shell installed for the pinned Playwright release.
    return platform === "linux" ? { executablePath: "/usr/bin/chromium" } : {};
}

async function linux() {
    const system = (await readFile("/etc/os-release", "utf8")).match(/^PRETTY_NAME=(.+)$/m)?.[1];
    if (!system) throw Error("Missing Linux PRETTY_NAME");
    const font = (pattern) => fingerprint(command("fc-match", ["-f", "%{file}", pattern]));
    return {
        system,
        fonts: {
            cjk: await font("sans-serif:lang=zh-cn"),
            latin: await font("sans-serif:lang=en"),
            mono: await font("monospace"),
        },
    };
}

async function macOS() {
    // A system font can reside in a versioned asset directory. Ask CoreText for the enabled
    // files and fingerprint their bytes, without publishing machine-specific paths.
    const resolveFonts = `
        ObjC.import("AppKit");
        ObjC.import("CoreText");
        function fontPath(name) {
            const font = name ? $.NSFont.fontWithNameSize($(name), 12) : $.NSFont.systemFontOfSize(12);
            if (name && ObjC.unwrap(font.fontName) !== name) throw Error("Missing font " + name);
            return ObjC.unwrap($.CTFontCopyAttribute(font, $.kCTFontURLAttribute).path);
        }
        JSON.stringify({ cjk: fontPath("PingFangSC-Regular"), latin: fontPath("Helvetica"),
            mono: fontPath("Menlo-Regular"), system: fontPath(), arial: fontPath("ArialMT") });
    `;
    const paths = JSON.parse(command("/usr/bin/osascript", ["-l", "JavaScript", "-e", resolveFonts]));
    const fonts = {};
    for (const [key, path] of Object.entries(paths)) fonts[key] = await fingerprint(path);
    const version = (part) => command("/usr/bin/sw_vers", [part]);
    return {
        system: `${version("-productName")} ${version("-productVersion")} (${version("-buildVersion")})`,
        fonts,
    };
}

export async function visualEnvironment(root) {
    const platform = process.platform;
    const options = chromiumOptions(platform, process.env.VERIQ_TEST_BROWSER);
    const { system, fonts } = platform === "linux" ? await linux() : await macOS();
    return {
        options,
        environment: {
            platform,
            system,
            kernel: release(),
            architecture: process.arch,
            fonts: { ...fonts, outfit: await fingerprint(join(root, "web/src/styles/fonts/outfit-latin.woff2")) },
        },
    };
}
