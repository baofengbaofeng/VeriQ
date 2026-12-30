/**
 * Resolve declarative references into JSON values shared by the compiler and runner. Treat an absent
 * key, an explicit null and a string interpolation as distinct cases so the same input has the same
 * meaning before and during execution.
 */

import { requireDefined, requirePresent } from "./required.js";
import type { JsonValue, JsonObject, ParameterTypes, ValueType } from "./types.generated.js";
/**
 * Encode a single JSON Pointer segment before joining it to a path. Escape the original tildes first so
 * the escape sequence introduced for a slash remains intact.
 */
export const pointerKey = (key: string): string => key.replaceAll("~", "~0").replaceAll("/", "~1");
/**
 * Classify a value that has already passed the JSON boundary. Handle null and arrays before
 * JavaScript's object category and retain the narrower integer type for numeric compatibility checks.
 */
export function valueType(value: unknown): ValueType {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
    return typeof value as ValueType;
}
/**
 * Allow an integer anywhere a number is declared. The reverse conversion can discard a fractional part,
 * so an integer declaration requires an integer value. No string coercion occurs.
 */
export function accepts(expected: ValueType, actual: ValueType): boolean {
    return expected === actual || (expected === "number" && actual === "integer");
}
/**
 * Keep existence separate from the resolved value. A present property can contain null, false, zero or
 * an empty string, all of which must survive the lookup unchanged.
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
 * Follow an RFC 6901 pointer through own properties. Malformed escapes are input errors, while a valid
 * path that cannot be followed returns an absent result. The empty pointer selects the complete input,
 * including an explicit null.
 */
export function resolvePointer(value: JsonValue, pointer: string): Presence {
    // Validate the entire pointer before looking up its first key. A missing ancestor must not hide a
    // malformed escape later in the path.
    if (pointer !== "" && (!pointer.startsWith("/") || /~(?![01])/u.test(pointer))) throw new Error("INVALID_POINTER");
    // Array members are addressed only by canonical decimal indexes. The own-property check by itself
    // would also expose array metadata such as length.
    let current: JsonValue = value;
    for (const token of pointer === "" ? [] : pointer.slice(1).split("/")) {
        // Decode slash escapes before tilde escapes. A segment such as ~01 denotes the literal text ~1,
        // and performing these substitutions in the other order would select a different property.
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
 * Expand references to data and variables recursively through JSON values while keeping object keys
 * literal. A complete reference preserves the original JSON type. Text interpolation accepts strings,
 * numbers and booleans only.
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
        // Remove only complete, recognized expressions when testing for unmatched delimiters. A valid
        // reference elsewhere in the same string cannot legitimize an unsupported expression.
        const matches = [...value.matchAll(pattern)];
        if (value.replace(pattern, "").includes("{{") || value.replace(pattern, "").includes("}}"))
            throw new Error("UNSAFE_EXPRESSION");
        // Resolve every segment through the same own-property rules used by pointer assertions. A
        // missing binding is an execution error even where a null value would otherwise be permitted.
        const read = (m: RegExpMatchArray): JsonValue => {
            const found = resolvePointer(
                context[m[1] as "data" | "vars"],
                "/" + requirePresent(m[2]).split(".").map(pointerKey).join("/"),
            );
            if (!found.present) throw new Error("MISSING_BINDING");
            return found.value;
        };
        // Preserve arrays, objects and null only for a whole-value substitution. Converting them to
        // strings inside surrounding text would lose structure and could conceal a mistyped input.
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
 * Construct the initial variable scope from the declared names alone. Require every declaration to have
 * its own compatible value and discard undeclared inputs before fixture preparation can observe them.
 */
export function resolveInitialVariables(declarations: ParameterTypes | undefined, values: JsonObject): JsonObject {
    const entries = Object.entries(declarations ?? {});
    for (const [key, type] of entries)
        if (!Object.hasOwn(values, key) || !accepts(type, valueType(values[key])))
            throw new Error("INITIAL_VARIABLES_INVALID");
    return Object.fromEntries(entries.map(([key]) => [key, requireDefined(values[key])]));
}

/**
 * Reserved binding for the attempt's complete isolation namespace, shared by fixture preparation and
 * business step execution.
 */
export const NAMESPACE_VARIABLE = "veriqNamespace";
/**
 * Reserved shorthand derived from the namespace for display and data naming. This value is not an
 * authentication credential.
 */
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

/**
 * Recognize the values injected by the runner before user variables are exposed. Use the same names
 * when validating both declarations and supplied inputs.
 */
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
    // Check both sources before projecting the declared inputs. Otherwise an undeclared collision could
    // disappear from view during projection and make a malformed submission seem valid.
    if (Object.keys(declarations ?? {}).some(isAttemptVariable) || Object.keys(values).some(isAttemptVariable))
        throw new Error("DUPLICATE_VARIABLE");
    return {
        ...resolveInitialVariables(declarations, values),
        [NAMESPACE_VARIABLE]: namespace,
        [TOKEN_VARIABLE]: namespaceToken(namespace),
    };
}
