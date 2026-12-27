/**
 * Select source paths once for the width checker and comment audit.
 * Unknown comment grammars remain visible to both callers. Only the ratio calculation may exempt generated contracts.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

export const TYPESCRIPT_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
export const TREE_SITTER_FILE_EXTENSIONS = new Set([".css", ".java", ".html"]);
export const RANGED_FILE_LANGUAGES = {
    ...Object.fromEntries([...TREE_SITTER_FILE_EXTENSIONS].map((suffix) => [suffix, suffix.slice(1)])),
    ".rs": "rust",
    ".ps1": "powershell",
    ".sql": "sql",
};
export const SOURCE_EXTENSIONS = new Set([
    ...TYPESCRIPT_EXTENSIONS,
    ...Object.keys(RANGED_FILE_LANGUAGES),
    ".c",
    ".h",
    ".cc",
    ".hh",
    ".cxx",
    ".hxx",
    ".cpp",
    ".hpp",
    ".m",
    ".mm",
    ".sh",
    ".bash",
    ".zsh",
    ".scss",
    ".less",
    ".swift",
    ".go",
    ".nsh",
    ".nsi",
    ".tpl",
    ".cmake",
]);
export const SOURCE_NAMES = new Set(["Makefile", "CMakeLists.txt", "Dockerfile"]);
export const SOURCE_PATHS = new Set([
    "deploy/recovery/veriq-recovery",
    "deploy/linux/veriq-agent-delegated",
    "deploy/linux/isolation/build-image",
]);
export const GENERATED = new Set([
    "apps/desktop/src/shared/operations.generated.ts",
    "apps/web/src/generated/control-client.ts",
    "crates/contracts/worker/src/engine.rs",
    "crates/server/control/src/protocol.rs",
    "crates/server/control/src/routes.rs",
    "packages/contracts/src/api.generated.ts",
    "packages/contracts/src/generated/control-v1.ts",
    "packages/contracts/src/types.generated.ts",
    "packages/runner-worker/src/engine.generated.ts",
]);

// A shell suffix is insufficient evidence of a supported dialect. Match the entire first line, including arguments.
function adapter(root, path, suffix) {
    if (TYPESCRIPT_EXTENSIONS.has(suffix)) return { language: "typescript", unsupportedReason: null };
    if (Object.hasOwn(RANGED_FILE_LANGUAGES, suffix)) {
        return { language: RANGED_FILE_LANGUAGES[suffix], unsupportedReason: null };
    }
    const name = posix.basename(path);
    if (name === "Dockerfile.dockerignore") return { language: "dockerignore", unsupportedReason: null };
    if (name === "Dockerfile" || name.startsWith("Dockerfile.")) {
        return { language: "dockerfile", unsupportedReason: null };
    }
    if (suffix === ".sh" || SOURCE_PATHS.has(path)) {
        const first = readFileSync(join(root, path), "utf8").split("\n", 1)[0].replace(/\r$/, "");
        return {
            language: "shell",
            unsupportedReason:
                first === "#!/usr/bin/env bash" || first === "#!/bin/sh"
                    ? null
                    : "Unsupported shell shebang: expected #!/usr/bin/env bash or #!/bin/sh",
        };
    }
    return {
        language: suffix.slice(1) || posix.basename(path),
        unsupportedReason: "No trusted syntax/comment adapter for this source language",
    };
}

/**
 * Enumerate Git's tracked files and non-ignored additions without splitting paths containing whitespace or newlines.
 * Reject undecodable filenames so a replacement character cannot select a different file. Deleted index entries and
 * submodule directories have no source bytes in this tree.
 */
export function inventory(root) {
    const paths = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
        cwd: root,
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
    });
    const names = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(paths).split("\0");
    const entries = [];
    for (const path of [...new Set(names)].sort()) {
        const name = posix.basename(path);
        const suffix = posix.extname(path);
        if (
            !SOURCE_EXTENSIONS.has(suffix) &&
            !SOURCE_NAMES.has(name) &&
            !name.startsWith("Dockerfile.") &&
            !SOURCE_PATHS.has(path)
        ) {
            continue;
        }
        // These trees contain copies maintained by their upstream projects.
        // Keep application adapters and distribution tooling in both audits.
        if (path.startsWith("third_party/") || path.startsWith("apps/web/vendor/")) continue;
        if (!statSync(join(root, path), { throwIfNoEntry: false })?.isFile()) continue;
        entries.push({ path, generated: GENERATED.has(path), ...adapter(root, path, suffix) });
    }
    return entries;
}
