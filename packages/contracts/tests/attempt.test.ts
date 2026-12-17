import { expect, test } from "vitest";
import { namespaceToken, resolveAttemptVariables } from "../src/index.js";

test.each([
    ["", ""],
    ["XYZ-xyz", "XYZ-xyz"],
    ["run_AB-7", "ab7"],
    ["ABCDEF012345", "abcdef012345"],
    ["run_12345678-ABCD-EF01-2345-6789ABCDEF01", "6789abcdef01"],
])("derives a stable short identifier for %s", (namespace, expected) => {
    expect(namespaceToken(namespace)).toBe(expected);
});

test("attempt variables come only from the frozen namespace", () => {
    const vars = resolveAttemptVariables({ key: "number" }, { key: 0 }, "run_A1");
    expect(vars).toEqual({ key: 0, veriqNamespace: "run_A1", veriqToken: "a1" });
    expect(resolveAttemptVariables(undefined, {}, "run_A2").veriqToken).toBe("a2");
    expect(() => resolveAttemptVariables(undefined, { veriqToken: "override" }, "run_B")).toThrow("DUPLICATE_VARIABLE");
});
