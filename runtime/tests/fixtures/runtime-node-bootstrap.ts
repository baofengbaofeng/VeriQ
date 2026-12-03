import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tarBytes, type ArchiveFixtureEntry } from "./runtime-payload-archives.ts";
import { ArchiveTransaction } from "../../scripts/runtime-payload-transaction.ts";
import { assetBytes } from "../../scripts/runtime-assets-observation.ts";
import type { Arch, Ref } from "../../scripts/runtime-payload-inputs.ts";

/**
 * The miniature original archive retains derived parent directories, explicit empty directories, and original
 * regular bodies, and deliberately includes same-name same-version packages under different physical roots; the
 * fixture constructs only static source material, does not execute fake binaries, and does not replace the official
 * digest constraints of the production entry.
 */
export function nodeSourceEntries(arch: Arch = "x64"): ArchiveFixtureEntry[] {
    const top = `node-v24.22.1-darwin-${arch}`,
        npm = `${top}/lib/node_modules/npm`;
    const manifest = (name: string) =>
        JSON.stringify({
            name,
            version: "1.0.0",
            bin: { tool: "bin/tool.js" },
            extra: { untouched: true },
        });
    return [
        { path: `${top}/bin/node`, body: "synthetic Node body", mode: 0o755 },
        { path: `${top}/LICENSE`, body: "original license\n" },
        { path: `${top}/include/empty`, kind: "directory" },
        { path: `${npm}/package.json`, body: manifest("npm") },
        { path: `${npm}/bin/npm-cli.js`, body: "#!/usr/bin/env node\noriginal npm\n", mode: 0o755 },
        { path: `${npm}/docs/package.json`, body: manifest("ignored-docs") },
        { path: `${npm}/node_modules/alias/package.json`, body: manifest("duplicate") },
        { path: `${npm}/node_modules/alias/bin/tool.js`, body: "original bin\n" },
        { path: `${npm}/node_modules/@scope/holder/package.json`, body: manifest("@scope/holder") },
        {
            path: `${npm}/node_modules/@scope/holder/node_modules/duplicate/package.json`,
            body: manifest("duplicate"),
        },
        { path: `${top}/bin/npm`, kind: "link", target: "../lib/node_modules/npm/bin/npm-cli.js" },
        { path: `${npm}/bin/npm-alt.js`, kind: "link", target: "npm-cli.js" },
    ];
}

/**
 * Each helper test owns an independent input root and output parent directory, and the snapshot is exclusively
 * written by a real transaction with a recorded digest; finalization handles only the bounded directories newly
 * created by this fixture, and a fault-retention scenario may let the test's finally reclaim only after its locks
 * and scratch are asserted.
 */
export async function nodeSourceFixture<T>(
    run: (f: { tx: ArchiveTransaction; snapshot: Ref; base: string; root: string; output: string }) => Promise<T>,
    entries = nodeSourceEntries(),
) {
    const base = await mkdtemp(join(tmpdir(), "veriq-node-source-")),
        root = join(base, "input"),
        output = join(base, "output");
    await mkdir(root, { mode: 0o700 });
    await mkdir(output, { mode: 0o700 });
    const tx = new ArchiveTransaction(root, output, "candidate");
    try {
        await tx.initialize();
        const snapshot = await tx.write("snapshots/node.tar.gz", assetBytes(tarBytes(entries)));
        return await run({ tx, snapshot, base, root, output });
    } finally {
        await tx.cleanup();
        await rm(base, { recursive: true, force: true });
    }
}
