import type { ChildProcess } from "node:child_process";
import type { ObserverBinding, ObservedObject } from "./controlled-child-protocol.mjs";

/**
 * VeriQ's command owner accepts only this generation's dual binding and pre-opened private regular files provided by a
 * trusted caller, both FDs are borrowed and must correspond to different files; the Worker does not restore this
 * control
 * capability from a business DSL or environment variables.
 */
export interface ControlledCommandOptions {
    kind: "TEST" | "VALIDATE" | "CLEANUP";
    commandBinding: ObserverBinding;
    cliBinding: ObserverBinding;
    commandJournalFd: number;
    cliJournalFd: number;
}

/**
 * Each derivation executes only the current trusted role Node with the established arguments, and the caller is
 * responsible for the trust boundary of the argument source and work directory; the CLI preload is resolved fixed
 * relative to this module, and business input cannot choose the observer file or an extra journal mapping.
 */
export interface ControlledCommandInput {
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
}

/**
 * Real exit and management observation are strictly separated, and when result fails, exited may hang forever while the
 * original object must still be kept; the caller must not use result completion to replace the actual exit of the same
 * ChildProcess after a timeout or error.
 */
export interface HeldCommand {
    child: ChildProcess;
    exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
    result: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>;
}

/**
 * The owner fixes the first three slots for npm, the compiler, and the optional CLI, and a management fault stickily
 * closes
 * admission and blocks sealing; a normal early business failure or authorized cancellation may seal an already
 * completed
 * prefix without fabricating an underived command.
 */
export interface ControlledCommandOwner {
    /**
     * Before derivation it synchronously flushes the intent and immediately observes the returned real object, and CLI
     * management success must also pass the shared C1 final verification; the caller always keeps the returned object
     * and
     * the independent actual-exit waiter for resource cleanup after a management timeout or error.
     */
    start(role: "npm" | "compiler" | "cli", command: ControlledCommandInput): HeldCommand;
    /**
     * Cancellation binding must exactly match the current command owner and repeated same-generation calls are
     * idempotent;
     * a still-alive CLI installs this generation's authorization first and then receives SIGINT; a wrong call does not
     * close
     * admission, authorize, or send any signal.
     */
    requestStop(binding: ObserverBinding): void;
    /**
     * The outer Worker's IPC disconnect and uncaught fault are turned into a fixed management failure and close command
     * admission; calling this method does not mean any child object has exited, nor does it close the two borrowed
     * journal
     * descriptors owned by the parent.
     */
    fail(): void;
    /**
     * Sealing is allowed only for a prefix with no management fault where all commands actually exited and passed final
     * validation, and the return object continues to use the unique C1 syntax and validator; this result does not
     * prove the
     * outer Worker or Chrome has exited.
     */
    seal(): { objects: ObservedObject[] };
}

/**
 * Construction copies and verifies the dual binding and different private files and synchronously flushes READY, after
 * which any timeout or management fault permanently forbids sealing; this interface owns no FD, interprets no bare PID,
 * and produces no persistent stop proof or capacity release.
 */
export function createControlledCommandOwner(options: ControlledCommandOptions): ControlledCommandOwner;
