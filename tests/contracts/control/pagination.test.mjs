import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// A path parameter can have a different spelling in the two generators. Align operations by
// template shape and resolve local parameter references before comparing published semantics.
function directories(file) {
    const doc = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
    const result = new Map();
    for (const [path, route] of Object.entries(doc.paths)) {
        if (!route.get) continue;
        const params = new Map();
        for (const raw of [...(route.parameters ?? []), ...(route.get.parameters ?? [])]) {
            const param = raw.$ref ? doc.components.parameters[raw.$ref.split("/").at(-1)] : raw;
            if (param.in === "query") params.set(param.name, param.schema);
        }
        if (!params.has("size")) continue;
        const key = path.replace(/\{[^}]+\}/g, "{}");
        assert.ok(!result.has(key), key);
        result.set(key, params);
    }
    return result;
}

test("both API descriptions agree on defaults and limits for shared paged directories", () => {
    const platform = directories("../../../packages/contracts/openapi/platform.yaml");
    const control = directories("../../../contracts/openapi/v1/openapi.yaml");
    let checked = 0;
    for (const [path, query] of platform) {
        if (!control.has(path)) continue;
        for (const parameters of [query, control.get(path)]) {
            assert.equal(parameters.get("page")?.default, 1, path);
            assert.equal(parameters.get("size")?.default, 25, path);
            assert.equal(parameters.get("size")?.minimum, 1, path);
            assert.equal(parameters.get("size")?.maximum, 100, path);
        }
        checked++;
    }
    assert.ok(checked >= 46, "lost shared directory coverage");
});
