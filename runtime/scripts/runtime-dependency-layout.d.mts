import type { HostBuildObservation } from "./runtime-payload-entries.ts";

/**
 * The observer declaration only describes the raw artifact identities and cumulative counts
 * returned by the existing JavaScript module; it neither changes the scan implementation nor
 * expands any budget. Consumers must still read fragments from the real location just written
 * and verify each length and digest; the declaration itself does not provide trusted scan results.
 */
export function collectLayoutMetadata(options: {
    root: string;
    evidenceDir: string;
    workspaceRoots: readonly { path: string; sourcePath: string }[];
    limits?: Record<string, number>;
    deadlineMs?: number;
}): Promise<{
    schemaVersion: number;
    totals: Record<string, number>;
    artifacts: { kind: string; path: string; bytes: number; sha256: string }[];
}>;

/**
 * Command classification follows every orthogonal success condition of the existing bounded CLI:
 * unknown close, truncation, timeout, signal, or nonzero exit can never become PASS. This function
 * declaration starts no process, modifies no observation result, and does not imply that the
 * operating system has cleaned up arbitrary descendant processes.
 */
export function classifyCommandResult(result: HostBuildObservation): "PASS" | "FAIL";
