import { dirname, join, relative, isAbsolute } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Execution paths come from the trusted host or a fully verified installation manifest, and neither a signed business
 * bundle nor the renderer can choose these entries; the Agent and Runner use independent role files, and npm and the
 * compile loader accept only actual JavaScript paths.
 */
export interface ExecutionPaths {
    runnerExecutable: string;
    guardianExecutable: string;
    npmCli: string;
    tsx: string;
    workerEntry: string;
    providerEntry: string;
    compileEntry: string;
}

/**
 * The development entry keeps the existing relationship between the current Node and the native supervisor, but
 * resolves the npm symlink to the actual CLI JavaScript; installation mode must explicitly pass verified paths and
 * should not call this development fallback to find global tools.
 */
export function developmentExecutionPaths(): ExecutionPaths {
    return {
        runnerExecutable: process.execPath,
        guardianExecutable: fileURLToPath(new URL("../../build/veriq_runner", import.meta.url)),
        npmCli: realpathSync(
            join(dirname(process.execPath), process.platform === "win32" ? "node_modules/npm/bin/npm-cli.js" : "npm"),
        ),
        tsx: fileURLToPath(import.meta.resolve("tsx")),
        workerEntry: fileURLToPath(new URL("worker.mjs", import.meta.url)),
        providerEntry: fileURLToPath(new URL("provider.mjs", import.meta.url)),
        compileEntry: fileURLToPath(new URL("compile-entry.mjs", import.meta.url)),
    };
}

/**
 * Local path ownership uses the current platform's relative and absolute path checks, forbidding a fixed slash prefix
 * from misjudging Windows drive letters or adjacent same-prefix directories; this lexical check does not replace
 * symbolic-link and actual-handle verification before opening files.
 */
export function containedPath(root: string, path: string): boolean {
    const child = relative(root, path);
    return (
        !!child &&
        child !== ".." &&
        !child.startsWith(".." + (process.platform === "win32" ? "\\" : "/")) &&
        !isAbsolute(child)
    );
}
