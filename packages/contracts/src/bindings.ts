/**
 * This file implements DSL binding and JSON Pointer resolution: it deliberately distinguishes missing from null:
 * and validates initial variable declaration types (bindings).
 */

import { requireDefined, requirePresent } from "./required.js";
import type { JsonValue, JsonObject, ParameterTypes, ValueType } from "./types.generated.js";
/**
 * Public constant function pointerKey escapes ~ and / in keys per RFC6901 for assembling JSON Pointer path segments.
 */
export const pointerKey = (key: string): string => key.replaceAll("~", "~0").replaceAll("/", "~1");
/**
 * Public function valueType maps a runtime value to the contract ValueType: integers and ordinary numbers are
 * identified separately (valueType/INVALID_POINTER).
 */
export function valueType(value: unknown): ValueType {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
    return typeof value as ValueType;
}
/**
 * Public function accepts determines whether an expected type accepts an actual type: a number expectation
 * accepts an integer actual value (accepts/INVALID_POINTER).
 */
export function accepts(expected: ValueType, actual: ValueType): boolean {
    return expected === actual || (expected === "number" && actual === "integer");
}
/**
 * Public type Presence represents a pointer lookup result: present:false must be distinguished from present:true
 * with a null value.
 */
export type Presence =
    | {
          present: false;
      }
    | {
          present: true;
          value: JsonValue;
      };
/**
 * RFC6901 own-property lookup; missing and null must be distinguished, and the two must never be treated as the
 * same semantics. Public function resolvePointer performs a read-only own-property lookup per RFC6901: an invalid
 * pointer throws; missing returns present:false.
 */
export function resolvePointer(value: JsonValue, pointer: string): Presence {
    if (pointer !== "" && (!pointer.startsWith("/") || /~(?![01])/u.test(pointer))) throw new Error("INVALID_POINTER");
    let current: JsonValue = value;
    for (const token of pointer === "" ? [] : pointer.slice(1).split("/")) {
        const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
        if (
            current === null ||
            typeof current !== "object" ||
            !Object.hasOwn(current, key) ||
            (Array.isArray(current) && !/^(0|[1-9][0-9]*)$/u.test(key))
        )
            return { present: false };
        current = requireDefined((current as Record<string, JsonValue>)[key]);
    }
    return { present: true, value: current };
}
/**
 * Public function resolveBinding expands {{data|vars.x}} bindings: rejects unsafe expressions: object results must
 * not be embedded in string interpolation.
 */
export function resolveBinding(
    value: JsonValue,
    context: {
        data: JsonValue;
        vars: JsonValue;
    },
): JsonValue {
    if (typeof value === "string") {
        const pattern = /\{\{(data|vars)\.([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\}\}/gu;
        const matches = [...value.matchAll(pattern)];
        if (value.replace(pattern, "").includes("{{") || value.replace(pattern, "").includes("}}"))
            throw new Error("UNSAFE_EXPRESSION");
        const read = (m: RegExpMatchArray): JsonValue => {
            const found = resolvePointer(
                context[m[1] as "data" | "vars"],
                "/" + requirePresent(m[2]).split(".").map(pointerKey).join("/"),
            );
            if (!found.present) throw new Error("MISSING_BINDING");
            return found.value;
        };
        if (matches.length === 1 && requirePresent(matches[0])[0] === value) return read(requirePresent(matches[0]));
        return value.replace(pattern, (...args: unknown[]) => {
            const v = read(args as RegExpMatchArray);
            if (typeof v === "object") throw new Error("BINDING_TYPE_MISMATCH");
            return String(v);
        });
    }
    if (Array.isArray(value)) return value.map((v) => resolveBinding(v, context));
    if (value !== null && typeof value === "object")
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveBinding(v, context)]));
    return value;
}

/**
 * Validates required variable declarations and exposes only the binding scope before prepare to subsequent steps.
 * Public function resolveInitialVariables validates declared types and then exposes only the pre-prepare binding
 * scope: a missing key or type mismatch fails (resolveInitialVariables/INITIAL_VARIABLES_INVALID).
 */
export function resolveInitialVariables(declarations: ParameterTypes | undefined, values: JsonObject): JsonObject {
    const entries = Object.entries(declarations ?? {});
    for (const [key, type] of entries)
        if (!Object.hasOwn(values, key) || !accepts(type, valueType(values[key])))
            throw new Error("INITIAL_VARIABLES_INVALID");
    return Object.fromEntries(entries.map(([key]) => [key, requireDefined(values[key])]));
}

export const NAMESPACE_VARIABLE = "veriqNamespace";
export const TOKEN_VARIABLE = "veriqToken";

/**
 * Derives the stable display suffix without changing a namespace that has no hexadecimal digits.
 */
export function namespaceToken(namespace: string): string {
    return (
        namespace
            .replace(/[^0-9a-fA-F]/gu, "")
            .toLowerCase()
            .slice(-12) || namespace
    );
}

export function isAttemptVariable(name: string): boolean {
    return name === NAMESPACE_VARIABLE || name === TOKEN_VARIABLE;
}

/**
 * Resolve the same pre-fixture scope during package assembly and execution.
 */
export function resolveAttemptVariables(
    declarations: ParameterTypes | undefined,
    values: JsonObject,
    namespace: string,
): JsonObject {
    if (Object.keys(declarations ?? {}).some(isAttemptVariable) || Object.keys(values).some(isAttemptVariable))
        throw new Error("DUPLICATE_VARIABLE");
    return {
        ...resolveInitialVariables(declarations, values),
        [NAMESPACE_VARIABLE]: namespace,
        [TOKEN_VARIABLE]: namespaceToken(namespace),
    };
}
