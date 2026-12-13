import { RuntimePayloadError, type InputInspection, type Ref } from "./runtime-payload-inputs.ts";
import { dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { InputReader, freeze, limits, sha } from "./runtime-payload-tree.ts";

const contractEntry = new URL(import.meta.resolve("@veriq/contracts"));
const core = [
    "stage",
    "npm",
    "bins",
    "manifest",
    "generation",
    "archive",
    "tar",
    "zip",
    "transaction",
    "inputs",
    "tree",
    "receipts",
    "graph",
];
/**
 * The fixed source inventory locates host bytes only from the current module URL and the location
 * adjacent to the actual contracts entry; a recipe can never specify an arbitrary host path. The
 * repository-relative keys identify all twenty-one generator inputs for review, even when
 * a shared dependency comes from its actual workspace module location.
 */
export const GENERATOR_SOURCES: readonly Readonly<{ path: string; url: string }>[] = Object.freeze(
    [
        ...core.map((name) => ({
            path: `runtime/scripts/runtime-payload-${name}.ts`,
            url: new URL(`runtime-payload-${name}.ts`, import.meta.url),
        })),
        {
            path: "runtime/scripts/stage-macos-runtime.mjs",
            url: new URL("stage-macos-runtime.mjs", import.meta.url),
        },
        ...["manifest-v2", "node-version"].map((name) => ({
            path: `runtime/src/distribution/${name}.ts`,
            url: new URL(`../src/distribution/${name}.ts`, import.meta.url),
        })),
        { path: "packages/contracts/src/index.ts", url: contractEntry },
        { path: "packages/contracts/src/required.ts", url: new URL("required.ts", contractEntry) },
        {
            path: "packages/contracts/src/validators.ts",
            url: new URL("validators.ts", contractEntry),
        },
        {
            path: "packages/contracts/schemas/platform-v1.schema.json",
            url: new URL("../schemas/platform-v1.schema.json", contractEntry),
        },
        { path: "pnpm-lock.yaml", url: new URL("../../pnpm-lock.yaml", import.meta.url) },
    ].map((source) => Object.freeze({ path: source.path, url: source.url.href })),
);

/**
 * The source-binding result preserves the fixed source facts actually read and the final recheck
 * action; every generation template and manifest may reference only these matched Refs. This
 * controlled checkout consistency does not certify machine instructions already loaded by the host
 * or third-party packages, and the actual source build is still left to later CI verification.
 */
export type GeneratorBinding = Readonly<{ files: readonly Ref[]; finish: () => Promise<void> }>;

/**
 * Before generation, the independent SourceBinding, the input-root source copy, and the actual
 * host fixed sources must all match; at the end the same set is observed and reread. Synchronously
 * forging an input copy and all self-reported digests still cannot give candidate source identity
 * to code different from this generator.
 */
export async function bindGeneratorSources(
    report: InputInspection,
    inputRoot: string,
    signal?: AbortSignal,
): Promise<GeneratorBinding> {
    const input = new InputReader(inputRoot, signal, []);
    await input.initialize();
    const hosts: { reader: InputReader; ref: Ref }[] = [],
        files: Ref[] = [];
    for (const source of GENERATOR_SOURCES) {
        const ref = report.sourceBinding.files.find((file) => file.path === source.path);
        if (!ref) throw new RuntimePayloadError("PAYLOAD_RECEIPT_MISMATCH");
        const full = fileURLToPath(source.url),
            reader = new InputReader(dirname(full), signal, []);
        await reader.initialize();
        const hostRef = { ...ref, path: basename(full) };
        try {
            const content = await reader.input(hostRef.path);
            if (content.length !== ref.sizeBytes || sha(content) !== ref.sha256)
                throw new RuntimePayloadError("PAYLOAD_SOURCE_CHANGED");
        } catch (error) {
            if (error instanceof RuntimePayloadError && error.code === "PAYLOAD_TREE_MISMATCH")
                throw new RuntimePayloadError("PAYLOAD_SOURCE_CHANGED");
            throw error;
        }
        await input.ref(ref, false, limits.file, false);
        hosts.push({ reader, ref: hostRef });
        files.push({ ...ref });
    }
    return Object.freeze({
        files: freeze(files),
        finish: async () => {
            for (const host of hosts) {
                await host.reader.finish();
                const content = await host.reader.input(host.ref.path);
                if (content.length !== host.ref.sizeBytes || sha(content) !== host.ref.sha256)
                    throw new RuntimePayloadError("PAYLOAD_SOURCE_CHANGED");
                await host.reader.finish();
            }
            for (const ref of files) await input.ref(ref, false, limits.file, false);
            await input.finish();
        },
    });
}
