import { basename, dirname, isAbsolute } from "node:path";
import { RuntimePayloadError } from "./runtime-payload-inputs.ts";
import {
    acquireMacRuntimeAssets,
    assertAssetTransportEnvironment,
    assetAcquisitionFailure,
} from "./runtime-assets-acquisition.ts";
import { InputReader, decode } from "./runtime-payload-tree.ts";

/**
 * The asset tool accepts only frozen, explicit arguments that each appear once; every host path
 * must be absolute, while candidate names follow the portable rules checked by the core entry
 * point. It fills in no source from environment variables, the network, or an implicit working
 * directory. Successful stdout contains only the complete sealed-result JSON, and diagnostics use
 * stable English classifications only.
 */
function flags(args) {
    const names = ["--arch", "--source", "--input-root", "--output-parent", "--candidate"],
        values = new Map();
    for (let index = 0; index < args.length; index += 2) {
        const name = args[index],
            value = args[index + 1];
        if (
            !names.includes(name) ||
            values.has(name) ||
            !value ||
            value.startsWith("--") ||
            (!["--candidate", "--arch"].includes(name) && !isAbsolute(value))
        )
            throw new RuntimePayloadError("PAYLOAD_INPUT_INVALID");
        values.set(name, value);
    }
    if (values.size !== names.length) throw new RuntimePayloadError("PAYLOAD_INPUT_INVALID");
    return values;
}
/**
 * The outer input JSON reuses the original reader's held FD, link-free ancestry, four MiB
 * actual-length, and identity finalization policy, and no looser parsing is introduced. The core
 * entry point then synchronously copies the bytes and verifies the fixed source and identity; outer
 * reading grants no trust for subsequent execution or layout.
 */
async function input(path) {
    const reader = new InputReader(dirname(path), controller.signal, []);
    await reader.initialize();
    const bytes = await reader.input(basename(path));
    await reader.finish();
    return bytes;
}
/**
 * Signal handling cancels only the current owned files and streams. The first signal starts the
 * five-second shutdown deadline, and a second signal or the deadline expiry explicitly reports
 * INCOMPLETE. The CLI neither executes nor forwards signals to any archive program; SIGKILL and
 * power loss are outside the confirmable-cleanup scope, and a directory with an unconfirmed writer
 * is retained.
 */
const controller = new AbortController();
let exit = 0,
    timer;
const diagnostic = (code, phase, cleanup) => process.stderr.write(`${code} phase=${phase} cleanup=${cleanup}\n`);
const interrupt = (number) => {
    if (exit) {
        diagnostic("PAYLOAD_CANCELLED", "INTAKE", "INCOMPLETE");
        process.exit(exit);
    }
    exit = number;
    timer = setTimeout(() => {
        diagnostic("PAYLOAD_CANCELLED", "INTAKE", "INCOMPLETE");
        process.exit(exit);
    }, 5000);
    controller.abort();
};
const sigint = () => interrupt(130),
    sigterm = () => interrupt(143);
process.on("SIGINT", sigint);
process.on("SIGTERM", sigterm);
try {
    const values = flags(process.argv.slice(2));
    assertAssetTransportEnvironment();
    const bytes = await input(values.get("--source"));
    if (bytes.length > 4096) throw new RuntimePayloadError("PAYLOAD_LIMIT");
    const result = await acquireMacRuntimeAssets(values.get("--arch"), decode(bytes), {
        inputRoot: values.get("--input-root"),
        outputParent: values.get("--output-parent"),
        candidateName: values.get("--candidate"),
        signal: controller.signal,
    });
    if (result.cleanup === "INCOMPLETE") diagnostic("PAYLOAD_CLEANUP_INCOMPLETE", "PUBLISH", "INCOMPLETE");
    if (controller.signal.aborted) diagnostic("PAYLOAD_COMMITTED_BEFORE_CANCELLATION", "PUBLISH", result.cleanup);
    process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
    const known = error instanceof RuntimePayloadError ? error : new RuntimePayloadError("PAYLOAD_IO");
    diagnostic(known.code, known.phase, known.cleanup);
    const failure = assetAcquisitionFailure(error);
    if (failure)
        process.stderr.write(
            `${JSON.stringify({
                kind: "ASSET_FETCH_FAILURE",
                ...failure,
                code: known.code,
                cleanup: known.cleanup,
            })}\n`,
        );
    process.exitCode = exit || 1;
} finally {
    clearTimeout(timer);
    process.removeListener("SIGINT", sigint);
    process.removeListener("SIGTERM", sigterm);
}
