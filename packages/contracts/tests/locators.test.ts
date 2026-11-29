import { expect, it } from "vitest";
import { validateSchema } from "../src/index.js";

it.each(["css", "text", "label", "placeholder", "xpath"])("accepts %s in catalog 1.0", (by) => {
    const locator = { by, value: by === "xpath" ? "//button" : "Save" };
    expect(
        validateSchema("ElementCatalogV1", {
            schemaVersion: "1.0",
            elements: [{ key: "save", locator }],
        }),
    ).toEqual([]);
});
it.each(["text", "label", "placeholder"])("accepts exact %s binding", (by) => {
    expect(validateSchema("LocatorV1", { by, value: "{{vars.name}}", exact: true })).toEqual([]);
});
it.each([
    { by: "role", role: "buton" },
    { by: "css", value: "" },
    { by: "xpath", value: "" },
    { by: "css", value: "{{vars.selector}}" },
    { by: "testId", value: "save" },
    { by: "text", value: "Save", script: "bad" },
])("rejects malformed or retired locator %j", (locator) => {
    expect(validateSchema("LocatorV1", locator).length).toBeGreaterThan(0);
});
