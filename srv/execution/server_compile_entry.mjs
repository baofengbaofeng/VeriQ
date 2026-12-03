/**
 * The server compilation entry reads only the frozen snapshot and approved release in an isolated
 * working directory; the same compiler generates validation artifacts and the case entry.
 * This process does not read control-service configuration, provide external connections or a way to
 * run cases, and writes errors only as structured static-analysis diagnostics.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonicalBytes } from "@veriq/contracts";
import * as compiler from "./engine/compiler/src/index.ts";

const release = JSON.parse(await readFile("release.json", "utf8"));
const snapshot = JSON.parse(await readFile("snapshot.json", "utf8"));
const files = Object.fromEntries(
    await Promise.all(
        release.files
            .filter(({ path }) => path.startsWith("vendor/"))
            .map(async ({ path }) => [path, await readFile(path)]),
    ),
);
const distribution = {
    engineVersion: release.engineVersion,
    runnerSdkVersion: release.runnerSdkVersion,
    dependencies: release.dependencies,
    packageJson: await readFile("package.json"),
    packageLock: await readFile("package-lock.json"),
    files,
};

const diagnostics =
    typeof compiler.safeDiagnostics === "function" ? compiler.safeDiagnostics(compiler.analyze(snapshot).issues) : [];
if (diagnostics.length) {
    await writeFile("diagnostics.json", canonicalBytes(diagnostics), { mode: 0o600 });
} else {
    const compiled = compiler.compileFiles(snapshot, distribution, { connected: process.argv[2] === "--connected" });
    for (const [path, bytes] of Object.entries(compiled.files)) {
        // Before compiler-listed paths enter the filesystem, still check the relative member format
        // so a bad descriptor cannot escape this task's private output directory.
        if (path.split("/").some((part) => !/^[A-Za-z0-9_.-]+$/u.test(part) || part === "." || part === "..")) {
            throw new Error("UNSAFE_COMPILER_PATH");
        }
        const target = join("compiled", path);
        await mkdir(dirname(target), { mode: 0o700, recursive: true });
        await writeFile(target, bytes, { mode: 0o600, flag: "wx" });
    }
    await writeFile("compiled/bundle.json", canonicalBytes(compiled.bundle), { mode: 0o600, flag: "wx" });
}
