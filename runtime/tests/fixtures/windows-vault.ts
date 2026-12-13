/**
 * The Windows vault fixture executes only the formal or isolated test helper for this run, while the other small
 * members provide full inventory capability without posing as a runnable release; the directory uses a real
 * canonical path to avoid short-name aliases in the temp directory, and all synthetic credentials and files are
 * owned by the current test and cleaned up separately.
 */
import { requirePresent } from "@veriq/contracts/required";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { loadRuntimeDistribution } from "../../src/distribution/runtime.ts";

/**
 * The fixture computes a real byte digest per member before invoking the formal distribution parser, and must not
 * bypass capability binding through a handmade object or a program path read from configuration; the helper may
 * be omitted to check the explicit rejection of an old inventory, and the native addon uses a real build artifact
 * but is not loaded automatically by the ordinary Node resolution process.
 */
export async function windowsVaultDistribution(helper?: Uint8Array) {
    const container = await realpath(await mkdtemp(join(tmpdir(), "veriq vault 中文 ")));
    const root = join(container, "distribution");
    const names = [
        "roles/agent/veriq_agent.exe",
        "roles/runner/veriq_runner.exe",
        "roles/cli/veriq_cli.exe",
        "native/veriq_runner.exe",
        "native/veriq_native.node",
        "entry/agent.js",
        "entry/cli.js",
        "execution/worker.mjs",
        "execution/provider.mjs",
        "execution/compile-entry.mjs",
        "execution/controlled-command.mjs",
        "execution/controlled-child.mjs",
        "execution/controlled-child-protocol.mjs",
        "execution/controlled-child-preload.mjs",
        "execution/archive.mjs",
        "npm/bin/npm-cli.js",
        "node_modules/tsx/dist/loader.mjs",
        "browser/chrome-win64/chrome.exe",
        "engines/1.0.3-t20/inventory.json",
    ];
    if (helper) names.push("native/vault/veriq_agent.exe");
    try {
        await mkdir(root);
        const addon = await readFile(new URL("../../build/Release/veriq_native.node", import.meta.url));
        const files = [];
        for (const path of names) {
            const bytes =
                path === "native/vault/veriq_agent.exe"
                    ? requirePresent(helper)
                    : path === "native/veriq_native.node"
                      ? addon
                      : Buffer.from(path);
            await mkdir(dirname(join(root, path)), { recursive: true });
            await writeFile(join(root, path), bytes);
            files.push({
                path,
                sizeBytes: bytes.length,
                sha256: createHash("sha256").update(bytes).digest("hex"),
            });
        }
        await writeFile(
            join(root, "runtime-manifest.json"),
            JSON.stringify({
                schemaVersion: 1,
                productVersion: "1.0.0-dev.t20",
                nodeVersion: process.versions.node,
                platform: "win32",
                arch: process.arch,
                engineVersion: "1.0.3-t20",
                files,
            }),
        );
        return {
            root: container,
            distribution: await loadRuntimeDistribution(root),
            cleanup: () => rm(container, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
        };
    } catch (error) {
        await rm(container, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        throw error;
    }
}
