import { RuntimePayloadError, type Bin } from "./runtime-payload-inputs.ts";
import { posix } from "node:path";
import { relative } from "./runtime-payload-tree.ts";

/**
 * The command template consumes only verified finite target paths and produces an independent
 * regular file; the target body stays at its original package location to preserve relative
 * loading semantics. A development-host absolute Node path and environment fallback can never
 * enter the VeriQ candidate.
 */
const header = `#!/bin/sh\nbase=$(CDPATH= cd -- "\${0%/*}" && pwd -P) || exit 1\n`;
const nodeTemplate = `${header}exec "$base"/@@RUNNER@@ "$base"/@@TARGET@@ "$@"\n`;
const nativeTemplate = `${header}exec "$base"/@@TARGET@@ "$@"\n`;
/**
 * The real UTF8 bytes of the two fixed templates form a digestible source constant joined by a
 * unique separator, and the receipt binds both this digest and the actual source Ref of this file.
 * Path parameters fill only verified finite positions; template text cannot smuggle in the host
 * Node, environment search, or arbitrary input-selectable commands.
 */
export const BIN_SHIM_TEMPLATE = `${nodeTemplate}\0${nativeTemplate}`;

/**
 * Each command computes its own role and the relative position of the original target from the
 * directory containing its alias, and arguments are forwarded verbatim without evaluation. Any
 * declaration other than the two verified launchers, native and JavaScript, must fail closed
 * before generation and preserve the source facts.
 */
export function renderBinShim(bin: Bin): Uint8Array {
    relative(bin.aliasPath);
    relative(bin.targetPath);
    if (!bin.aliasPath.includes("/.bin/") || !["node", "native"].includes(bin.launcher))
        throw new RuntimePayloadError("PAYLOAD_BIN_UNSUPPORTED");
    const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
    const root = posix.dirname(bin.aliasPath);
    return Buffer.from(
        (bin.launcher === "node" ? nodeTemplate : nativeTemplate)
            .replace("@@RUNNER@@", () => quote(posix.relative(root, "roles/runner/veriq_runner")))
            .replace("@@TARGET@@", () => quote(posix.relative(root, bin.targetPath))),
    );
}
