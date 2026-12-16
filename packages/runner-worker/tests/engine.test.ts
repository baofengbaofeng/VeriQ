import assert from "node:assert/strict";
import { test } from "node:test";
import { compatible, installed, engineId } from "../src/engine.ts";
import { inventory } from "../src/engine.generated.ts";

test("pin the resolved toolchain before launching Chromium", () => {
    for (const headless of [true, false]) assert(installed(headless));
    const versions = Array<string>(3).fill(inventory.playwright);
    const build = {
        name: "chromium",
        revision: String(inventory.chromium),
        browserVersion: String(inventory.browserVersion),
    };
    const check = (overrides: Partial<typeof build>) =>
        compatible(process.versions.node, versions, [{ ...build, ...overrides }], false);
    assert(check({}));
    assert(!check({ revision: "0" }));
    assert(!check({ browserVersion: "158.0.8127.99" }));
    assert(!check({ name: "firefox" }));
    versions[0] = "1.65.1";
    assert(!check({}));
    assert.equal(engineId("win32", "arm64"), undefined);
});
