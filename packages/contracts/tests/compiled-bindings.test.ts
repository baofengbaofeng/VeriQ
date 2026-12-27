/**
 * Verify the values passed between case validation and the executor using
 * the public contract functions. These checks do not perform a browser or
 * network operation when a binding resolves to a selector or response.
 */
import { expect, it } from "vitest";
import { resolveAttemptVariables, resolveBinding, resolvePointer } from "../src/bindings.js";
import { assertionExpectedTypes } from "../src/compiled.js";
import { isStaticLocatorSelector } from "../src/locators.js";

it("keeps absent paths distinct from null and resolves escaped property names exactly once", () => {
    const value = { "/~": [null, { "~1": false }] };
    expect(resolvePointer(value, "")).toEqual({ present: true, value });
    expect(resolvePointer(value, "/~1~0/0")).toEqual({ present: true, value: null });
    expect(resolvePointer(value, "/~1~0/1/~01")).toEqual({ present: true, value: false });
    for (const missing of ["/toString", "/~1~0/length", "/~1~0/01", "/~1~0/0/child", "/~1~0/2"]) {
        expect(resolvePointer(value, missing)).toEqual({ present: false });
    }
    for (const invalid of ["a", "/abc~", "/~2"])
        expect(() => resolvePointer(value, invalid)).toThrow("INVALID_POINTER");
});

it("resolves complete values without string coercion and limits interpolation to scalar data", () => {
    const context = { data: { item: { labels: ["a"], note: null } }, vars: { count: 2, active: false } };
    const result = resolveBinding({
        parts: ["{{data.item.labels}}", "{{data.item.note}}", 1, null],
        text: "{{vars.count}} / {{vars.active}}",
    }, context);
    expect(result).toEqual({ parts: [["a"], null, 1, null], text: "2 / false" });
    for (const name of ["labels", "note"]) {
        expect(() => resolveBinding("prefix {{data.item." + name + "}}", context)).toThrow("BINDING_TYPE_MISMATCH");
    }
    expect(() => resolveBinding("{{vars.unknown}}", context)).toThrow("MISSING_BINDING");
    expect(() => resolveBinding("{{vars.count + 1}}", context)).toThrow("UNSAFE_EXPRESSION");
});

it("isolates attempt-owned names and exposes only declared, type-checked inputs", () => {
    const fields = { index: "number" } as const;
    const values = { index: 4, extra: "private" };
    const namespace = "n-76543210-ABCD-1234-ABCD";
    expect(resolveAttemptVariables(fields, values, namespace)).toEqual({
        index: 4,
        veriqNamespace: namespace,
        veriqToken: "abcd1234abcd",
    });
    expect(resolveAttemptVariables(undefined, values, "xyz")).toEqual({ veriqNamespace: "xyz", veriqToken: "xyz" });
    for (const invalid of [{}, { index: "4" }, { index: null }]) {
        expect(() => resolveAttemptVariables(fields, invalid, namespace)).toThrow("INITIAL_VARIABLES_INVALID");
    }
    for (const name of ["veriqNamespace", "veriqToken"]) {
        expect(() => resolveAttemptVariables({ [name]: "string" }, {}, namespace))
            .toThrow("DUPLICATE_VARIABLE");
        expect(() => resolveAttemptVariables(fields, { ...values, [name]: "x" }, namespace))
            .toThrow("DUPLICATE_VARIABLE");
    }
});

it("accepts quoted selector literals and blocks unquoted engine switching at the length limit", () => {
    const css = '[data-value="a >> b"]';
    for (const selector of [css, "[name='a >> b']", "x\\>>y", "a".repeat(4096)]) {
        expect(isStaticLocatorSelector(selector)).toBe(true);
    }
    for (const invalid of ["  ", "a".repeat(4097), "{{vars.x}}", css + " >> text=Edit"]) {
        expect(isStaticLocatorSelector(invalid)).toBe(false);
    }
});

it("selects expected types by assertion kind before applying generic comparison rules", () => {
    const shared = { id: "check", severity: "BLOCK", expectedSource: "test" } as const;
    const ui = { ...shared, type: "ui", target: "input" } as const;
    const text = { ...shared, type: "url", source: "page" } as const;
    const status = { ...shared, type: "httpStatus", source: "response:load" } as const;
    const json = { ...shared, type: "responseField", source: status.source, pointer: "/value" } as const;
    expect(assertionExpectedTypes({ ...ui, operator: "visible", expected: true })).toEqual(["boolean"]);
    expect(assertionExpectedTypes({ ...ui, operator: "textEquals", expected: "ok" })).toEqual(["string"]);
    expect(assertionExpectedTypes({ ...ui, operator: "countEquals", expected: 1 })).toEqual(["integer"]);
    expect(assertionExpectedTypes({ ...text, operator: "contains", expected: "a" })).toEqual(["string"]);
    expect(assertionExpectedTypes({ ...status, operator: "equals", expected: 200 })).toEqual(["integer"]);
    expect(assertionExpectedTypes({ ...json, operator: "exists", expected: false })).toEqual(["boolean"]);
    expect(assertionExpectedTypes({ ...json, operator: "in", expected: [1] })).toEqual(["array"]);
    expect(assertionExpectedTypes({ ...json, operator: "contains", expected: ["x"] })).toEqual(["string", "array"]);
    expect(assertionExpectedTypes({ ...json, operator: "equals", expected: null })).toEqual([
        "string", "number", "boolean", "object", "array", "null",
    ]);
});
