import type { BigIntStats } from "node:fs";

/**
 * VeriQ observation identity binds a non-reusable command slot and generation, and descriptor slots appear only during
 * activation and do not participate in persistent identity; these fields do not represent any stop receipt, nor do they
 * express the kernel cleanup scope of arbitrary descendants.
 */
export interface ObserverBinding {
    version: 1;
    attemptId: string;
    ownerGeneration: number;
    commandSlot: string;
    nonce: string;
}

/**
 * A settled object keeps a construction-incremented slot and the actual exit field, and the PID is only diagnostic and
 * must not be the basis for re-registration or signaling; the mutual exclusion of signal and exitCode is guaranteed by
 * the runtime protocol check.
 */
export interface ObservedObject {
    slot: number;
    pid: number;
    exitCode: number | null;
    signal: string | null;
}

/**
 * The protocol resource limits constrain both the writer and the final reader, bounding single-frame bytes including
 * newlines, the complete file, frame count, and constructed object count, so a corrupted file cannot cause unbounded
 * allocation or infinite waiting.
 */
export const LIMITS: Readonly<{ frameBytes: number; fileBytes: number; records: number; objects: number }>;

/**
 * The expected binding is copied into a snapshot after exact field and identity type checks, and the caller must not
 * change the observed identity by later modifying the original object; a validation failure uses a fixed English error
 * and
 * does not concatenate raw fields into the error text.
 */
export function validateBinding(value: unknown): ObserverBinding;

/**
 * Activation parsing accepts only strict JSON that round-trips through compact stringify, and returns the child CLI's
 * target stdio slot number independently; a format error must be turned into a dedicated exit by the preload and cannot
 * be treated as not activated.
 */
export function parseActivation(raw: string): { binding: ObserverBinding; fd: number };

/**
 * The regular-file, exact-permission, and current-user checks on the same open descriptor do not replace
 * parent-directory
 * security and publication durability; Windows or a system that cannot verify the Unix user must fail explicitly rather
 * than fabricate ACL capability.
 */
export function inspectJournalFd(fd: number, requireEmpty?: boolean): BigIntStats;

/**
 * Pure journal validation provides only structured object facts for direct negative cases and final parent-side
 * composition, and the caller cannot use this function or a temporary EOF to claim the CLI exited; only the real
 * ChildProcess observation interface can provide the final result.
 */
export function validateJournal(bytes: Uint8Array, expectedBinding: ObserverBinding): { objects: ObservedObject[] };
