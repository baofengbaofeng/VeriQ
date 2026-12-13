/**
 * Vault tests use their own temporary distribution directory and really compute a digest per member; only the
 * helper under test is executed, and the remaining small files merely satisfy the existing inventory parsing
 * contract; these fixtures do not pose as full Node, browser, or installation distribution acceptance.
 */
import { requirePresent } from "@veriq/contracts/required";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadRuntimeDistribution } from "../../src/distribution/runtime.ts";

/**
 * Constructing the fixture first creates all fixed members, then computes the real inventory and invokes the
 * formal parser, so helper capability is not hand-forged by the test object; an old inventory without a helper
 * member can still be parsed, and only requests for execution capability are explicitly rejected without searching
 * global paths.
 */
export async function vaultDistribution(helper?: Uint8Array) {
    const root = await mkdtemp(join(tmpdir(), "veriq vault 中文 "));
    const names = [
        "roles/agent/veriq_agent",
        "roles/runner/veriq_runner",
        "roles/cli/veriq_cli",
        "native/veriq_runner",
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
        "browser/chrome-linux64/chrome",
        "engines/1.0.3-t20/inventory.json",
    ];
    if (helper) names.push("native/vault/veriq_agent");
    try {
        const files = [];
        for (const path of names) {
            const bytes = path === "native/vault/veriq_agent" ? requirePresent(helper) : Buffer.from(path);
            await mkdir(dirname(join(root, path)), { recursive: true });
            await writeFile(join(root, path), bytes, { mode: 0o600 });
            files.push({
                path,
                sizeBytes: bytes.length,
                sha256: createHash("sha256").update(bytes).digest("hex"),
            });
        }
        if (helper) await chmod(join(root, "native/vault/veriq_agent"), 0o700);
        await writeFile(
            join(root, "runtime-manifest.json"),
            JSON.stringify({
                schemaVersion: 1,
                productVersion: "1.0.0-dev.t20",
                nodeVersion: process.versions.node,
                platform: "linux",
                arch: process.arch,
                engineVersion: "1.0.3-t20",
                files,
            }),
        );
        return {
            root,
            distribution: await loadRuntimeDistribution(root),
            cleanup: () => rm(root, { recursive: true, force: true }),
            manifest: async () => JSON.parse(await readFile(join(root, "runtime-manifest.json"), "utf8")),
        };
    } catch (error) {
        await rm(root, { recursive: true, force: true });
        throw error;
    }
}
