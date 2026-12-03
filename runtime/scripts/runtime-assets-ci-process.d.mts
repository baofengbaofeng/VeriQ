import type { HostBuildInvocation, HostBuildObservation } from "./runtime-payload-entries.ts";

/**
 * The bounded CLI manager declaration strictly preserves every settlement fact of the direct
 * child process; the type adapter never rewrites close, exit, or timeout into success. The real
 * implementation is still owned by the same-named MJS, which enforces the pipe byte cap and the
 * shutdown deadline, and callers must check every field before consuming output.
 * This declaration does not authorize cleanup of arbitrary descendants, nor does it provide a
 * host fallback implementation that could override the actual observed object.
 */
export function runBoundedAssetCli(invocation: HostBuildInvocation): Promise<HostBuildObservation>;
