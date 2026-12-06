import { isAbsolute, resolve } from "node:path";
import { loadRelease } from "../../../runtime/src/execution/release.ts";

/**
 * The test launcher may select an independent candidate directory, version, and expected canonical digest only
 * as a group.
 *
 * All three values come from the operations test environment; by default the recorded old candidate identity is
 * kept, and overrides still verify the complete inventory byte by byte. The renderer or business requests must
 * not decide release trust.
 */
export async function testEngine(root: string, environment: NodeJS.ProcessEnv = process.env) {
    const supplied = [
        environment.VERIQ_TEST_ENGINE_DIRECTORY,
        environment.VERIQ_TEST_ENGINE_VERSION,
        environment.VERIQ_TEST_ENGINE_HASH,
    ];
    if (
        supplied.some((value) => value !== undefined) &&
        !supplied.every((value) => value !== undefined && value !== "")
    )
        throw new Error("INCOMPLETE_TEST_ENGINE");
    const [directory, version, hash] = supplied.every((value) => value !== undefined)
        ? (supplied as [string, string, string])
        : [
              resolve(root, "work/t18-engine-verified"),
              "1.0.0",
              "4ac7053892d4dbeb957fbda59d9b70dd13a1b5b4ea3ea7acce310b9bfc431bcd",
          ];
    if (!isAbsolute(directory) || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version) || !/^[a-f0-9]{64}$/.test(hash))
        throw new Error("INVALID_TEST_ENGINE");
    const release = await loadRelease(directory, version);
    if (release.inventoryHash !== hash) throw new Error("TEST_ENGINE_HASH_MISMATCH");
    return { directory, version, hash };
}
