import { expect, it } from "vitest";
import { analyze, validate } from "../src/index.js";
import { asset, snapshot, rehash } from "./helpers.js";
it.each(["text", "label", "placeholder"])("checks %s locator variable binding", (by) => {
    const s = snapshot([{ id: "click", action: "click", target: "name" }]);
    s.assets[1] = asset(2, "ELEMENT_CATALOG", {
        schemaVersion: "1.0",
        elements: [{ key: "name", locator: { by, value: "{{vars.missing}}", exact: true } }],
    });
    expect(validate(rehash(s)).map((issue) => issue.code)).toContain("VARIABLE_USED_BEFORE_DEFINED");
});
it.each(["text", "label", "placeholder"])("accepts literal %s target", (by) => {
    const s = snapshot([{ id: "click", action: "click", target: "name" }]);
    s.assets[1] = asset(2, "ELEMENT_CATALOG", {
        schemaVersion: "1.0",
        elements: [{ key: "name", locator: { by, value: "Save", exact: true } }],
    });
    expect(analyze(rehash(s)).issues).toEqual([]);
});
