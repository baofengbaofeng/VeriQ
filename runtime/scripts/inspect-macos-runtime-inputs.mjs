import { basename, dirname, resolve } from "node:path";
import { verifyRuntimePayloadInputs, RuntimePayloadError } from "./runtime-payload-inputs.ts";
import { InputReader, decode } from "./runtime-payload-tree.ts";
import { checked, schemas } from "./runtime-payload-receipts.ts";

/**
 * inspect accepts only three explicit, non-repeated arguments and never supplements any input from
 * environment variables or an implicit working directory. Success emits one complete static
 * report; failure emits only a fixed English classification, keeping paths and JSON bodies out of
 * diagnostics.
 */
function flags(args) {
    const values = new Map();
    for (let index = 0; index < args.length; index += 2) {
        const name = args[index],
            value = args[index + 1];
        if (
            !["--inputs", "--expected", "--input-root"].includes(name) ||
            values.has(name) ||
            !value ||
            value.startsWith("--")
        )
            throw new RuntimePayloadError("PAYLOAD_INPUT_INVALID");
        values.set(name, value);
    }
    if (values.size !== 3) throw new RuntimePayloadError("PAYLOAD_INPUT_INVALID");
    return values;
}
/**
 * Signal handling shares one AbortController with all reads; the first signal stops admission and
 * waits for finally to close handles. A second signal or the five-second deadline must report
 * INCOMPLETE, never claim that close was confirmed, and never delete any input or forward the
 * signal to an input program.
 */
const controller = new AbortController();
let signalExit = 0,
    timer;
const diagnostic = (code, cleanup) => process.stderr.write(`${code} phase=INPUTS cleanup=${cleanup}\n`);
const interrupt = (signal) => {
    const exit = signal === "SIGINT" ? 130 : 143;
    if (signalExit) {
        diagnostic("PAYLOAD_CANCELLED", "INCOMPLETE");
        process.exit(signalExit);
    }
    signalExit = exit;
    timer = setTimeout(() => {
        diagnostic("PAYLOAD_CANCELLED", "INCOMPLETE");
        process.exit(signalExit);
    }, 5000);
    controller.abort();
};
const onInt = () => interrupt("SIGINT"),
    onTerm = () => interrupt("SIGTERM");
process.on("SIGINT", onInt);
process.on("SIGTERM", onTerm);
/**
 * Both outer JSON files use the same read-only identity policy and four MiB limit, and expected
 * comes from an independent file rather than being generated from the recipe. The handle-holding
 * reader closes its own resources after each read, and the core verify then rebinds all real
 * inputs.
 */
async function input(path) {
    const absolute = resolve(path),
        reader = new InputReader(dirname(absolute), controller.signal, []);
    await reader.initialize();
    const content = await reader.input(basename(absolute));
    await reader.finish();
    return content;
}
try {
    const values = flags(process.argv.slice(2));
    const recipeBytes = await input(values.get("--inputs"));
    const expected = checked(decode(await input(values.get("--expected"))), schemas.expected);
    const report = await verifyRuntimePayloadInputs(recipeBytes, expected, {
        inputRoot: values.get("--input-root"),
        signal: controller.signal,
    });
    if (controller.signal.aborted) throw new RuntimePayloadError("PAYLOAD_CANCELLED");
    process.stdout.write(`${JSON.stringify(report)}\n`);
} catch (error) {
    const known = error instanceof RuntimePayloadError ? error : new RuntimePayloadError("PAYLOAD_IO");
    diagnostic(known.code, known.cleanup);
    process.exitCode = signalExit || 1;
} finally {
    clearTimeout(timer);
    process.removeListener("SIGINT", onInt);
    process.removeListener("SIGTERM", onTerm);
}
