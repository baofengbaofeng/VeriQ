import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { compare } from "./check-coverage.mjs";

test("a zero-hit executable stays visible, while missing and extraneous inputs fail the inventory", () => {
    const root = process.cwd();
    const files = ["package.json", "src/input.d.mts", "src/input.d.ts", "src/input.ts", "src/entry.mjs"];
    const key = (name) => resolve(root, "src", name);
    const zero = { lines: { covered: 0, total: 8 } };
    const data = { total: {}, [key("input.ts")]: zero };
    assert.throws(() => compare(root, files, data), /inventory differs/);
    data[key("entry.mjs")] = zero;
    assert.equal(compare(root, files, data)[1].covered, 0);
    assert.throws(() => compare(root, files, { ...data, [key("stray.ts")]: zero }), /inventory differs/);
    assert.throws(() => compare(root, files, { ...data, [key("entry.mjs")]: { lines: {} } }));
});
