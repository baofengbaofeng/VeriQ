import type { ChildProcess } from "node:child_process";
import type { ObservedObject, ObserverBinding } from "./controlled-child-protocol.mjs";

/**
 * VeriQ's parent-side interface recognizes only the exit observation of this actual ChildProcess, and a borrowed FD
 * does
 * not transfer ownership; a timeout, error, and late registration all keep failing, and the caller must still clean up
 * and wait for the real exit before closing the descriptor.
 */
export interface ObservedCliOptions {
    /**
     * The journal descriptor is safely pre-opened by the parent owner and lent to the observer, and the final
     * positioned
     * read must still point to the same private regular file; an observation timeout or verification failure does not
     * close it, and the caller must wait for the actual writer to exit before cleanup. Only the owning CLI may write
     * the
     * journal, and the parent does not append concurrently. This interface does not reopen the file by path or take
     * over
     * durable publication of the parent directory.
     */
    journalFd: number;
    /**
     * The expected identity is copied into a snapshot through the protocol validator at synchronous registration, and
     * all
     * later cancellation matching and journal parsing use that snapshot; the caller rewriting the input object cannot
     * move
     * this observation's Attempt or generation boundary. The binding contains a command slot and nonce and does not
     * use a
     * reusable bare PID as identity. An invalid structure throws a protocol error at registration and does not start an
     * identity-unverified observation.
     */
    expectedBinding: ObserverBinding;
    /**
     * The compatibility field is copied immediately at registration and compared with the expected snapshot, and the
     * normal cancellation code enters final verification only when they are exactly equal; a stale generation cannot
     * turn
     * permission from absent to present by later rewriting that object or options. The caller may continue to use this
     * field for the cancellation authorization that already existed at launch.
     * A cancellation occurring after launch should use the returned interface's authorizeCancellation.
     */
    authorizedCancellation?: ObserverBinding;
    /**
     * The optional observation deadline accepts only a positive safe integer; a timeout returns CLI_TIMEOUT and
     * permanently
     * closes the new-authorization window; the actual child process may still be alive, and the caller must hold the
     * object
     * itself and wait for the real exit fact. When unspecified, the observation waits for the real exit or error
     * without
     * scheduling an extra deadline.
     * This option sends no termination signal and does not promise the whole descendant tree has drained.
     */
    timeoutMs?: number;
}

/**
 * The exit fact and observation failure are explicitly distinguished, and a timeout is not forged as an exit nor
 * silently
 * signals; the real signal of the same object is available for diagnosis, but the CLI's own signal termination can
 * never
 * produce a successful result for the complete chain. The exit branch comes from the registered object's actual event,
 * containing a normal code or signal.
 * The failure branch means observation could not complete and cannot be interpreted as the CLI having ended.
 * CLI_ALREADY_EXITED means registration has missed the fact, and the existing exit field cannot be backfilled.
 */
export type CliExitObservation =
    | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }
    | { kind: "failure"; reason: "CLI_ERROR" | "CLI_TIMEOUT" | "CLI_ALREADY_EXITED" };

/**
 * Success only means the trusted CLI exited normally and its direct asynchronous child-object journal closed, and
 * business failure code one is still preserved; this type does not cover spawnSync, arbitrary descendants, or a
 * malicious
 * same-process script, nor does it generate a stop receipt or release capacity. One hundred thirty means a normal
 * cancellation exit and is already authorized, and the same journal verification must still complete.
 * objects lists only direct asynchronous child objects already settled in the strict sealing protocol. coverage fixedly
 * expresses this interface's scope and does not replace later controlled Worker and Chrome proof.
 */
export type ControlledChildResult =
    | { ok: true; exitCode: 0 | 1 | 130; objects: ObservedObject[]; coverage: "DIRECT_ASYNC_CHILDREN" }
    | { ok: false; reason: string };

/**
 * After spawn returns, the real object's exit and error must be registered synchronously before any asynchronous read;
 * the
 * FD is borrowed throughout and read by position, and the exit fact and authorization window are jointly constrained by
 * the same original object. The runtime implementation lives in the MJS in the same directory, so ordinary Node and
 * TypeScript consumers share the same observation state machine. The returned exited may be an observation failure, and
 * the caller must still wait for the actual exit of the original ChildProcess.
 * verifyFinal settles only the CLI's direct asynchronous child objects and publishes no persistent stop proof.
 * authorizeCancellation accepts the same binding only while this observation is not terminated and the object is still
 * alive. An invalid structure, generation mismatch, or closed window throws CONTROLLED_CHILD_CANCELLATION_REJECTED.
 */
export function trackObservedCli(
    child: ChildProcess,
    options: ObservedCliOptions,
): {
    /**
     * Exit observation distinguishes a real exit from timeout or error failures, and the borrowed descriptor is still
     * closed by the caller after the actual exit; the consumer must not directly interpret a completed promise as proof
     * that process capacity can be released.
     */
    exited: Promise<CliExitObservation>;
    /**
     * Final verification waits for this observation result, then reads the same regular file by position and checks the
     * complete seal; a cached result is not granted cancellation permission again or rewritten binding identity by
     * repeated calls or later input changes.
     */
    verifyFinal(): Promise<ControlledChildResult>;
    /**
     * Post-launch cancellation authorization accepts only the current snapshot identity and is synchronously closed in
     * the
     * real exit listener; while still alive, the same valid binding can be called idempotently; a failed call adds no
     * permission, sends no termination signal, and closes no borrowed descriptor.
     */
    authorizeCancellation(binding: ObserverBinding): void;
};
