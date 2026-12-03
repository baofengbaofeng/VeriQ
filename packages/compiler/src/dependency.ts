/**
 * This file provides compile-time dependency and pointer utilities: hashing and JSON Pointer key escaping; it
 * also re-exports contract-side binding resolution primitives (dependency).
 */

import { createHash } from "node:crypto";
import type { JsonValue, ValueType } from "@veriq/contracts";
/**
 * Public interface ValidationIssue describes a compiler/validation issue: a JSON pointer path, a stable code,
 * and a readable message.
 */
export interface ValidationIssue {
    path: string;
    code: string;
    message: string;
}
/**
 * Public constant function sha256 computes a byte digest for compile-time integrity checks and wireId
 * derivation; the exported symbol sha256 is annotated for searchability.
 */
export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
/**
 * Public constant function pointerKey escapes object keys per RFC6901 for assembling JSON Pointer segments
 * (pointerKey).
 */
export const pointerKey = (key: string): string => key.replaceAll("~", "~0").replaceAll("/", "~1");
/**
 * Public constant function wireId derives an identifier deterministically from a source path, used for variable
 * naming in generated code without exposing raw path details (wireId) (wireId).
 */
export const wireId = (sourcePath: string): string => `v_${sha256(new TextEncoder().encode(sourcePath))}`;
/**
 * Re-exports valueType/accepts/resolvePointer/resolveBinding and Presence from the contracts package.
 * Keeps binding semantics consistent between the compiler and the runtime.
 */
export { valueType, accepts, resolvePointer, resolveBinding } from "@veriq/contracts";
export type { Presence } from "@veriq/contracts";
